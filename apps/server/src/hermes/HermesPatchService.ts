/**
 * Patch status and apply/remove against the enabled Hermes checkout, `hermes update` with patches
 * lifted off and restored, and gateway restarts. Nothing is cached because the checkout can change
 * between clicks; only the in-flight restart is kept.
 */
import {
  HermesPatchError,
  type HermesGatewayRestartStatus,
  type HermesPatchChangeInput,
  type HermesGatewayStatus,
  type HermesPatchesAvailability,
  type HermesPatchesSnapshot,
  type HermesPatchId,
  type HermesPatchUpdateHermesResult,
} from "@t3tools/contracts/hermesPatches";
import { resolveCommandPath, resolveSpawnCommand } from "@t3tools/shared/shell";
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

import { providerUpdateLock } from "../provider/providerMaintenanceCommandCoordinator.ts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import * as ServerSettings from "../serverSettings.ts";
import { resolveEnabledHermesInstance, resolveHermesHome } from "./hermesCronState.ts";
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
  forkProgressPublisher,
  isOfficialHermesCheckout,
  runHermesFastUpdate,
} from "./hermesFastUpdate.ts";
import {
  changeHermesPatch,
  HERMES_FAST_MODE_PATCH_ID,
  HERMES_SESSION_RESET_PATCH_ID,
  HERMES_PATCHES,
  HERMES_UPDATE_LOCK_KEY,
  hermesPatchedSourceFiles,
  hermesPatchTouchedPaths,
  readHermesDirtyPaths,
  readHermesHeadCommit,
  readHermesPatches,
  readHermesPatchesInHead,
  readHermesStashTop,
  resolveHermesGitCheckout,
  writeHermesPatchFiles,
  type HermesPatchDefinition,
} from "./hermesPatches.ts";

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
    readonly updateHermes: Effect.Effect<HermesPatchUpdateHermesResult, HermesPatchError>;
    /**
     * `updateHermes` for the checkout `executable` runs from, then a restart of a gateway left on
     * the old code. The caller must already hold the Hermes update lock: it is not reentrant.
     */
    readonly updateInstallHoldingLock: (input: {
      readonly executable: string;
      readonly env: NodeJS.ProcessEnv;
      readonly targetVersion?: string | null;
      readonly onProgress?: (line: string) => Effect.Effect<void>;
    }) => Effect.Effect<HermesPatchUpdateHermesResult, HermesPatchError>;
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
/**
 * Supervisors that bring a gateway back after `hermes gateway restart` stops
 * it. A `manual` gateway was started in a terminal, and the CLI would run its
 * replacement in the foreground as a child of this server. Hermes Desktop
 * (`desktop`) and Windows gateways restart from their own controls.
 */
const RESTARTABLE_SUPERVISORS = new Set(["systemd", "launchd", "external"]);
const isRestartable = (gateway: RunningHermesGateway) =>
  RESTARTABLE_SUPERVISORS.has(gateway.supervisor);

/** How long to wait for a restarted gateway's control socket: 10 × 1s. */
const REPLACEMENT_ATTEMPTS = 10;
const REPLACEMENT_RETRY_DELAY = "1 second";

interface GatewayRestart {
  readonly running: boolean;
  /** Why the last restart failed, and the gateway pid it left answering (null: none). */
  readonly failure: { readonly detail: string; readonly gatewayPid: number | null } | null;
  readonly fiber: Fiber.Fiber<void> | null;
}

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
  const restartRef = yield* Ref.make<GatewayRestart>({
    running: false,
    failure: null,
    fiber: null,
  });
  // A restart outlives the request that started it, but not the server.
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

  /** The enabled Hermes's checkout, or why there is none. */
  const locateCheckout = provide(
    Effect.gen(function* () {
      const settings = yield* settingsService.getSettings.pipe(Effect.orElseSucceed(() => null));
      const instance = settings === null ? null : resolveEnabledHermesInstance(settings);
      if (instance === null) return { availability: "providerDisabled" } as const;
      const env = yield* mergeProviderInstanceEnvironment(instance.environment);
      const commandPath = yield* resolveCommandPath(instance.settings.binaryPath || "hermes", {
        env,
      }).pipe(Effect.orElseSucceed(() => null));
      if (commandPath === null) return { availability: "hermesNotFound" } as const;
      const realCommandPath = yield* fileSystem
        .realPath(commandPath)
        .pipe(Effect.orElseSucceed(() => null));
      const checkoutRoot =
        realCommandPath === null ? null : yield* resolveHermesGitCheckout(realCommandPath);
      if (checkoutRoot === null) return { availability: "notGitCheckout" } as const;
      return {
        availability: "ready",
        checkoutRoot,
        commandPath,
        binary: instance.settings.binaryPath || "hermes",
        env,
        hermesHome: resolveHermesHome(env),
      } as const;
    }),
  );
  type Checkout = Extract<Effect.Success<typeof locateCheckout>, { availability: "ready" }>;

  /** The running gateway, or null when none answers; never fails the read. */
  const readGateway = (hermesHome: string) =>
    Effect.promise(() => readRunningHermesGateway(hermesHome)).pipe(
      Effect.orElseSucceed(() => null),
    );

  const readGatewayStatus = Effect.fn("HermesPatchService.readGatewayStatus")(function* (
    checkout: Checkout,
  ) {
    const restart = yield* Ref.get(restartRef);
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
    const checkout = yield* locateCheckout;
    if (checkout.availability !== "ready") return unavailableSnapshot(checkout.availability);
    return yield* readSnapshot(checkout);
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
    const checkout = yield* locateCheckout;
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
      changeHermesPatch(checkout.checkoutRoot, patch, direction, shippedPatches),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new HermesPatchError({
            reason: "commandFailed",
            detail: "Could not run git in the Hermes checkout.",
            cause,
          }),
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
            : "git refused to remove the patch. The checkout was left unchanged.",
      });
    }
    if (patch.id === HERMES_FAST_MODE_PATCH_ID) {
      const configFile = path.join(checkout.hermesHome, "config.yaml");
      yield* (
        direction === "forward"
          ? optInHermesFastModeEndpoints(configFile)
          : optOutHermesFastModeEndpoints(configFile)
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
    }
    if (patch.id === HERMES_SESSION_RESET_PATCH_ID) {
      const configFile = path.join(checkout.hermesHome, "config.yaml");
      yield* (
        direction === "forward"
          ? enableHermesSessionResetPlugin(configFile)
          : disableHermesSessionResetPlugin(configFile)
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      );
    }
    yield* PubSub.publish(changesPubSub, undefined);
    return yield* readSnapshot(checkout);
  }, changeLock.withPermits(1));

  const gitFailed = (detail: string) => (cause: unknown) =>
    new HermesPatchError({ reason: "commandFailed", detail, cause });

  /**
   * Puts each patch back with whichever version fits the checkout now, and
   * sorts the ones that would not go back by why.
   */
  const reapply = Effect.fn("HermesPatchService.reapply")(function* (
    checkout: Checkout,
    patches: ReadonlyArray<HermesPatchDefinition>,
  ) {
    const { checkoutRoot } = checkout;
    const reapplied: HermesPatchId[] = [];
    const failed: HermesPatchId[] = [];
    if (patches.length > 0) {
      yield* provide(
        Effect.gen(function* () {
          const files = yield* writeHermesPatchFiles(shippedPatches);
          for (const patch of patches) {
            const result = yield* changeHermesPatch(
              checkoutRoot,
              patch,
              "forward",
              shippedPatches,
              files,
            ).pipe(Effect.orElseSucceed(() => ({ ok: false }) as const));
            (result.ok ? reapplied : failed).push(patch.id);
          }
        }).pipe(
          Effect.scoped,
          Effect.catch(() =>
            Effect.forEach(patches, (patch) =>
              changeHermesPatch(checkoutRoot, patch, "forward", shippedPatches).pipe(
                Effect.orElseSucceed(() => ({ ok: false }) as const),
                Effect.tap((result) =>
                  Effect.sync(() => {
                    (result.ok ? reapplied : failed).push(patch.id);
                  }),
                ),
              ),
            ).pipe(Effect.asVoid),
          ),
        ),
      );
    }
    const snapshot = yield* readSnapshot(checkout);
    const reasonOf = (id: HermesPatchId) =>
      snapshot.patches.find((candidate) => candidate.id === id)?.reason;
    return {
      snapshot,
      reapplied,
      awaitingPatchUpdate: failed.filter((id) => reasonOf(id) === "awaitingPatchUpdate"),
      notReapplied: failed.filter((id) => reasonOf(id) !== "awaitingPatchUpdate"),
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
    },
  ) {
    const { checkoutRoot } = checkout;
    const previousHeadCommit = yield* provide(readHermesHeadCommit(checkoutRoot)).pipe(
      Effect.mapError(gitFailed("Could not read the Hermes checkout with git.")),
    );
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
    // Back on in stack order. Retired patches stay off only once Hermes updated:
    // until then the old revision may still run their code.
    const restore = () =>
      removed.toReversed().filter((patch) => !updated || patch.retired !== true);
    // A dropped connection interrupts this request mid-update. Whatever was
    // lifted off by then goes back on; reapplying is a no-op for a patch that
    // already went back, so the normal path running it first is harmless.
    return yield* Effect.gen(function* () {
      if (removable.length > 0) {
        yield* provide(
          Effect.gen(function* () {
            const prewrittenFiles = yield* writeHermesPatchFiles(shippedPatches);
            for (const patch of removable) {
              const result = yield* changeHermesPatch(
                checkoutRoot,
                patch,
                "reverse",
                shippedPatches,
                prewrittenFiles,
              ).pipe(Effect.orElseSucceed(() => ({ ok: false, state: "applied" }) as const));
              if (result.ok) removed.push(patch);
            }
          }).pipe(
            Effect.scoped,
            Effect.mapError(gitFailed("Could not prepare Hermes patch files.")),
          ),
        );
      }

      // Whatever is still dirty, the user's own edits and any patch they edited
      // inside (it no longer reads as applied), rides through Hermes's autostash.
      const stashBefore = yield* provide(readHermesStashTop(checkoutRoot));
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
        yield* Effect.logDebug("Hermes fast update fell back to stock hermes update").pipe(
          Effect.annotateLogs({ reason: fastResult.reason }),
        );
        update = yield* runHermesUpdate(checkout, options?.onProgress);
      }
      updated = update.ok;
      if (!update.ok) {
        yield* Effect.logWarning("hermes update failed").pipe(
          Effect.annotateLogs({ output: outputTail(update.output) }),
        );
      }
      // A new stash entry is Hermes parking the user's edits it could not put back.
      const stashAfter = yield* provide(readHermesStashTop(checkoutRoot));
      const restored = yield* reapply(checkout, restore());
      // Hermes and its patches changed, so provider snapshots re-probe. `updateInstallHoldingLock`
      // skips this on success because `ProviderMaintenanceRunner` runs `refreshAfterUpdate`, but
      // failed runs return early there so they still emit here.
      if (options?.emitChange !== false || !update.ok) {
        yield* PubSub.publish(changesPubSub, undefined);
      }
      return {
        ...restored,
        previousHeadCommit,
        updateFailed: !update.ok,
        failureOutput: update.ok ? null : outputTail(update.output),
        ...(stashAfter !== null && stashAfter !== stashBefore
          ? { parkedLocalChanges: stashAfter }
          : {}),
      } satisfies HermesPatchUpdateHermesResult;
    }).pipe(
      Effect.onInterrupt(() =>
        reapply(checkout, restore()).pipe(
          Effect.ignore,
          // The update may already have moved HEAD, so provider snapshots
          // re-probe here too.
          Effect.andThen(PubSub.publish(changesPubSub, undefined)),
        ),
      ),
    );
  });

  const updateHermes = Effect.gen(function* () {
    const checkout = yield* locateCheckout;
    if (checkout.availability !== "ready") return yield* notGitCheckout;
    return yield* runUpdate(checkout);
  }).pipe(changeLock.withPermits(1));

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
    function* (checkout: Checkout, previousPid: number) {
      const args = ["gateway", "restart"];
      const spawnCommand = yield* resolveSpawnCommand(checkout.binary, args, { env: checkout.env });
      const result = yield* spawnAndCollect(
        checkout.binary,
        ChildProcess.make(spawnCommand.command, spawnCommand.args, {
          env: checkout.env,
          shell: spawnCommand.shell,
        }),
      );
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
    (effect, _checkout, previousPid) =>
      effect.pipe(
        Effect.catchCause(() =>
          Effect.succeed({
            detail: "Could not run hermes gateway restart.",
            gatewayPid: previousPid,
          }),
        ),
        Effect.flatMap((failure) =>
          Ref.update(restartRef, (current) => ({ ...current, running: false, failure })),
        ),
      ),
  );

  const startGatewayRestart = Effect.fn("HermesPatchService.startGatewayRestart")(function* (
    checkout: Checkout,
  ) {
    const gateway = yield* readGateway(checkout.hermesHome);
    // One step: an interrupt between marking `running` and forking would
    // leave the tab reading "restarting" until the server restarts.
    const started = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const claimed = yield* Ref.modify(restartRef, (current): [boolean, GatewayRestart] => {
          if (current.running) return [false, current];
          if (gateway === null || !isRestartable(gateway)) return [false, current];
          return [true, { running: true, failure: null, fiber: null }];
        });
        if (!claimed || gateway === null) return false;
        // Under the change lock, so a gateway never comes back up on code an Update Hermes or a
        // patch change is halfway through rewriting. The claim above is immediate, so the tab reads
        // "restarting" meanwhile. The gateway is read again once the lock is held: an update that
        // restarted it meanwhile left a different one, which is the one to replace.
        const restart = Effect.gen(function* () {
          const current = yield* readGateway(checkout.hermesHome);
          yield* runRestart(checkout, (current ?? gateway).pid);
        });
        const fiber = yield* provide(restart).pipe(
          changeLock.withPermits(1),
          Effect.forkIn(restartScope),
        );
        yield* Ref.update(restartRef, (current) => ({ ...current, fiber }));
        return true;
      }),
    );
    return { gateway, started } as const;
  });

  const restartGateway = Effect.gen(function* () {
    const checkout = yield* locateCheckout;
    if (checkout.availability !== "ready") {
      return yield* new HermesPatchError({
        reason: "unavailable",
        detail: "There is no Hermes git checkout here.",
      });
    }
    const { gateway, started } = yield* startGatewayRestart(checkout);
    if (started) {
      // The answer to this request is "it started", however fast it finishes.
      const snapshot = yield* readSnapshot(checkout);
      return {
        ...snapshot,
        gateway: { state: "restarting", canRestart: true },
        gatewayRestartFailure: null,
      } satisfies HermesPatchesSnapshot;
    }
    if (!(yield* Ref.get(restartRef)).running) {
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
      readonly onProgress?: (line: string) => Effect.Effect<void>;
    }) {
      const realPath = yield* fileSystem
        .realPath(input.executable)
        .pipe(Effect.orElseSucceed(() => null));
      const checkoutRoot =
        realPath === null ? null : yield* provide(resolveHermesGitCheckout(realPath));
      if (checkoutRoot === null) return yield* notGitCheckout;
      const checkout: Checkout = {
        availability: "ready",
        checkoutRoot,
        commandPath: input.executable,
        binary: input.executable,
        env: input.env,
        hermesHome: resolveHermesHome(input.env),
      };
      // ProviderMaintenanceRunner runs `refreshAfterUpdate` right after this returns, so skip the
      // redundant `changesPubSub` refresh that would queue a second `hermes acp` startup.
      const result = yield* runUpdate(checkout, {
        emitChange: false,
        ...(input.targetVersion !== undefined ? { targetVersion: input.targetVersion } : {}),
        ...(input.onProgress ? { onProgress: input.onProgress } : {}),
      });
      // The update deferred the gateway restart until the patches were back on. The restart
      // queues on the change lock, so it starts once the caller lets go.
      if (result.snapshot.gateway?.state === "outdated" && result.snapshot.gateway.canRestart) {
        yield* startGatewayRestart(checkout).pipe(Effect.ignore);
      }
      return result;
    },
  );

  return HermesPatchService.of({
    list,
    apply: Effect.fn("HermesPatchService.apply")(function* (input) {
      return yield* change(input, "forward");
    }),
    revert: Effect.fn("HermesPatchService.revert")(function* (input) {
      return yield* change(input, "reverse");
    }),
    updateHermes,
    updateInstallHoldingLock,
    changes: Stream.fromPubSub(changesPubSub),
    restartGateway,
    gatewayRestartStatus: Effect.map(Ref.get(restartRef), ({ running }) => ({
      restarting: running,
    })),
    awaitGatewayRestart: Ref.get(restartRef).pipe(
      Effect.flatMap(({ fiber }) => (fiber === null ? Effect.void : Fiber.await(fiber))),
      Effect.asVoid,
    ),
  });
});

export const make = makeWith();

export const layer = Layer.effect(HermesPatchService, make);
