/**
 * Patch status and apply/remove against the enabled Hermes checkout, `hermes update` with patches
 * lifted off and restored, and gateway restarts. Nothing is cached because the checkout can change
 * between clicks; only the in-flight restart is kept.
 */
import {
  describeParkedHermesEdits,
  describeFullHermesUpdate,
  HermesPatchError,
  type HermesGatewayRestartStatus,
  type HermesPatchAdvisoryInput,
  type HermesPatchChangeInput,
  type HermesGatewayStatus,
  type HermesPatchesAvailability,
  type HermesPatchesSnapshot,
  type HermesPatchId,
  type HermesPatchUpdateHermesResult,
} from "@t3tools/contracts/hermesPatches";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { replaceHermesSpares } from "../provider/acp/HermesSpareRuntime.ts";
import {
  providerUpdateLock,
  withMachineLock,
} from "../provider/providerMaintenanceCommandCoordinator.ts";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import * as ServerSettings from "../serverSettings.ts";
import { canonicalHermesHome, resolveEnabledHermesInstance } from "./hermesCronState.ts";
import {
  describeRestartOutput,
  latestModifiedMs,
  readRunningHermesGateway,
  type RunningHermesGateway,
} from "./hermesGateway.ts";
import {
  optInHermesFastModeEndpoints,
  optOutHermesFastModeEndpoints,
} from "./hermesFastModeConfig.ts";
import {
  disableHermesSessionResetPlugin,
  enableHermesSessionResetPlugin,
} from "./hermesSessionResetConfig.ts";
import {
  collectTailTextWithProgress,
  compileHermesBytecode,
  forkProgressPublisher,
  isOfficialHermesCheckout,
  runHermesFastUpdate,
} from "./hermesFastUpdate.ts";
import { HermesCheckoutWriteError, isHermesCheckoutWriteError } from "./hermesCheckoutRollback.ts";
import { readMissingHermesPatches, recordHermesPatchChoices } from "./hermesPatchAdvisory.ts";
import {
  changeHermesPatch,
  changeHermesPatches,
  HERMES_CHECKOUT_LOCK_KEY,
  HERMES_FAST_MODE_PATCH_ID,
  HERMES_SESSION_RESET_PATCH_ID,
  HERMES_PATCHES,
  HERMES_UPDATE_LOCK_KEY,
  hermesPatchedSourceFiles,
  hermesPatchTouchedPaths,
  isHermesUpdating,
  liftHermesPatchStack,
  locateHermesCheckout,
  readHermesDirtyPaths,
  readHermesHeadCommit,
  readHermesPatches,
  readHermesPatchesInHead,
  readHermesStashPaths,
  readHermesStashTop,
  resolveHermesGitCheckout,
  type HermesPatchDefinition,
} from "./hermesPatches.ts";

export interface HermesInstallUpdate extends HermesPatchUpdateHermesResult {
  /** True when `restoreMissing` found nothing needing an update once the lock was held. */
  readonly skippedUpdate?: boolean;
  /** Waits for the restart this update started, if any, and reads the gateway it left. */
  readonly gatewayRestarted: Effect.Effect<
    Pick<HermesPatchesSnapshot, "gateway" | "gatewayRestartFailure">
  >;
}

export class HermesPatchService extends Context.Service<
  HermesPatchService,
  {
    readonly list: Effect.Effect<HermesPatchesSnapshot, HermesPatchError>;
    readonly apply: (
      input: HermesPatchChangeInput,
    ) => Effect.Effect<HermesPatchesSnapshot, HermesPatchError>;
    readonly revert: (
      input: HermesPatchChangeInput,
    ) => Effect.Effect<HermesPatchesSnapshot, HermesPatchError>;
    /** The instance `list` describes, or null when Hermes is turned off. */
    readonly defaultInstanceId: Effect.Effect<ProviderInstanceId | null>;
    /** The version of the checkout `executable` runs from, read without starting Hermes. */
    readonly installedVersion: (executable: string) => Effect.Effect<string | null>;
    /**
     * Brings back the patches the provider's `patchAdvisory` reports, by applying them or by
     * updating Hermes first, then restarts a gateway left on the old code. One click has to be
     * enough: Hermes turns run in the gateway, so patches alone change nothing until it restarts.
     */
    readonly restore: (
      input: HermesPatchAdvisoryInput,
      /** `ProviderMaintenanceRunner.updateHermes`, which takes the update lock itself. */
      updateHermes: (
        onResolved: (ids: ReadonlyArray<HermesPatchId>) => void,
      ) => Effect.Effect<HermesPatchUpdateHermesResult, HermesPatchError>,
    ) => Effect.Effect<HermesPatchesSnapshot, HermesPatchError>;
    /** Records the patches `patchAdvisory` reports as removed by the user. */
    readonly dismiss: (input: HermesPatchAdvisoryInput) => Effect.Effect<void, HermesPatchError>;
    /**
     * Updates the checkout `executable` runs from with the patches lifted off, puts them back, and
     * starts replacing a gateway left on the old code. Only `ProviderMaintenanceRunner` calls it:
     * the runner drains running turns first and outlives the client that asked. The caller must
     * hold the Hermes update lock, which is not reentrant, until `gatewayRestarted` is done.
     */
    readonly updateInstallHoldingLock: (input: {
      readonly executable: string;
      readonly env: NodeJS.ProcessEnv;
      readonly targetVersion?: string | null;
      /** Refuses unless `list` or the notice of this instance describes the same checkout. */
      readonly shownInstanceId?: ProviderInstanceId;
      /**
       * Revalidates missing patches once the lock is held and reports the still-wanted IDs.
       * When nothing needs an update any more, the update is skipped cleanly.
       */
      readonly restoreMissing?: (ids: ReadonlyArray<HermesPatchId>) => void;
      readonly onProgress?: (line: string) => Effect.Effect<void>;
    }) => Effect.Effect<HermesInstallUpdate, HermesPatchError>;
    /** Emits after a patch was applied or removed, so provider snapshots can re-probe. */
    readonly changes: Stream.Stream<void>;
    /**
     * Starts `hermes gateway restart` and returns at once. The gateway drains
     * its in-flight work first, which can take minutes; the snapshot reads
     * `restarting` until the command finishes.
     */
    readonly restartGateway: Effect.Effect<HermesPatchesSnapshot, HermesPatchError>;
    /** Whether that command is still running, without reading the checkout. */
    readonly gatewayRestartStatus: Effect.Effect<HermesGatewayRestartStatus>;
    /** Waits for the restart `restartGateway` started, if one is running. */
    readonly awaitGatewayRestart: Effect.Effect<void>;
  }
>()("t3-hermes/hermes/HermesPatchService") {}

const unavailableSnapshot = (availability: HermesPatchesAvailability): HermesPatchesSnapshot => ({
  availability,
  checkoutPath: null,
  detachedHead: false,
  patches: [],
  gateway: null,
  gatewayRestartFailure: null,
});
/** An operation that failed on the Hermes checkout, with what became of its files. */
const gitFailed = (detail: string) => (cause: unknown) =>
  new HermesPatchError({
    reason: "commandFailed",
    detail: isHermesCheckoutWriteError(cause) ? `${detail} ${cause.message}` : detail,
    cause,
  });

const isHalfWritten = ({ cause }: HermesPatchError) =>
  isHermesCheckoutWriteError(cause) && cause.halfWritten;

/**
 * Supervisors that bring a gateway back after `hermes gateway restart` stops
 * it. A `manual` gateway was started in a terminal, and the CLI would run its
 * replacement in the foreground as a child of this server. Hermes Desktop
 * (`desktop`) and Windows gateways restart from their own controls.
 */
const RESTARTABLE_SUPERVISORS = new Set(["systemd", "launchd", "external"]);
const isRestartable = (gateway: RunningHermesGateway) =>
  RESTARTABLE_SUPERVISORS.has(gateway.supervisor);

/** How long to wait for a restarted gateway's control socket once the command is done: 10 × 1s. */
const REPLACEMENT_ATTEMPTS = 10;
const REPLACEMENT_RETRY_DELAY = "1 second";
/** How often to look for the new gateway while the command still runs. */
const REPLACEMENT_POLL = "250 millis";
/** Polls the old gateway answers before the wait is put down to work it is finishing: 5 s. */
const DRAINING_AFTER_POLLS = 20;

const TORN_CHECKOUT_MESSAGE =
  "Hermes's checkout was left half updated, so T3 Code left its patches off.";

interface GatewayRestart {
  readonly running: boolean;
  /** Why the last restart failed, and the gateway pid it left answering (null: none). */
  readonly failure: { readonly detail: string; readonly gatewayPid: number | null } | null;
  readonly fiber: Fiber.Fiber<void> | null;
  /**
   * The gateway to replace. A new object per restart, so one still waiting for the lock can tell
   * that another for the same Hermes took its place.
   */
  readonly claim: RunningHermesGateway | null;
}

const IDLE_RESTART: GatewayRestart = { running: false, failure: null, fiber: null, claim: null };

export interface HermesPatchServiceOptions {
  /** Patches to manage; the shipped ones by default. Tests pass fixtures. */
  readonly patches?: ReadonlyArray<HermesPatchDefinition>;
  /** How long `hermes update` may run before it is stopped. */
  readonly updateTimeout?: Duration.Input;
}

/** Per stream, kept from the end of `hermes update`'s output. */
const HERMES_OUTPUT_MAX_BYTES = 16_384;
const HERMES_PROGRESS_INTERVAL = Duration.seconds(1);
const HERMES_LATEST_RELEASE_URL =
  "https://api.github.com/repos/NousResearch/hermes-agent/releases/latest";
const HERMES_CLI_UPDATE_FLAG_FILES = [
  "hermes_cli/subcommands/update.py",
  "hermes_cli/main.py",
  "hermes_cli/_parser.py",
] as const;
const GitHubLatestRelease = Schema.Struct({
  tag_name: Schema.optional(Schema.String),
  name: Schema.optional(Schema.String),
});

/** Keeps the end of a long update log, where the failure usually is. */
const outputTail = (output: string, limit = 2_000) =>
  output.length <= limit ? output : `…${output.slice(output.length - limit)}`;

export const makeWith = Effect.fnUntraced(function* (options: HermesPatchServiceOptions = {}) {
  const shippedPatches = options.patches ?? HERMES_PATCHES;
  // The patched source files, read once: the patches never change at runtime.
  const patchedSourceFiles = hermesPatchedSourceFiles(shippedPatches);
  const updateTimeout = options.updateTimeout ?? "15 minutes";
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const httpClient = yield* HttpClient.HttpClient;
  const changesPubSub = yield* PubSub.unbounded<void>();
  // Two clicks racing on one checkout would both pass the state check, and a
  // provider update from Settings changes the same checkout, so both share the
  // Hermes update lock.
  const changeLock = providerUpdateLock(HERMES_UPDATE_LOCK_KEY);
  /** One change at a time to this machine's Hermes, whichever T3 server makes it. */
  const holdingUpdateLock = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    changeLock.withPermits(1)(withMachineLock(HERMES_UPDATE_LOCK_KEY, effect));
  const holdingCheckout = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    withMachineLock(HERMES_CHECKOUT_LOCK_KEY, effect);
  const restartRef = yield* Ref.make<ReadonlyMap<string, GatewayRestart>>(new Map());
  // A restart or restore outlives the request that started it, but not the server.
  const restartScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
    Scope.close(scope, Exit.void),
  );

  const provide = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
    >,
  ) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

  const resolveInstance = Effect.fnUntraced(function* (instanceId?: ProviderInstanceId) {
    const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
    const instance = settings === null ? null : resolveEnabledHermesInstance(settings, instanceId);
    if (instance === null) return null;
    const env = yield* withVendorCliInstallPath(
      yield* mergeProviderInstanceEnvironment(instance.environment),
    );
    return {
      binary: instance.settings.binaryPath || "hermes",
      env,
      hermesHome: yield* provide(canonicalHermesHome(env)),
    };
  });

  /** The enabled Hermes's checkout, or why there is none. */
  const locateCheckout = Effect.fnUntraced(function* (instanceId?: ProviderInstanceId) {
    const instance = yield* resolveInstance(instanceId);
    if (instance === null) return { availability: "providerDisabled" } as const;
    const located = yield* provide(locateHermesCheckout(instance.binary, instance.env));
    if (located.availability !== "ready") return located;
    return { ...located, ...instance } as const;
  });
  type Checkout = Extract<
    Effect.Success<ReturnType<typeof locateCheckout>>,
    { availability: "ready" }
  >;

  /** The running gateway, or null when none answers; never fails the read. */
  const readGateway = (hermesHome: string) =>
    Effect.promise(() => readRunningHermesGateway(hermesHome)).pipe(
      Effect.orElseSucceed(() => null),
    );

  const readGatewayStatus = Effect.fn("HermesPatchService.readGatewayStatus")(function* (
    checkout: Checkout,
  ) {
    const restart = (yield* Ref.get(restartRef)).get(checkout.hermesHome) ?? IDLE_RESTART;
    const gateway = yield* readGateway(checkout.hermesHome);
    // A failure describes the gateway it left behind. Once another one
    // answers, say one started by hand, the failure is history.
    const failure =
      restart.failure !== null && restart.failure.gatewayPid === (gateway?.pid ?? null)
        ? restart.failure.detail
        : null;
    if (restart.running) {
      return { status: { state: "restarting", canRestart: true } as const, failure: null };
    }
    if (gateway === null) return { status: null, failure };
    const changedAtMs = yield* Effect.promise(() =>
      latestModifiedMs(checkout.checkoutRoot, patchedSourceFiles),
    ).pipe(Effect.orElseSucceed(() => null));
    const status: HermesGatewayStatus = {
      state: changedAtMs !== null && changedAtMs > gateway.startedAtMs ? "outdated" : "upToDate",
      canRestart: isRestartable(gateway),
    };
    return { status, failure };
  });

  const readSnapshot = (checkout: Checkout) =>
    provide(
      Effect.all({
        patches: readHermesPatches(checkout.checkoutRoot, shippedPatches),
        headCommit: readHermesHeadCommit(checkout.checkoutRoot),
        gateway: readGatewayStatus(checkout),
      }),
    ).pipe(
      Effect.map(({ patches, headCommit, gateway }): HermesPatchesSnapshot => ({
        availability: "ready",
        checkoutPath: checkout.checkoutRoot,
        detachedHead: false,
        ...(headCommit === null ? {} : { headCommit }),
        canUpdateHermes: true,
        patches,
        gateway: gateway.status,
        gatewayRestartFailure: gateway.failure,
      })),
      Effect.mapError(
        (cause) =>
          new HermesPatchError({
            reason: "commandFailed",
            detail: "Could not read the Hermes checkout with git.",
            cause,
          }),
      ),
    );

  const list = Effect.gen(function* () {
    const checkout = yield* locateCheckout();
    if (checkout.availability !== "ready") return unavailableSnapshot(checkout.availability);
    return yield* readSnapshot(checkout);
  });

  const recordChoice =
    (checkout: Checkout, choice: "applied" | "removed") => (ids: ReadonlyArray<HermesPatchId>) =>
      provide(recordHermesPatchChoices(checkout.checkoutRoot, ids, choice)).pipe(
        Effect.mapError((cause) => new HermesCheckoutWriteError({ cause })),
      );

  /** Two patches come with a switch in the Hermes config, which follows them on and off. */
  const changePatchConfig = Effect.fnUntraced(function* (
    checkout: Checkout,
    patchId: HermesPatchId,
    direction: "forward" | "reverse",
  ) {
    const configFile = path.join(checkout.hermesHome, "config.yaml");
    const forward = direction === "forward";
    if (patchId === HERMES_FAST_MODE_PATCH_ID) {
      yield* provide(
        (forward
          ? optInHermesFastModeEndpoints(configFile)
          : optOutHermesFastModeEndpoints(configFile)
        ).pipe(Effect.provideService(HttpClient.HttpClient, httpClient)),
      );
    }
    if (patchId === HERMES_SESSION_RESET_PATCH_ID) {
      yield* provide(
        forward
          ? enableHermesSessionResetPlugin(configFile)
          : disableHermesSessionResetPlugin(configFile),
      );
    }
  });

  const refuseWhileUpdating = Effect.fnUntraced(function* (checkout: Checkout) {
    if (yield* provide(isHermesUpdating(checkout.hermesHome))) {
      return yield* new HermesPatchError({
        reason: "wrongState",
        detail: "Hermes is updating. Try again once it is done.",
      });
    }
  });

  const change = Effect.fn("HermesPatchService.change")(function* (
    input: HermesPatchChangeInput,
    direction: "forward" | "reverse",
  ) {
    const patch = shippedPatches.find((candidate) => candidate.id === input.patchId);
    if (patch === undefined) {
      return yield* new HermesPatchError({
        reason: "unknownPatch",
        detail: "This environment does not ship that patch.",
      });
    }
    const checkout = yield* locateCheckout();
    if (checkout.availability !== "ready") {
      return yield* new HermesPatchError({
        reason: "unavailable",
        detail: "There is no Hermes git checkout to patch.",
      });
    }
    if (direction === "forward" && patch.retired === true) {
      return yield* new HermesPatchError({
        reason: "wrongState",
        detail: "T3 Code no longer applies this patch: current Hermes does not run its code.",
      });
    }
    yield* refuseWhileUpdating(checkout);
    const before = yield* readSnapshot(checkout);
    const expected = direction === "forward" ? "notApplied" : "applied";
    if (before.patches.find((candidate) => candidate.id === patch.id)?.state !== expected) {
      return yield* new HermesPatchError({
        reason: "wrongState",
        detail:
          direction === "forward"
            ? "The patch does not apply to this Hermes checkout as it is now."
            : "The patch is not applied to this Hermes checkout.",
      });
    }
    const result = yield* provide(
      changeHermesPatch(
        checkout.checkoutRoot,
        patch,
        direction,
        shippedPatches,
        recordChoice(checkout, direction === "forward" ? "applied" : "removed"),
      ),
    ).pipe(
      holdingCheckout,
      Effect.mapError(gitFailed("Could not change the Hermes checkout.")),
      Effect.tapError(() =>
        replaceHermesSpares.pipe(Effect.andThen(PubSub.publish(changesPubSub, undefined))),
      ),
    );
    if (!result.ok) {
      yield* Effect.logWarning("git refused a Hermes patch change").pipe(
        Effect.annotateLogs({ patchId: patch.id, direction }),
      );
      return yield* new HermesPatchError({
        reason: "commandFailed",
        detail:
          direction === "forward"
            ? "git refused to apply the patch. The checkout was left unchanged."
            : "git refused to remove the patch, and the checkout was left unchanged. If patches listed after it build on it, remove those first.",
      });
    }
    yield* replaceHermesSpares;
    yield* changePatchConfig(checkout, patch.id, direction);
    yield* PubSub.publish(changesPubSub, undefined);
    return yield* readSnapshot(checkout);
  }, holdingUpdateLock);

  /**
   * Puts each patch back with whichever version fits the checkout now, records it, and
   * sorts the ones that would not go back by why. Fails, with none of them put
   * back, when the checkout cannot be written.
   */
  const reapply = Effect.fn("HermesPatchService.reapply")(function* (
    checkout: Checkout,
    patches: ReadonlyArray<HermesPatchDefinition>,
    /** Runs once the checkout is final, before the slow read of every patch's state. */
    settled: (reapplied: ReadonlyArray<HermesPatchId>) => Effect.Effect<void> = () => Effect.void,
  ) {
    const { checkoutRoot } = checkout;
    const changed =
      patches.length === 0
        ? []
        : yield* provide(
            changeHermesPatches(
              checkoutRoot,
              patches,
              "forward",
              shippedPatches,
              recordChoice(checkout, "applied"),
            ),
          ).pipe(Effect.mapError(gitFailed("Could not put the patches on Hermes.")));
    const reapplied = changed.map(({ id }) => id);
    const failed = patches.filter((patch) => !changed.includes(patch)).map(({ id }) => id);
    yield* settled(reapplied);
    const snapshot = yield* readSnapshot(checkout);
    const statusOf = (id: HermesPatchId) =>
      snapshot.patches.find((candidate) => candidate.id === id);
    // One that never came off rode through the update with the user's own edits.
    const off = failed.filter((id) => statusOf(id)?.state !== "applied");
    return {
      snapshot,
      reapplied: [...reapplied, ...failed.filter((id) => !off.includes(id))],
      awaitingPatchUpdate: off.filter((id) => statusOf(id)?.reason === "awaitingPatchUpdate"),
      notReapplied: off.filter((id) => statusOf(id)?.reason !== "awaitingPatchUpdate"),
    };
  });

  /**
   * Runs Hermes in its checkout. Output is capped while it streams: a full
   * dependency install logs a lot, and only its end is ever shown.
   */
  const runHermes = Effect.fn("HermesPatchService.runHermes")(function* (
    checkout: {
      readonly checkoutRoot: string;
      readonly commandPath: string;
      readonly env: NodeJS.ProcessEnv;
    },
    args: ReadonlyArray<string>,
    onProgress?: (line: string) => Effect.Effect<void>,
  ) {
    const spawn = yield* resolveSpawnCommand(checkout.commandPath, args, { env: checkout.env });
    const child = yield* spawner.spawn(
      ChildProcess.make(spawn.command, spawn.args, {
        cwd: checkout.checkoutRoot,
        env: checkout.env,
        shell: spawn.shell,
      }),
    );
    yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore));
    const progress = yield* forkProgressPublisher(onProgress, HERMES_PROGRESS_INTERVAL);
    const [stdout, stderr, code] = yield* Effect.all(
      [
        collectTailTextWithProgress(
          child.stdout,
          HERMES_OUTPUT_MAX_BYTES,
          onProgress,
          progress.pendingProgress,
        ),
        collectTailTextWithProgress(
          child.stderr,
          HERMES_OUTPUT_MAX_BYTES,
          onProgress,
          progress.pendingProgress,
        ),
        child.exitCode.pipe(Effect.map(Number)),
      ],
      { concurrency: "unbounded" },
    );
    yield* progress.finish;
    return { stdout, stderr, code };
  }, Effect.scoped);

  /**
   * Checks whether `hermes update` supports `--no-gateway-restart` by reading the checkout's own
   * CLI parser files first (<1ms) instead of spawning Python for `hermes update --help`. Falls
   * back to `--help` when those source files are absent (e.g. older layouts or non-Python shims).
   */
  const supportsNoGatewayRestart = Effect.fn("HermesPatchService.supportsNoGatewayRestart")(
    function* (checkout: {
      readonly checkoutRoot: string;
      readonly commandPath: string;
      readonly env: NodeJS.ProcessEnv;
    }) {
      let sawSourceFile = false;
      for (const relativePath of HERMES_CLI_UPDATE_FLAG_FILES) {
        const content = yield* fileSystem
          .readFileString(path.join(checkout.checkoutRoot, relativePath))
          .pipe(Effect.orElseSucceed(() => null));
        if (content !== null) {
          sawSourceFile = true;
          if (content.includes("--no-gateway-restart")) return true;
        }
      }
      if (sawSourceFile) return false;
      const help = yield* runHermes(checkout, ["update", "--help"]).pipe(
        Effect.map((result) => `${result.stdout}${result.stderr}`),
        Effect.orElseSucceed(() => ""),
      );
      return /(^|[\s[,])--no-gateway-restart(?![\w-])/m.test(help);
    },
  );

  /**
   * Runs `hermes update` without prompts, deferring the gateway restart until patches are back
   * on. Hermes stashes the user's own edits and restores them itself. `--no-gateway-restart` is
   * passed only when supported, since older Hermes rejects it.
   */
  const runHermesUpdate = Effect.fn("HermesPatchService.runHermesUpdate")(
    function* (
      checkout: {
        readonly checkoutRoot: string;
        readonly commandPath: string;
        readonly env: NodeJS.ProcessEnv;
      },
      onProgress?: (line: string) => Effect.Effect<void>,
    ) {
      // Bounded with the update itself: by now the patches are off, so a
      // stalled probe must not leave the checkout unpatched indefinitely.
      const deferGatewayRestart = yield* supportsNoGatewayRestart(checkout);
      // `--yes` is as old as `update` itself; without it the update would wait
      // on a prompt, so it is passed unconditionally.
      const args = deferGatewayRestart
        ? ["update", "--yes", "--no-gateway-restart"]
        : ["update", "--yes"];
      const result = yield* runHermes(checkout, args, onProgress);
      return { ok: result.code === 0, output: `${result.stdout}${result.stderr}` };
    },
    Effect.timeoutOption(updateTimeout),
    Effect.map((result) =>
      Option.getOrElse(result, () => ({
        ok: false,
        output: "hermes update did not finish in time and was stopped.",
      })),
    ),
    Effect.catch((cause) =>
      Effect.succeed({ ok: false, output: `Could not run hermes update: ${String(cause)}` }),
    ),
  );

  const resolveLatestHermesReleaseVersion = Effect.fn(
    "HermesPatchService.resolveLatestHermesReleaseVersion",
  )(function* () {
    const release = yield* httpClient.get(HERMES_LATEST_RELEASE_URL).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.flatMap(Schema.decodeUnknownEffect(GitHubLatestRelease)),
      Effect.timeoutOption("3 seconds"),
      Effect.map(Option.getOrNull),
      Effect.orElseSucceed(() => null),
    );
    const raw = release?.tag_name ?? release?.name ?? "";
    const match = /\bv?(\d+\.\d+\.\d+)\b/.exec(raw);
    return match?.[1] ?? null;
  });

  const notGitCheckout = new HermesPatchError({
    reason: "unavailable",
    detail: "Hermes is not installed from a git checkout, so T3 Code cannot update it.",
  });

  /** Lifts the patches off, updates Hermes (fast path when eligible, else `hermes update`), and puts them back. Callers hold the change lock. */
  const runUpdate = Effect.fn("HermesPatchService.runUpdate")(function* (
    checkout: Checkout,
    options?: {
      readonly targetVersion?: string | null;
      readonly onProgress?: (line: string) => Effect.Effect<void>;
      readonly emitChange?: boolean;
      /** Revalidates missing patches under the lock and reports which ones are still wanted. */
      readonly restoreMissing?: (ids: ReadonlyArray<HermesPatchId>) => void;
      /** Runs once the checkout is final, if the update moved it to another commit. */
      readonly onHeadMoved?: Effect.Effect<void>;
    },
  ) {
    const { checkoutRoot } = checkout;
    const onProgress = options?.onProgress ?? (() => Effect.void);
    yield* refuseWhileUpdating(checkout);
    yield* replaceHermesSpares;
    const previousHeadCommit = yield* provide(readHermesHeadCommit(checkoutRoot)).pipe(
      Effect.mapError(gitFailed("Could not read the Hermes checkout with git.")),
    );
    let joining: ReadonlyArray<HermesPatchDefinition> = [];
    if (options?.restoreMissing !== undefined) {
      const missing = yield* provide(readMissingHermesPatches(checkoutRoot, shippedPatches)).pipe(
        holdingCheckout,
        Effect.mapError(gitFailed("Could not read the Hermes checkout with git.")),
      );
      if (missing === null) {
        options.restoreMissing([]);
        return {
          snapshot: yield* readSnapshot(checkout),
          reapplied: [],
          awaitingPatchUpdate: [],
          notReapplied: [],
          previousHeadCommit,
          updateFailed: false,
          failureOutput: null,
          skippedUpdate: true,
        } as const;
      }
      if (missing.remedy === "apply") {
        const applied = yield* applyMissing(checkout, missing.patches);
        options.restoreMissing(missing.patches.map(({ id }) => id));
        return {
          ...applied,
          previousHeadCommit,
          updateFailed: false,
          failureOutput: null,
          skippedUpdate: true,
        } as const;
      }
      if (missing.remedy !== "updateHermes") {
        return yield* wrongRestoreState(missing.remedy);
      }
      joining = missing.patches;
      options.restoreMissing(joining.map(({ id }) => id));
    }
    const patchPaths = [
      ...new Set(shippedPatches.flatMap((patch) => [...hermesPatchTouchedPaths(patch)])),
    ];
    const dirtyPaths = yield* provide(readHermesDirtyPaths(checkoutRoot, patchPaths)).pipe(
      Effect.orElseSucceed(() => null),
    );
    // Only patches touching currently dirty files can be applied in the working tree.
    // A patch whose change HEAD already holds stays put: the update moves HEAD, not the worktree.
    const candidatePatches =
      dirtyPaths === null
        ? shippedPatches
        : dirtyPaths.size === 0
          ? []
          : shippedPatches.filter((patch) => {
              for (const touched of hermesPatchTouchedPaths(patch)) {
                if (dirtyPaths.has(touched)) return true;
              }
              return false;
            });
    const inHead =
      candidatePatches.length === 0
        ? new Set<HermesPatchId>()
        : yield* provide(readHermesPatchesInHead(checkoutRoot, candidatePatches)).pipe(
            Effect.mapError(gitFailed("Could not read the Hermes checkout with git.")),
          );
    // Last in stack order first, each read as it comes off: a patch another
    // builds on reads as applied only once that one is gone.
    const removable = candidatePatches.filter((patch) => !inHead.has(patch.id)).toReversed();

    const removed: HermesPatchDefinition[] = [];
    let updated = false;
    let fullUpdateReason: string | null = null;
    // Back on in stack order. Retired patches stay off only once Hermes updated:
    // until then the old revision may still run their code.
    const restore = () =>
      updated
        ? shippedPatches.filter(
            (patch) =>
              patch.retired !== true && (removed.includes(patch) || joining.includes(patch)),
          )
        : removed.toReversed();
    let stashBefore: string | null | undefined;
    // A new stash entry is Hermes parking the user's edits it could not put back. A patch on a file
    // those edits change would make git refuse to bring them back.
    const readParked = Effect.gen(function* () {
      const stash =
        stashBefore === undefined ? null : yield* provide(readHermesStashTop(checkoutRoot));
      const parked = stash === stashBefore ? null : stash;
      const paths =
        parked === null
          ? new Set<string>()
          : yield* provide(readHermesStashPaths(checkoutRoot, parked));
      const inTheWay = (patch: HermesPatchDefinition) =>
        paths === null || [...hermesPatchTouchedPaths(patch)].some((file) => paths.has(file));
      return { parked, inTheWay };
    });
    // A failed or interrupted update can leave the checkout on the new commit, whose code retired
    // patches would break.
    const readHeadMoved = provide(readHermesHeadCommit(checkoutRoot)).pipe(
      Effect.map((headCommit) => headCommit !== null && headCommit !== previousHeadCommit),
      Effect.orElseSucceed(() => false),
    );
    // Killed while git was moving the tree, an update leaves Hermes's marker and a mix of two
    // versions. Starting Hermes puts the files back; a patch on top would pass for the user's edit.
    const pullMarker = path.join(checkoutRoot, ".git", "hermes-update-pull");
    const isTorn = fileSystem.exists(pullMarker).pipe(Effect.orElseSucceed(() => false));
    const makeWhole = Effect.gen(function* () {
      if (!(yield* isTorn)) return true;
      yield* runHermes(checkout, ["--version"]).pipe(Effect.timeout("1 minute"), Effect.ignore);
      if (!(yield* isTorn)) return true;
      yield* Effect.logWarning("Hermes's checkout is half updated, so its patches were left off");
      return false;
    });
    // A server shutdown interrupts this mid-update. Whatever was
    // lifted off by then goes back on; reapplying is a no-op for a patch that
    // already went back, so the normal path running it first is harmless.
    return yield* Effect.gen(function* () {
      if (removable.length > 0) yield* onProgress("Taking T3 Code's patches off");
      // Every applied patch is recorded as it comes off: one that stays on can be stashed by the
      // update, and a server killed during it has to know what to offer back.
      // The usual case. One by one, a patch deep in the stack cannot be told from its neighbours and
      // would stay on, to be stashed by Hermes and lost when the new version clashes with it.
      const { applied, lifted } =
        removable.length === 0
          ? { applied: new Set<HermesPatchId>(), lifted: [] }
          : yield* provide(
              liftHermesPatchStack(checkoutRoot, shippedPatches, recordChoice(checkout, "applied")),
            ).pipe(
              Effect.tap((stack) => Effect.sync(() => removed.push(...(stack.lifted ?? [])))),
              Effect.uninterruptible,
              Effect.mapError(gitFailed("Could not take the patches off the Hermes checkout.")),
            );
      if (lifted === null) {
        yield* provide(
          changeHermesPatches(checkoutRoot, removable, "reverse", shippedPatches, () =>
            recordChoice(checkout, "applied")([...applied]),
          ),
        ).pipe(
          Effect.tap((changed) => Effect.sync(() => removed.push(...changed))),
          Effect.uninterruptible,
          Effect.mapError(gitFailed("Could not take the patches off the Hermes checkout.")),
        );
      }

      // Whatever is still dirty, the user's own edits and any patch they edited
      // inside (it no longer reads as applied), rides through Hermes's autostash.
      stashBefore = yield* provide(readHermesStashTop(checkoutRoot));
      const targetVersion =
        options?.targetVersion !== undefined
          ? options.targetVersion
          : (yield* provide(isOfficialHermesCheckout(checkoutRoot, checkout.env)))
            ? yield* resolveLatestHermesReleaseVersion()
            : null;
      const fastResult = yield* provide(
        runHermesFastUpdate({
          checkoutRoot,
          hermesHome: checkout.hermesHome,
          env: checkout.env,
          targetVersion,
          timeout: updateTimeout,
          ...(options?.onProgress ? { onProgress: options.onProgress } : {}),
        }),
      );
      let update: { readonly ok: boolean; readonly output: string };
      if (fastResult._tag === "updated") {
        update = { ok: true, output: fastResult.output };
      } else if (fastResult._tag === "failed") {
        update = { ok: false, output: fastResult.output };
      } else {
        fullUpdateReason = fastResult.reason;
        yield* Effect.logInfo("Hermes fast update not possible, running hermes update").pipe(
          Effect.annotateLogs({ reason: fastResult.reason }),
        );
        const explained = describeFullHermesUpdate(fastResult.reason);
        // The reason stays up for the minutes this takes, with each line of output after it.
        yield* onProgress(explained);
        update = yield* runHermesUpdate(checkout, (line) => onProgress(`${explained} ${line}`));
      }
      const whole = update.ok || (yield* makeWhole);
      const headMoved = yield* readHeadMoved;
      updated = update.ok || headMoved;
      if (!update.ok) {
        yield* Effect.logWarning("hermes update failed").pipe(
          Effect.annotateLogs({ output: outputTail(update.output) }),
        );
      }
      const { parked, inTheWay } = yield* readParked;
      const wantedBack = restore();
      const returning = whole ? wantedBack : [];
      const back = returning.filter((patch) => !inTheWay(patch));
      if (back.length > 0) yield* onProgress("Putting T3 Code's patches back");
      const settled = Effect.fn("HermesPatchService.settled")(function* (
        reapplied: ReadonlyArray<HermesPatchId>,
      ) {
        // Only for patches that join: one put back may have had its switch turned off by hand.
        for (const { id } of joining) {
          if (reapplied.includes(id)) yield* changePatchConfig(checkout, id, "forward");
        }
        // The restart takes a while to reach the point of loading the files compiled below.
        if (update.ok && headMoved && options?.onHeadMoved) yield* options.onHeadMoved;
        yield* provide(
          compileHermesBytecode({
            checkoutRoot,
            files: back.flatMap((patch) => [...hermesPatchTouchedPaths(patch)]),
            env: checkout.env,
          }),
        );
      });
      const restored = yield* reapply(checkout, back, settled).pipe(
        // The new Hermes runs without its patches, and the callers that restart the gateway after an
        // update do so now too. One whose files could not be put back may not start.
        Effect.tapError((error) =>
          update.ok && options?.emitChange === false && !isHalfWritten(error)
            ? readGatewayStatus(checkout).pipe(
                Effect.flatMap(({ status }) => restartOutdatedGateway(checkout, status)),
              )
            : Effect.void,
        ),
        Effect.mapError(
          ({ reason, detail, cause }) =>
            new HermesPatchError({
              reason,
              detail: [
                update.ok ? "Hermes was updated." : "Hermes could not be updated.",
                detail,
                ...(parked === null ? [] : [describeParkedHermesEdits(parked)]),
              ].join(" "),
              cause,
            }),
        ),
      );
      const skipped = whole ? returning.filter(inTheWay) : wantedBack;
      const failureOutput = update.ok
        ? null
        : [outputTail(update.output), ...(whole ? [] : [TORN_CHECKOUT_MESSAGE])]
            .filter(Boolean)
            .join("\n");
      return {
        ...restored,
        notReapplied: [...restored.notReapplied, ...skipped.map((patch) => patch.id)],
        previousHeadCommit,
        updateFailed: !update.ok,
        failureOutput,
        ...(parked === null ? {} : { parkedLocalChanges: parked }),
        ...(fullUpdateReason === null ? {} : { fullUpdateReason }),
      } satisfies HermesPatchUpdateHermesResult;
    }).pipe(
      Effect.onInterrupt(() =>
        Effect.gen(function* () {
          if (!(yield* makeWhole)) return;
          updated ||= yield* readHeadMoved;
          const { inTheWay } = yield* readParked;
          yield* reapply(
            checkout,
            restore().filter((patch) => !inTheWay(patch)),
          );
        }).pipe(
          Effect.catch((error) =>
            Effect.logError("Could not put the patches back after an interrupted update", error),
          ),
        ),
      ),
      holdingCheckout,
      // Published once the checkout is free again, so the re-probe reads its patches. The update may
      // have moved HEAD before an interrupt too. `updateInstallHoldingLock` skips this on success
      // because `ProviderMaintenanceRunner` runs `refreshAfterUpdate`, but failed runs return early
      // there so they still emit here.
      Effect.tap((result) =>
        options?.emitChange !== false || result.updateFailed
          ? PubSub.publish(changesPubSub, undefined)
          : Effect.void,
      ),
      Effect.tapError(() => PubSub.publish(changesPubSub, undefined)),
      Effect.onInterrupt(() => PubSub.publish(changesPubSub, undefined)),
    );
  });

  /** The gateway answering once one other than `previousPid` does, or the last read. */
  const awaitReplacement = Effect.fn("HermesPatchService.awaitReplacement")(function* (
    hermesHome: string,
    previousPid: number,
  ) {
    let gateway = yield* readGateway(hermesHome);
    for (let attempt = 1; attempt < REPLACEMENT_ATTEMPTS; attempt++) {
      if (gateway !== null && gateway.pid !== previousPid) break;
      yield* Effect.sleep(REPLACEMENT_RETRY_DELAY);
      gateway = yield* readGateway(hermesHome);
    }
    return gateway;
  });

  /**
   * Runs `hermes gateway restart` with the instance's environment, so its `HERMES_HOME` picks the
   * gateway. Hermes owns the how: it drains in-flight turns, then hands the restart to systemd,
   * launchd, or whatever supervises the gateway. Success means a different gateway answers
   * afterwards; the CLI exits 0 on some paths that leave the old one running.
   */
  const runRestart = Effect.fn("HermesPatchService.runRestart")(
    function* (
      checkout: Checkout,
      previousPid: number,
      onProgress: (line: string) => Effect.Effect<void>,
    ) {
      const args = ["gateway", "restart"];
      const spawnCommand = yield* resolveSpawnCommand(checkout.binary, args, { env: checkout.env });
      // The command goes on until every messaging platform is connected, which can take long after
      // the new gateway serves sessions. It is left to finish on its own then, not killed.
      const command = yield* spawnAndCollect(
        checkout.binary,
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          env: checkout.env,
          shell: spawnCommand.shell,
        }),
      ).pipe(Effect.forkIn(restartScope));
      const answered = Effect.gen(function* () {
        let stopped = false;
        for (let poll = 1; ; poll++) {
          yield* Effect.sleep(REPLACEMENT_POLL);
          const gateway = yield* readGateway(checkout.hermesHome);
          if (gateway !== null && gateway.pid !== previousPid) return null;
          if (gateway === null && !stopped) {
            stopped = true;
            yield* onProgress("Starting the new Hermes gateway");
          } else if (gateway !== null && poll === DRAINING_AFTER_POLLS) {
            yield* onProgress("Waiting for the Hermes gateway to finish its running work");
          }
        }
      });
      const result = yield* Effect.raceFirst(answered, Fiber.join(command));
      if (result === null) return null;
      // The replacement can be alive before its control socket answers.
      const after =
        result.code === 0
          ? yield* awaitReplacement(checkout.hermesHome, previousPid)
          : yield* readGateway(checkout.hermesHome);
      if (result.code === 0 && after !== null && after.pid !== previousPid) return null;
      yield* Effect.logWarning("hermes gateway restart did not replace the gateway").pipe(
        Effect.annotateLogs({ exitCode: result.code, replaced: after?.pid !== previousPid }),
      );
      const gatewayPid = after?.pid ?? null;
      const output = describeRestartOutput(result.stdout, result.stderr);
      if (result.code !== 0) {
        return {
          detail: `hermes gateway restart exited with code ${result.code}.${output ? ` ${output}` : ""}`,
          gatewayPid,
        };
      }
      return {
        detail:
          after === null
            ? "The gateway stopped and did not come back. Start it with hermes gateway start."
            : "The gateway is still the one from before. Check hermes gateway status on the host.",
        gatewayPid,
      };
    },
    (effect, checkout, previousPid, _onProgress) =>
      effect.pipe(
        Effect.catchCause(() =>
          Effect.succeed({
            detail: "Could not run hermes gateway restart.",
            gatewayPid: previousPid,
          }),
        ),
        Effect.tap(() => replaceHermesSpares),
        Effect.flatMap((failure) =>
          Ref.update(restartRef, (restarts) => {
            const current = restarts.get(checkout.hermesHome) ?? IDLE_RESTART;
            return new Map(restarts).set(checkout.hermesHome, {
              ...current,
              running: false,
              failure,
            });
          }),
        ),
      ),
  );

  const startGatewayRestart = Effect.fn("HermesPatchService.startGatewayRestart")(function* (
    checkout: Checkout,
    /** Set by a caller that holds the change lock, and keeps it until the restart is done. */
    holdingLock?: { readonly onProgress: (line: string) => Effect.Effect<void> },
  ) {
    const { hermesHome } = checkout;
    const gateway = yield* readGateway(hermesHome);
    // One step: an interrupt between marking `running` and forking would
    // leave the tab reading "restarting" until the server restarts.
    const fiber = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const claim = yield* Ref.modify(
          restartRef,
          (restarts): [RunningHermesGateway | null, ReadonlyMap<string, GatewayRestart>] => {
            const current = restarts.get(hermesHome) ?? IDLE_RESTART;
            // Whoever holds the lock takes over a running restart for this home, which is waiting.
            if (current.running && holdingLock === undefined) return [null, restarts];
            const waiting = current.running ? current.claim : null;
            const target = gateway !== null && isRestartable(gateway) ? gateway : waiting;
            if (target === null) return [null, restarts];
            const claim = { ...target };
            return [
              claim,
              new Map(restarts).set(hermesHome, {
                running: true,
                failure: null,
                fiber: null,
                claim,
              }),
            ];
          },
        );
        if (claim === null) return null;
        // Under the change lock, so a gateway never comes back up on code an Update Hermes or a
        // patch change is halfway through rewriting. The claim above is immediate, so the tab reads
        // "restarting" meanwhile. The gateway is read again once the lock is held: an update that
        // restarted it meanwhile left a different one, which is the one to replace.
        const restart = Effect.gen(function* () {
          const latest = (yield* Ref.get(restartRef)).get(hermesHome)?.claim ?? null;
          if (latest !== claim) return;
          const current = yield* readGateway(hermesHome);
          yield* runRestart(
            checkout,
            (current ?? claim).pid,
            holdingLock?.onProgress ?? (() => Effect.void),
          );
        });
        const fiber = yield* provide(restart).pipe(
          holdingLock === undefined ? holdingUpdateLock : (held) => held,
          Effect.forkIn(restartScope),
        );
        yield* Ref.update(restartRef, (restarts) => {
          const current = restarts.get(hermesHome);
          return current?.claim === claim
            ? new Map(restarts).set(hermesHome, { ...current, fiber })
            : restarts;
        });
        return fiber;
      }),
    );
    return { gateway, fiber } as const;
  });

  const restartGateway = Effect.gen(function* () {
    const checkout = yield* locateCheckout();
    if (checkout.availability !== "ready") {
      return yield* new HermesPatchError({
        reason: "unavailable",
        detail: "There is no Hermes git checkout here.",
      });
    }
    const { gateway, fiber } = yield* startGatewayRestart(checkout);
    if (fiber !== null) {
      // The answer to this request is "it started", however fast it finishes.
      const snapshot = yield* readSnapshot(checkout);
      return {
        ...snapshot,
        gateway: { state: "restarting", canRestart: true },
        gatewayRestartFailure: null,
      } satisfies HermesPatchesSnapshot;
    }
    if (!((yield* Ref.get(restartRef)).get(checkout.hermesHome)?.running ?? false)) {
      return yield* new HermesPatchError({
        reason: "wrongState",
        detail:
          gateway === null
            ? "No Hermes gateway is running."
            : "This gateway does not run as a service. Restart it where it was started.",
      });
    }
    return yield* readSnapshot(checkout);
  });

  const updateInstallHoldingLock = Effect.fn("HermesPatchService.updateInstallHoldingLock")(
    function* (input: {
      readonly executable: string;
      readonly env: NodeJS.ProcessEnv;
      readonly targetVersion?: string | null;
      readonly shownInstanceId?: ProviderInstanceId;
      readonly restoreMissing?: (ids: ReadonlyArray<HermesPatchId>) => void;
      readonly onProgress?: (line: string) => Effect.Effect<void>;
    }) {
      const realPath = yield* fileSystem
        .realPath(input.executable)
        .pipe(Effect.orElseSucceed(() => null));
      const checkoutRoot =
        realPath === null ? null : yield* provide(resolveHermesGitCheckout(realPath));
      if (checkoutRoot === null) return yield* notGitCheckout;
      if (input.shownInstanceId !== undefined) {
        // Settings hold no value for a HOME or PATH kept in a secret provider, so what the page
        // located can be another install than the one this account runs.
        const shown = yield* locateCheckout(input.shownInstanceId);
        if (shown.availability !== "ready" || shown.checkoutRoot !== checkoutRoot) {
          return yield* new HermesPatchError({
            reason: "wrongState",
            detail:
              "The patches shown belong to another Hermes install than this account runs. Update Hermes from its provider card instead.",
          });
        }
      }
      const checkout: Checkout = {
        availability: "ready",
        checkoutRoot,
        commandPath: input.executable,
        binary: input.executable,
        env: input.env,
        hermesHome: yield* provide(canonicalHermesHome(input.env)),
      };
      const onProgress = input.onProgress ?? (() => Effect.void);
      let restart: Fiber.Fiber<void> | null = null;
      const restartOnce = Effect.gen(function* () {
        if (restart !== null) return;
        restart = (yield* startGatewayRestart(checkout, { onProgress })).fiber;
        if (restart !== null) yield* onProgress("Restarting the Hermes gateway");
      });
      // ProviderMaintenanceRunner runs `refreshAfterUpdate` right after this returns, so skip the
      // redundant `changesPubSub` refresh that would queue a second `hermes acp` startup.
      const result = yield* runUpdate(checkout, {
        emitChange: false,
        onHeadMoved: restartOnce,
        ...(input.restoreMissing ? { restoreMissing: input.restoreMissing } : {}),
        ...(input.targetVersion !== undefined ? { targetVersion: input.targetVersion } : {}),
        ...(input.onProgress ? { onProgress: input.onProgress } : {}),
      }).pipe(
        // If `readSnapshot` failed after `onHeadMoved` started a restart without its own lock,
        // wait for that restart before the caller releases the update lock.
        Effect.tapError(() => (restart === null ? Effect.void : Fiber.await(restart))),
      );
      // A queued restore may only need to apply patches now. Take over a queued restart
      // under this lock too, but leave a dismissed or already satisfied notice alone.
      const gateway = result.snapshot.gateway;
      if (
        !result.updateFailed &&
        (!("skippedUpdate" in result) || result.reapplied.length > 0) &&
        (gateway?.state === "outdated" || gateway?.state === "restarting")
      ) {
        yield* restartOnce;
      }
      return {
        ...result,
        gatewayRestarted: Effect.suspend(() =>
          restart === null ? Effect.void : Fiber.await(restart),
        ).pipe(
          Effect.andThen(readGatewayStatus(checkout)),
          Effect.map(({ status, failure }) => ({
            gateway: status,
            gatewayRestartFailure: failure,
          })),
        ),
      } satisfies HermesInstallUpdate;
    },
  );

  const restartOutdatedGateway = (checkout: Checkout, gateway: HermesGatewayStatus | null) =>
    gateway?.state === "outdated" && gateway.canRestart
      ? startGatewayRestart(checkout).pipe(Effect.ignore)
      : Effect.void;

  const locateAdvised = Effect.fnUntraced(function* (instanceId: ProviderInstanceId) {
    const checkout = yield* locateCheckout(instanceId);
    if (checkout.availability !== "ready") {
      return yield* new HermesPatchError({
        reason: "unavailable",
        detail: "There is no Hermes git checkout to patch.",
      });
    }
    const missing = yield* provide(
      readMissingHermesPatches(checkout.checkoutRoot, shippedPatches),
    ).pipe(
      holdingCheckout,
      Effect.mapError(gitFailed("Could not read the Hermes checkout with git.")),
    );
    return { checkout, missing };
  });

  const wrongRestoreState = (remedy: "localChanges" | "t3Update") =>
    Effect.fail(
      new HermesPatchError({
        reason: "wrongState",
        detail:
          remedy === "localChanges"
            ? "Your own edits are in the files these patches change. Commit or discard them in the Hermes checkout first."
            : "These patches need a T3 Code update that fits this Hermes.",
      }),
    );

  const applyMissing = Effect.fn("HermesPatchService.applyMissing")(function* (
    checkout: Checkout,
    patches: ReadonlyArray<HermesPatchDefinition>,
  ) {
    const outcome = yield* reapply(checkout, patches).pipe(
      Effect.tapError(() =>
        replaceHermesSpares.pipe(Effect.andThen(PubSub.publish(changesPubSub, undefined))),
      ),
      // A server shutting down must not leave half of them on.
      Effect.uninterruptible,
      holdingCheckout,
    );
    if (outcome.reapplied.length > 0) yield* replaceHermesSpares;
    for (const { id } of patches) {
      if (outcome.reapplied.includes(id)) yield* changePatchConfig(checkout, id, "forward");
    }
    yield* PubSub.publish(changesPubSub, undefined);
    if (!patches.some(({ id }) => outcome.reapplied.includes(id))) {
      return yield* new HermesPatchError({
        reason: "commandFailed",
        detail: "git refused to apply the patches. The checkout was left unchanged.",
      });
    }
    return outcome;
  });

  const runRestore = Effect.fn("HermesPatchService.runRestore")(function* (
    input: HermesPatchAdvisoryInput,
  ) {
    const { checkout, missing } = yield* locateAdvised(input.instanceId);
    if (missing === null) return yield* readSnapshot(checkout);
    yield* refuseWhileUpdating(checkout);
    if (missing.remedy === "updateHermes") return { needsUpdate: true } as const;
    if (missing.remedy !== "apply") return yield* wrongRestoreState(missing.remedy);
    const { snapshot } = yield* applyMissing(checkout, missing.patches);
    yield* restartOutdatedGateway(checkout, snapshot.gateway);
    const gateway = yield* readGatewayStatus(checkout);
    return { ...snapshot, gateway: gateway.status, gatewayRestartFailure: gateway.failure };
  }, holdingUpdateLock);

  // An update takes minutes, so closing the app that asked ends the wait and not the work.
  const restore = Effect.fn("HermesPatchService.restore")(function* (
    input: HermesPatchAdvisoryInput,
    updateHermes: (
      onResolved: (ids: ReadonlyArray<HermesPatchId>) => void,
    ) => Effect.Effect<HermesPatchUpdateHermesResult, HermesPatchError>,
  ) {
    const work = Effect.gen(function* () {
      const restored = yield* runRestore(input);
      if (!("needsUpdate" in restored)) return restored;
      let wanted: ReadonlyArray<HermesPatchId> = [];
      const outcome = yield* updateHermes((ids) => {
        wanted = ids;
      });
      if (wanted.length === 0) return outcome.snapshot;
      if (outcome.updateFailed) {
        return yield* new HermesPatchError({
          reason: "commandFailed",
          detail: outcome.failureOutput?.includes(TORN_CHECKOUT_MESSAGE)
            ? `Hermes could not be updated. ${TORN_CHECKOUT_MESSAGE}`
            : outcome.notReapplied.length + outcome.awaitingPatchUpdate.length === 0
              ? "Hermes could not be updated. The patches it had are back on."
              : "Hermes could not be updated, and not every patch it had fits any more. See Settings → Hermes.",
        });
      }
      if (outcome.parkedLocalChanges !== undefined) {
        return yield* new HermesPatchError({
          reason: "wrongState",
          detail: describeParkedHermesEdits(outcome.parkedLocalChanges),
        });
      }
      if (!wanted.some((id) => outcome.reapplied.includes(id))) {
        return yield* new HermesPatchError({
          reason: "commandFailed",
          detail:
            "Hermes was updated, but the missing patches do not fit it. See Settings → Hermes.",
        });
      }
      return outcome.snapshot;
    });
    return yield* Fiber.join(yield* work.pipe(Effect.forkIn(restartScope)));
  });

  const dismiss = Effect.fn("HermesPatchService.dismiss")(function* (
    input: HermesPatchAdvisoryInput,
  ) {
    const { checkout, missing } = yield* locateAdvised(input.instanceId);
    if (missing === null) return;
    yield* provide(
      recordHermesPatchChoices(
        checkout.checkoutRoot,
        missing.patches.map(({ id }) => id),
        "removed",
      ),
    ).pipe(holdingCheckout, Effect.mapError(gitFailed("Could not save that choice.")));
    yield* PubSub.publish(changesPubSub, undefined);
  }, holdingUpdateLock);

  const installedVersion = Effect.fn("HermesPatchService.installedVersion")(function* (
    executable: string,
  ) {
    const checkoutRoot = yield* fileSystem.realPath(executable).pipe(
      Effect.flatMap((realPath) => provide(resolveHermesGitCheckout(realPath))),
      Effect.orElseSucceed(() => null),
    );
    if (checkoutRoot === null) return null;
    const project = yield* fileSystem
      .readFileString(path.join(checkoutRoot, "pyproject.toml"))
      .pipe(Effect.orElseSucceed(() => ""));
    return /^version\s*=\s*"(\d+\.\d+\.\d+)"/m.exec(project)?.[1] ?? null;
  });

  return HermesPatchService.of({
    list,
    restore,
    dismiss,
    apply: Effect.fn("HermesPatchService.apply")(function* (input) {
      return yield* change(input, "forward");
    }),
    revert: Effect.fn("HermesPatchService.revert")(function* (input) {
      return yield* change(input, "reverse");
    }),
    defaultInstanceId: settingsService.getSettings.pipe(
      Effect.map((settings) => resolveEnabledHermesInstance(settings)?.instanceId ?? null),
      Effect.orElseSucceed(() => null),
    ),
    installedVersion,
    updateInstallHoldingLock,
    changes: Stream.fromPubSub(changesPubSub),
    restartGateway,
    gatewayRestartStatus: Effect.gen(function* () {
      const instance = yield* resolveInstance();
      const restart = instance && (yield* Ref.get(restartRef)).get(instance.hermesHome);
      return { restarting: restart?.running === true };
    }),
    awaitGatewayRestart: Ref.get(restartRef).pipe(
      Effect.flatMap((restarts) =>
        Effect.forEach(
          [...restarts.values()].flatMap(({ fiber }) => (fiber === null ? [] : [fiber])),
          Fiber.await,
        ),
      ),
      Effect.asVoid,
    ),
  });
});

export const make = makeWith();

export const layer = Layer.effect(HermesPatchService, make);
