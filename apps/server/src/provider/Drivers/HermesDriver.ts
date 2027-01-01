import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import { HermesSettings } from "@t3tools/contracts/settings";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { makeHermesAuth } from "../HermesAuth.ts";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import { canonicalHermesHome, HERMES_HOME_KEY_PREFIX } from "../../hermes/hermesCronState.ts";
import { prefetchHermesReleaseTag } from "../../hermes/hermesFastUpdate.ts";
import { readHermesComposerSkills } from "../../hermes/hermesComposerSkills.ts";
import { resolveHermesLaunch } from "../../hermes/hermesLaunch.ts";
import { HERMES_UPDATE_LOCK_KEY, resolveHermesGitCheckout } from "../../hermes/hermesPatches.ts";
import { makeHermesPatchAdvisoryReader } from "../../hermes/hermesPatchAdvisory.ts";
import { hermesOffersReadOnlySessions } from "../../hermes/hermesReadOnlySession.ts";
import { makeHermesTextGeneration } from "../../textGeneration/HermesTextGeneration.ts";
import { hermesUsageReader, type HermesUsageReaderEnv } from "../../usage/usageHermes.ts";
import {
  HermesAdapterV2Driver,
  type HermesAdapterV2DriverEnv,
} from "../../orchestration-v2/Adapters/HermesAdapterV2.ts";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import { ProviderDriverError } from "../Errors.ts";
import {
  buildInitialHermesProviderSnapshot,
  checkHermesProviderStatus,
  enrichHermesSnapshot,
  shouldRefreshHermesProviderOnInterval,
} from "../HermesProvider.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  type ProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import type { ServerProviderDraft } from "@t3tools/provider-core/server/snapshotProbe";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import {
  makeCachedProviderMaintenanceResolution,
  makeManualOnlyProviderMaintenanceCapabilities,
  makeProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilitiesResolver,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
const decodeHermesSettings = Schema.decodeSync(HermesSettings);

const DRIVER_KIND = ProviderDriverKind.make("hermes");
// Same backoff as the ACP Registry driver: a sign-in made in a terminal sends no event, so a
// signed-out Hermes is still started now and then.
const SIGNED_OUT_RECHECK_MS = 5 * 60 * 1_000;
const SIGNED_OUT_RECHECK_MAX_MS = 30 * 60 * 1_000;
// Hermes is not on npm; its GitHub release titles carry the semver that ACP
// `initialize` reports as `agentInfo.version`.
const HERMES_RELEASE_REPOSITORY = "NousResearch/hermes-agent";
// `hermes update` is offered only for git checkouts (Nix, Docker, apt and pip installs are
// refused). `--yes` answers its prompts, and the instance's environment selects the `HERMES_HOME`
// it migrates.
const UPDATE: ProviderMaintenanceCapabilitiesResolver = {
  resolve: Effect.fn("HermesDriver.resolve")(function* (context) {
    const manual = makeManualOnlyProviderMaintenanceCapabilities({
      provider: DRIVER_KIND,
      packageName: null,
      githubReleaseRepository: HERMES_RELEASE_REPOSITORY,
    });
    if (!context) {
      return manual;
    }
    if ((yield* resolveHermesGitCheckout(context.realCommandPath)) === null) {
      return manual;
    }
    return makeProviderMaintenanceCapabilities({
      provider: DRIVER_KIND,
      packageName: null,
      updateExecutable: context.resolvedCommandPath,
      updateArgs: ["update", "--yes"],
      updateLockKey: HERMES_UPDATE_LOCK_KEY,
      platform: context.platform,
      env: context.env,
      githubReleaseRepository: HERMES_RELEASE_REPOSITORY,
    });
  }),
};

export type HermesDriverEnv =
  | HermesAdapterV2DriverEnv
  | BackgroundPolicy.BackgroundPolicy
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost
  | ProviderLatestVersions.ProviderLatestVersions
  | ServerConfig.ServerConfig;

const withInstanceIdentity =
  (input: {
    readonly instanceId: ProviderInstance["instanceId"];
    readonly displayName: string | undefined;
    readonly accentColor: string | undefined;
    readonly continuationGroupKey: string;
    readonly setup: NonNullable<ServerProvider["setup"]>;
  }) =>
  (snapshot: ServerProviderDraft): ServerProvider => ({
    ...snapshot,
    setup: input.setup,
    auth: { ...snapshot.auth, canLogout: false },
    instanceId: input.instanceId,
    driver: DRIVER_KIND,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    continuation: { groupKey: input.continuationGroupKey },
  });

export const HermesDriver: ProviderDriver<HermesSettings, HermesDriverEnv, HermesUsageReaderEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Hermes",
    supportsMultipleInstances: true,
  },
  configSchema: HermesSettings,
  defaultConfig: (): HermesSettings => decodeHermesSettings({}),
  usage: hermesUsageReader,
  create: Effect.fn("HermesDriver.create")(function* ({
    instanceId,
    displayName,
    accentColor,
    environment: instanceEnvironment,
    enabled,
    config: instanceConfig,
  }) {
    const random = yield* SecureRandom.SecureRandom;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const providerScope = yield* Scope.Scope;
    const httpClient = yield* HttpClient.HttpClient;
    const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
    const { config, environment } = resolveHermesLaunch(
      instanceConfig,
      instanceEnvironment,
      yield* HostProcess.HomeDirectory,
    );
    const processEnv = yield* withVendorCliInstallPath(
      yield* mergeProviderInstanceEnvironment(environment),
    );
    // Sessions live in the home's `state.db`, so instances that share a home resume each other's
    // threads. The key is never stored, so threads from before it named the home still resume.
    const continuationIdentity: ProviderContinuationIdentity = {
      driverKind: DRIVER_KIND,
      continuationKey: `${HERMES_HOME_KEY_PREFIX}${yield* canonicalHermesHome(processEnv)}`,
    };
    const pty = yield* Effect.serviceOption(PtyAdapter.PtyAdapter);
    const platform = yield* HostProcess.Platform;
    const canInstall =
      enabled &&
      ["linux", "darwin", "win32"].includes(platform) &&
      ["", "hermes"].includes(config.binaryPath.trim()) &&
      !processEnv.HERMES_INSTALL_DIR &&
      !processEnv.HERMES_REPO_URL &&
      !processEnv.HERMES_RUNTIME_DIR;
    const stampIdentity = withInstanceIdentity({
      instanceId,
      displayName,
      accentColor,
      continuationGroupKey: continuationIdentity.continuationKey,
      setup: { canAuthenticate: enabled && Option.isSome(pty), canInstall },
    });
    const effectiveConfig = { ...config, enabled } satisfies HermesSettings;
    const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
      resolveProviderMaintenanceCapabilitiesEffect(UPDATE, {
        binaryPath: effectiveConfig.binaryPath,
        env: processEnv,
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      ),
    );

    const orchestrationAdapter = yield* HermesAdapterV2Driver.create({
      instanceId,
      displayName,
      accentColor,
      environment,
      enabled,
      config,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: "Failed to build Hermes orchestration adapter.",
            cause,
          }),
      ),
    );
    const textGeneration = yield* makeHermesTextGeneration(effectiveConfig, processEnv);

    const readPatchAdvisory = yield* makeHermesPatchAdvisoryReader({
      binaryPath: effectiveConfig.binaryPath,
      env: processEnv,
    });
    const clock = yield* Clock.Clock;
    const signedOut = yield* Ref.make<
      { readonly probes: number; readonly recheckAt: number } | undefined
    >(undefined);
    const checkProvider = Effect.all(
      [
        checkHermesProviderStatus(effectiveConfig, processEnv),
        enabled ? readPatchAdvisory : Effect.succeed(null),
        hermesOffersReadOnlySessions(effectiveConfig.binaryPath, processEnv),
      ],
      { concurrency: "unbounded" },
    ).pipe(
      Effect.map(([draft, patchAdvisory, investigatesCheckout]) =>
        stampIdentity({
          ...draft,
          investigatesCheckout,
          ...(patchAdvisory === null ? {} : { patchAdvisory }),
        }),
      ),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(SecureRandom.SecureRandom, random),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.tap((checked) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          yield* Ref.update(signedOut, (current) => {
            if (checked.auth.status !== "unauthenticated") return undefined;
            // An early refresh must not push the next scheduled check further away.
            if (current && now < current.recheckAt) return current;
            const probes = (current?.probes ?? 0) + 1;
            // The first recheck waits only for the next interval; later ones wait twice as long.
            const delay = Math.min(
              SIGNED_OUT_RECHECK_MS * (2 ** Math.min(probes - 1, 10) - 1),
              SIGNED_OUT_RECHECK_MAX_MS,
            );
            return { probes, recheckAt: now + delay };
          });
        }),
      ),
    );

    const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
    const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<HermesSettings>>({
      resolveMaintenance,
      getSettings: snapshotSettings.getSettings,
      streamSettings: snapshotSettings.streamSettings,
      haveSettingsChanged: haveProviderSnapshotSettingsChanged,
      refreshOnInterval: (provider) =>
        shouldRefreshHermesProviderOnInterval(provider) &&
        (provider.auth.status !== "unauthenticated" ||
          clock.currentTimeMillisUnsafe() >= (Ref.getUnsafe(signedOut)?.recheckAt ?? 0)),
      initialSnapshot: (settings) =>
        buildInitialHermesProviderSnapshot(settings.provider, processEnv).pipe(
          // Unknown until the first check.
          Effect.map((draft) => stampIdentity({ ...draft, investigatesCheckout: false })),
        ),
      checkProvider,
      enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
        resolveMaintenance().pipe(
          Effect.flatMap((maintenanceCapabilities) =>
            enrichHermesSnapshot({
              snapshot: currentSnapshot,
              maintenanceCapabilities,
              enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
              publishSnapshot,
              httpClient,
              latestVersions,
              onUpdateAvailable: (latestVersion) =>
                maintenanceCapabilities.update?.lockKey === HERMES_UPDATE_LOCK_KEY
                  ? prefetchHermesReleaseTag({
                      executable: maintenanceCapabilities.update.executable,
                      version: latestVersion,
                      env: maintenanceCapabilities.update.env ?? processEnv,
                    }).pipe(
                      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                      Effect.provideService(FileSystem.FileSystem, fileSystem),
                      Effect.provideService(Path.Path, path),
                      Effect.ignoreCause,
                      Effect.forkIn(providerScope),
                      Effect.asVoid,
                    )
                  : Effect.void,
            }),
          ),
        ),
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ProviderDriverError({
            driver: DRIVER_KIND,
            instanceId,
            detail: `Failed to build Hermes snapshot: ${cause.message ?? String(cause)}`,
            cause,
          }),
      ),
    );

    const auth =
      enabled && Option.isSome(pty)
        ? yield* makeHermesAuth({
            instanceId,
            pty: pty.value,
            binaryPath: config.binaryPath || "hermes",
            environment: processEnv,
            credentialKey: continuationIdentity.continuationKey,
            snapshot,
          })
        : undefined;

    // The interval leaves a working Hermes alone, so a session that cannot start looks again. One
    // send retries its start several times: one check covers them all.
    const checkAfterFailedStart = snapshot.getSnapshot.pipe(
      Effect.flatMap((current) =>
        shouldRefreshHermesProviderOnInterval(current) ? Effect.void : snapshot.refresh,
      ),
      Semaphore.makeUnsafe(1).withPermitsIfAvailable(1),
      Effect.ignoreCause({ log: true }),
    );

    // A session that opens hints at a sign-in made elsewhere, so the next interval checks.
    const endSignedOutWait = Ref.update(signedOut, (current) =>
      current === undefined ? current : { ...current, recheckAt: 0 },
    );

    return {
      instanceId,
      driverKind: DRIVER_KIND,
      continuationIdentity,
      displayName,
      accentColor,
      enabled,
      snapshot,
      snapshotForCwd: (cwd) =>
        enabled
          ? Effect.zipWith(
              snapshot.getSnapshot,
              readHermesComposerSkills({ environment: processEnv, cwd }),
              (machineSnapshot, skills) => ({
                ...machineSnapshot,
                skills: skills.map(({ skill }) => skill),
              }),
            )
          : snapshot.getSnapshot,
      orchestrationAdapter: {
        ...orchestrationAdapter,
        openSession: (sessionInput) =>
          orchestrationAdapter.openSession(sessionInput).pipe(
            Effect.tap(() => endSignedOutWait),
            Effect.tapError(() => checkAfterFailedStart.pipe(Effect.forkIn(providerScope))),
          ),
      },
      textGeneration,
      ...(auth ? { auth } : {}),
      investigatesCheckout: true,
    } satisfies ProviderInstance;
  }),
};
