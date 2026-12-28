/**
 * Fast-path updater and release-tag pre-fetcher for official Hermes git checkouts.
 * Pre-fetches `refs/tags/vX.Y.Z` once and skips TUI/Web UI Node builds under Hermes's `UpdateLock`,
 * falling back to stock `hermes update` on any precondition mismatch.
 */
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodeUtil from "node:util";

import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { resolveHermesGitCheckout } from "./hermesPatches.ts";

const SEMVER_PATTERN = /^\d+\.\d+\.\d+$/;
const OFFICIAL_HERMES_ORIGIN =
  /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)NousResearch\/hermes-agent(?:\.git)?\/?$/i;
const LAUNCHER_PYTHON_EXEC = /^\s*exec\s+["']?(\/[^\s"']+python[0-9.]*)["']?\s/m;
const FALLBACK_EXIT_CODE = 42;
const FAST_UPDATE_OUTPUT_MAX_BYTES = 16_384;
const PROGRESS_INTERVAL = Duration.seconds(1);
const PROGRESS_MAX_LENGTH = 200;
const PARTIAL_LINE_MAX_LENGTH = 4_096;
const TAG_FETCH_TIMEOUT = Duration.minutes(5);
const GIT_IN_PROGRESS_MARKERS = [
  "MERGE_HEAD",
  "REBASE_HEAD",
  "CHERRY_PICK_HEAD",
  "rebase-merge",
  "rebase-apply",
  "hermes-update-pull",
] as const;

type HermesFastUpdateResult =
  | { readonly _tag: "updated"; readonly output: string }
  /** `reason` is a sentence for the user: stock `hermes update` takes minutes longer. */
  | { readonly _tag: "fallback"; readonly reason: string }
  | { readonly _tag: "failed"; readonly output: string };

const cleanGitEnv = (baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  ...baseEnv,
  GIT_DIR: undefined,
  GIT_WORK_TREE: undefined,
  GIT_COMMON_DIR: undefined,
  GIT_INDEX_FILE: undefined,
  GIT_OBJECT_DIRECTORY: undefined,
  GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
  GIT_TERMINAL_PROMPT: "0",
});

const runGit = (
  checkoutRoot: string,
  args: ReadonlyArray<string>,
  env: NodeJS.ProcessEnv = process.env,
) =>
  spawnAndCollect(
    "git",
    ChildProcess.make("git", args, {
      cwd: checkoutRoot,
      env: cleanGitEnv(env),
      stdin: "ignore",
    }),
  );

// Single-flight map so a background pre-fetch and an explicit update share one `git fetch`.
const inFlightTagFetches = new Map<string, Deferred.Deferred<string | null>>();

const tagFetchKey = (checkoutRoot: string, tag: string) => `${checkoutRoot}\0${tag}`;

const isOfficialHermesOrigin = (remoteUrl: string): boolean =>
  OFFICIAL_HERMES_ORIGIN.test(remoteUrl.trim());

const normalizeReleaseTag = (version: string | null | undefined): string | null => {
  if (!version) return null;
  const trimmed = version.trim().replace(/^v/, "");
  return SEMVER_PATTERN.test(trimmed) ? `v${trimmed}` : null;
};

const resolveLocalTagCommit = (checkoutRoot: string, tag: string, env: NodeJS.ProcessEnv) =>
  runGit(checkoutRoot, ["rev-parse", "--verify", "--quiet", `refs/tags/${tag}^{commit}`], env).pipe(
    Effect.map((result) => (result.code === 0 ? result.stdout.trim() || null : null)),
    Effect.orElseSucceed(() => null),
  );

export const isOfficialHermesCheckout = (
  checkoutRoot: string,
  env: NodeJS.ProcessEnv = process.env,
) =>
  runGit(checkoutRoot, ["config", "--get", "remote.origin.url"], env).pipe(
    Effect.map((result) => result.code === 0 && isOfficialHermesOrigin(result.stdout)),
    Effect.orElseSucceed(() => false),
  );

const hasGitLockFile = Effect.fn("hermesFastUpdate.hasGitLockFile")(function* (
  checkoutRoot: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const lockName of ["index.lock", "shallow.lock"]) {
    const exists = yield* fileSystem
      .exists(path.join(checkoutRoot, ".git", lockName))
      .pipe(Effect.orElseSucceed(() => false));
    if (exists) return true;
  }
  return false;
});

/**
 * Ensures `refs/tags/vX.Y.Z` is present in `checkoutRoot`, joining any in-flight fetch for the
 * same checkout and tag. Fetching the tag ref directly lets git advertise it on subsequent fetches
 * and avoids Hermes's duplicate pack download.
 */
const ensureHermesReleaseTag = Effect.fn("hermesFastUpdate.ensureReleaseTag")(function* (input: {
  readonly checkoutRoot: string;
  readonly version: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly onProgress?: (line: string) => Effect.Effect<void>;
}): Effect.fn.Return<
  string | null,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const tag = normalizeReleaseTag(input.version);
  if (tag === null) return null;
  const env = input.env ?? process.env;
  const existing = yield* resolveLocalTagCommit(input.checkoutRoot, tag, env);
  if (existing !== null) return existing;

  const key = tagFetchKey(input.checkoutRoot, tag);
  const joinIfRunning = () => {
    const running = inFlightTagFetches.get(key);
    if (running === undefined) return null;
    return Effect.gen(function* () {
      if (input.onProgress) {
        yield* input.onProgress(`Waiting for Hermes ${tag} download…`);
      }
      return yield* Deferred.await(running);
    });
  };
  const alreadyRunning = joinIfRunning();
  if (alreadyRunning !== null) return yield* alreadyRunning;

  const official = yield* isOfficialHermesCheckout(input.checkoutRoot, env);
  if (!official) return null;

  const deferred = yield* Deferred.make<string | null>();
  const racedRunning = joinIfRunning();
  if (racedRunning !== null) return yield* racedRunning;
  inFlightTagFetches.set(key, deferred);
  return yield* Effect.gen(function* () {
    const cached = yield* resolveLocalTagCommit(input.checkoutRoot, tag, env);
    if (cached !== null) return cached;
    if (input.onProgress) {
      yield* input.onProgress(`Fetching Hermes ${tag}…`);
    }
    const fetched = yield* runGit(
      input.checkoutRoot,
      ["fetch", "--no-tags", "origin", `refs/tags/${tag}:refs/tags/${tag}`],
      env,
    ).pipe(
      Effect.timeoutOption(TAG_FETCH_TIMEOUT),
      Effect.orElseSucceed(() => Option.none()),
    );
    if (Option.isNone(fetched) || fetched.value.code !== 0) {
      return yield* resolveLocalTagCommit(input.checkoutRoot, tag, env);
    }
    return yield* resolveLocalTagCommit(input.checkoutRoot, tag, env);
  }).pipe(
    Effect.tap((sha) => Deferred.succeed(deferred, sha)),
    Effect.onExit((exit) =>
      Effect.sync(() => {
        if (inFlightTagFetches.get(key) === deferred) {
          inFlightTagFetches.delete(key);
        }
      }).pipe(
        Effect.andThen(
          Exit.isSuccess(exit) ? Effect.void : Deferred.succeed(deferred, null).pipe(Effect.asVoid),
        ),
      ),
    ),
  );
});

/**
 * Best-effort background pre-fetch of `refs/tags/vX.Y.Z` for an official Hermes git checkout.
 * Never touches `HEAD`, the index, or the working tree.
 */
export const prefetchHermesReleaseTag = Effect.fn("hermesFastUpdate.prefetchReleaseTag")(
  function* (input: {
    readonly executable: string;
    readonly version: string;
    readonly env?: NodeJS.ProcessEnv;
  }): Effect.fn.Return<
    string | null,
    never,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  > {
    const fileSystem = yield* FileSystem.FileSystem;
    const tag = normalizeReleaseTag(input.version);
    if (tag === null) return null;
    const realPath = yield* fileSystem
      .realPath(input.executable)
      .pipe(Effect.orElseSucceed(() => null));
    if (realPath === null) return null;
    const checkoutRoot = yield* resolveHermesGitCheckout(realPath);
    if (checkoutRoot === null) return null;
    if (yield* hasGitLockFile(checkoutRoot)) return null;
    return yield* ensureHermesReleaseTag({
      checkoutRoot,
      version: input.version,
      ...(input.env ? { env: input.env } : {}),
    });
  },
);

const resolveHermesPython = Effect.fn("hermesFastUpdate.resolveHermesPython")(function* (
  checkoutRoot: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const launcherPath = path.join(checkoutRoot, ".hermes", "bin", "hermes");
  const launcherScript = yield* fileSystem
    .readFileString(launcherPath)
    .pipe(Effect.orElseSucceed(() => ""));
  const fromLauncher = LAUNCHER_PYTHON_EXEC.exec(launcherScript)?.[1];
  if (fromLauncher) {
    const exists = yield* fileSystem.exists(fromLauncher).pipe(Effect.orElseSucceed(() => false));
    if (exists) return fromLauncher;
  }
  const venvPython = path.join(checkoutRoot, "venv", "bin", "python3");
  if (yield* fileSystem.exists(venvPython).pipe(Effect.orElseSucceed(() => false))) {
    return venvPython;
  }
  return null;
});

const hasPackagedDesktopApp = Effect.fn("hermesFastUpdate.hasPackagedDesktopApp")(function* (
  checkoutRoot: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const desktopDir = path.join(checkoutRoot, "apps", "desktop");
  if (
    yield* fileSystem
      .exists(path.join(desktopDir, "dist", "index.html"))
      .pipe(Effect.orElseSucceed(() => false))
  ) {
    return true;
  }
  const releaseEntries = yield* fileSystem
    .readDirectory(path.join(desktopDir, "release"))
    .pipe(Effect.orElseSucceed(() => []));
  return releaseEntries.length > 0;
});

const splitOutputLines = (
  partialLine: string,
  text: string,
): { readonly lines: ReadonlyArray<string>; readonly partialLine: string } => {
  const parts = (partialLine + text).replace(/\x1b\[(?:0*1?G|999D)/g, "\r").split(/\r\n|\r|\n/);
  return { partialLine: (parts.pop() ?? "").slice(-PARTIAL_LINE_MAX_LENGTH), lines: parts };
};

const toProgressLine = (line: string): string | null => {
  if (/\x1b(?:\[[0-9]*)?$/.test(line)) return null;
  const text = NodeUtil.stripVTControlCharacters(line).replace(/\s+/g, " ").trim();
  if (text.length === 0) return null;
  return text.length <= PROGRESS_MAX_LENGTH ? text : `${text.slice(0, PROGRESS_MAX_LENGTH - 1)}…`;
};

export const collectTailTextWithProgress = <E>(
  stream: Stream.Stream<Uint8Array, E>,
  maxBytes: number,
  onProgress?: (line: string) => Effect.Effect<void>,
  pendingProgress?: Ref.Ref<string | null>,
) => {
  const tracked =
    onProgress && pendingProgress
      ? (() => {
          const decoder = new TextDecoder();
          let partialLine = "";
          return stream.pipe(
            Stream.tap((chunk) => {
              const split = splitOutputLines(partialLine, decoder.decode(chunk, { stream: true }));
              partialLine = split.partialLine;
              const line =
                toProgressLine(split.partialLine) ??
                split.lines.map(toProgressLine).findLast((value) => value !== null);
              return line ? Ref.set(pendingProgress, line) : Effect.void;
            }),
          );
        })()
      : stream;

  return tracked.pipe(
    Stream.runFold(
      () => ({ chunks: [] as Uint8Array[], bytes: 0 }),
      (state, chunk) => {
        state.chunks.push(chunk);
        let bytes = state.bytes + chunk.byteLength;
        while (state.chunks.length > 1 && bytes - state.chunks[0]!.byteLength >= maxBytes) {
          bytes -= state.chunks.shift()!.byteLength;
        }
        return { chunks: state.chunks, bytes };
      },
    ),
    Effect.map(({ chunks, bytes }) => {
      const joined = Buffer.concat(chunks, bytes);
      return joined.subarray(Math.max(0, joined.byteLength - maxBytes)).toString("utf8");
    }),
  );
};

const runProgressLoop = (
  done: Deferred.Deferred<void>,
  interval: Duration.Input,
  flush: Effect.Effect<void>,
): Effect.Effect<void> =>
  Deferred.await(done).pipe(
    Effect.as(true),
    Effect.timeoutOrElse({
      duration: interval,
      orElse: () => Effect.succeed(false),
    }),
    Effect.flatMap((exited) =>
      flush.pipe(Effect.andThen(exited ? Effect.void : runProgressLoop(done, interval, flush))),
    ),
  );

/**
 * Publishes buffered child-output progress lines on a single serialized fiber so an in-flight
 * `onProgress` callback is never cancelled by scope teardown or raced by the final exit drain.
 */
export const forkProgressPublisher = Effect.fn("hermesFastUpdate.forkProgressPublisher")(function* (
  onProgress: ((line: string) => Effect.Effect<void>) | undefined,
  interval: Duration.Input,
) {
  const pendingProgress = yield* Ref.make<string | null>(null);
  if (!onProgress) {
    return { pendingProgress, finish: Effect.void } as const;
  }
  const done = yield* Deferred.make<void>();
  const flush = Ref.getAndSet(pendingProgress, null).pipe(
    Effect.flatMap((line) => (line === null ? Effect.void : onProgress(line))),
  );
  const fiber = yield* runProgressLoop(done, interval, flush).pipe(Effect.forkScoped);
  const finish = Deferred.succeed(done, undefined).pipe(Effect.andThen(Fiber.join(fiber)));
  return { pendingProgress, finish } as const;
});

// Phase 2 runs in PM's newly selected Python interpreter after `pm.sync_venv` has committed.
// It skips TUI/Web UI Node builds (Hermes's launchers rebuild those on demand) while keeping
// bytecode (every process started cold compiles its imports itself), launchers, model catalog, bundled skills, config migration, and install-stamp current.
const PHASE2_PYTHON = String.raw`
import importlib.util, json, os, subprocess, sys
from pathlib import Path

root = Path(sys.argv[1]).resolve()
snapshot_id = sys.argv[2] if len(sys.argv) > 2 and sys.argv[2] else None
try:
    sibling_snapshots = json.loads(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[3] else {}
except Exception:
    sibling_snapshots = {}
sys.path.insert(0, str(root))

def drop_stale_bytecode():
    # Bytecode written after its source was last written is current; anything else goes.
    for directory, names, files in os.walk(root):
        names[:] = [n for n in names if n not in {"venv", ".venv", "node_modules", ".git", ".worktrees"}]
        if os.path.basename(directory) != "__pycache__":
            continue
        names.clear()
        for name in files:
            compiled = os.path.join(directory, name)
            try:
                source = importlib.util.source_from_cache(compiled)
                if os.stat(source).st_mtime_ns < os.stat(compiled).st_mtime_ns:
                    continue
            except (OSError, ValueError):
                pass
            try:
                os.unlink(compiled)
            except OSError:
                pass
        try:
            os.rmdir(directory)
        except OSError:
            pass

def compile_bytecode():
    # The set Hermes's own _compile_checkout_bytecode covers, without its -f: what is current stays.
    skip = {"tests", "evals", "venv", "node_modules"}
    targets = [
        str(entry) for entry in sorted(root.iterdir())
        if not entry.name.startswith(".") and not entry.is_symlink() and (
            (entry.is_file() and entry.suffix == ".py")
            or (entry.is_dir() and entry.name not in skip and (entry / "__init__.py").is_file())
        )
    ]
    try:
        subprocess.run(
            [sys.executable, "-I", "-m", "compileall", "-qq", "-j", "0", *targets],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            timeout=120, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        pass

from hermes_agent.compat import install as _install_compat
_install_compat()
from pm.environments import activate_dependencies
activate_dependencies(root)

print("Compiling Hermes...", flush=True)
drop_stale_bytecode()
compile_bytecode()

from hermes_cli import main as hermes_main
hermes_main.PROJECT_ROOT = root
from hermes_cli.main_web_build import _prune_dropped_directories, _recorded_bytecode_fingerprint
recorded = _recorded_bytecode_fingerprint(root)
_prune_dropped_directories(root, recorded)
hermes_main._record_bytecode_fingerprint()

print("Finishing the Hermes update...", flush=True)
from hermes_cli.venv_sync import clear_completion, publish_launchers
publish_launchers(root)

try:
    from hermes_cli.main_install_repair import _install_configured_features_missing_deps
except (ImportError, AttributeError):
    _install_configured_features_missing_deps = None
if _install_configured_features_missing_deps is not None:
    print("Checking configured feature dependencies...", flush=True)
    _install_configured_features_missing_deps(root)

try:
    from hermes_cli.memory_provider_migration import migrate_all_homes as _migrate_memory_providers
    _migrate_memory_providers()
except Exception as exc:
    print(f"Memory provider migration skipped: {exc}", flush=True)

try:
    from hermes_cli.left_core_migration import migrate_all_homes as _migrate_left_core
    _migrate_left_core()
except Exception as exc:
    print(f"Plugin migration skipped: {exc}", flush=True)

try:
    from hermes_cli.model_catalog import seed_cache_from_checkout
    seed_cache_from_checkout(root)
except Exception as exc:
    print(f"Model catalog refresh skipped: {exc}", flush=True)

try:
    from hermes_cli.update_cmd_maint import _invalidate_live_plugin_catalog_caches
    _invalidate_live_plugin_catalog_caches()
except Exception:
    pass

try:
    print("Syncing bundled skills...", flush=True)
    from tools.skills_sync import sync_skills
    sync_skills(quiet=True)
except Exception as exc:
    print(f"Skills sync skipped: {exc}", flush=True)

try:
    import hermes_cli.update_cmd_config as _cfg
except (ImportError, AttributeError):
    _cfg = None
if _cfg is not None:
    print("Checking Hermes configuration...", flush=True)
    if isinstance(sibling_snapshots, dict) and sibling_snapshots:
        _cfg._LAST_SIBLING_SNAPSHOTS = sibling_snapshots
    _cfg._check_and_apply_config_migration(
        assume_yes=True,
        gateway_mode=False,
        pre_update_snapshot_id=snapshot_id,
    )

try:
    from hermes_cli.default_plugins import install_and_record as _install_default_plugins
    _install_default_plugins()
except Exception as exc:
    print(f"Default plugin install skipped: {exc}", flush=True)

# Hermes checks a home once per revision, state.db integrity included, before the first process on
# the new code starts. Done and recorded here, it runs while the old gateway still serves.
try:
    from hermes_cli.boot_bootstrap import run_boot_bootstrap
    print("Checking Hermes data...", flush=True)
    run_boot_bootstrap(root)
except Exception as exc:
    print(f"Hermes data check left to the next start: {exc}", flush=True)

try:
    from hermes_cli.git_commit_graph import spawn_commit_graph_refresh
    spawn_commit_graph_refresh(root)
except Exception:
    pass

from hermes_cli.source_stamp import write_source_stamp
stamp = write_source_stamp(root)
if stamp is None:
    raise RuntimeError("write_source_stamp returned None")
clear_completion(root)
print(f"Hermes updated to {stamp.get('displayVersion') or stamp.get('commit', '')[:12]}.", flush=True)
`.trim();

// Recovery completion runs Hermes's full `complete_source_checkout` inside PM's selected Python
// with the pre-update snapshot IDs preserved when fast Phase 2 hits an error.
const PHASE2_RECOVERY_PYTHON = String.raw`
import json, sys
from pathlib import Path

root = Path(sys.argv[1]).resolve()
snapshot_id = sys.argv[2] if len(sys.argv) > 2 and sys.argv[2] else None
try:
    sibling_snapshots = json.loads(sys.argv[3]) if len(sys.argv) > 3 and sys.argv[3] else {}
except Exception:
    sibling_snapshots = {}
sys.path.insert(0, str(root))

from hermes_agent.compat import install as _install_compat
_install_compat()
from pm.environments import activate_dependencies
activate_dependencies(root)

from hermes_cli import main as hermes_main
hermes_main.PROJECT_ROOT = root
if isinstance(sibling_snapshots, dict) and sibling_snapshots:
    import hermes_cli.update_cmd_config as _cfg
    _cfg._LAST_SIBLING_SNAPSHOTS = sibling_snapshots

from hermes_cli.source_completion import complete_source_checkout
owed = []
complete_source_checkout(
    root,
    desktop=False,
    assume_yes=True,
    gateway_mode=False,
    pre_update_snapshot_id=snapshot_id,
    completion_message=None,
    announce="\n✓ Code updated!",
    followups=owed,
)
if owed:
    sys.exit(1)
`.trim();

// Phase 1b runs in a clean `-I -S` interpreter on the NEW checkout (just like Hermes's
// `update_completion.py._prepare`), syncing Python dependencies only when `uv.lock`/extras changed.
const PHASE1B_DEPS_PYTHON = String.raw`
import os, subprocess, sys
from pathlib import Path

DEPENDENCIES_FAILED = 43

root = Path(sys.argv[1]).resolve()
phase2_script = sys.argv[2]
snapshot_id = sys.argv[3] if len(sys.argv) > 3 else ""
sibling_snapshots_json = sys.argv[4] if len(sys.argv) > 4 else "{}"
phase2_recovery_script = sys.argv[5]
sys.path.insert(0, str(root))

from hermes_agent.compat import install as _install_compat
_install_compat()

import pm
from pm.client import ensure_tools_for_sync
from pm.environments import activation_environment, committed_venv, project_python
from pm.extras import first_generation_selection
from hermes_cli.update_lock import checkout_lock_fds
from hermes_cli.venv_sync import arm_completion, clear_completion, collect_superseded_generations

arm_completion(root)
if pm.venv_is_current(project_root=root):
    print("Python dependencies are up to date.", flush=True)
else:
    print("Installing Hermes dependencies...", flush=True)
    previous_venv = committed_venv(root)
    try:
        ensure_tools_for_sync()
        pm.sync_venv(
            first_generation_selection(root),
            explicit=True,
            project_root=root,
            evict_incompatible_plugins=True,
        )
    except Exception as exc:
        if previous_venv is not None and committed_venv(root) == previous_venv:
            print(exc, file=sys.stderr, flush=True)
            sys.exit(DEPENDENCIES_FAILED)
        try:
            from hermes_cli.venv_sync import record_failed_sync
            record_failed_sync(root)
        except Exception:
            pass
        raise
    collect_superseded_generations(root)

fds = checkout_lock_fds(root)
py = str(project_python(root))
phase2 = subprocess.run(
    [py, "-I", "-S", "-u", "-X", "utf8", "-c", phase2_script, str(root), snapshot_id, sibling_snapshots_json],
    cwd=root,
    env=activation_environment(root),
    pass_fds=fds,
    check=False,
)
if phase2.returncode != 0:
    print("Fast completion hit an error; falling back to Hermes source completion...", flush=True)
    fallback = subprocess.run(
        [
            py, "-I", "-S", "-u", "-X", "utf8", "-c",
            phase2_recovery_script, str(root), snapshot_id, sibling_snapshots_json,
        ],
        cwd=root,
        env=activation_environment(root),
        pass_fds=fds,
        check=False,
    )
    if fallback.returncode == 0:
        clear_completion(root)
    sys.exit(fallback.returncode)
`.trim();

// Phase 1 runs under Hermes's `UpdateLock(install_root=root)`. Any precondition failure exits 42
// BEFORE moving HEAD so T3 Code cleanly falls back to stock `hermes update`.
const PHASE1_DRIVER_PYTHON = String.raw`
import json, os, py_compile, signal, subprocess, sys, tempfile
from pathlib import Path
from types import SimpleNamespace

FALLBACK = 42
DEPENDENCIES_FAILED = 43
root = Path(sys.argv[1]).resolve()
target_sha = sys.argv[2]
hermes_home = Path(sys.argv[3]).resolve()
phase1b_script = sys.argv[4]
phase2_script = sys.argv[5]
phase2_recovery_script = sys.argv[6]

sys.path.insert(0, str(root))

def stop(signum, frame):
    # T3 Code is shutting down: leave through the cleanup below, once.
    signal.signal(signum, signal.SIG_IGN)
    sys.exit(128 + signum)

signal.signal(signal.SIGTERM, stop)

try:
    from hermes_cli.update_lock import UpdateLock, checkout_lock_fds
except (ImportError, AttributeError) as exc:
    print(f"This Hermes version does not support fast updates ({exc}).", flush=True)
    sys.exit(FALLBACK)

lock = UpdateLock(install_root=root)
if not lock.acquire():
    print("Another Hermes update holds the update lock.", flush=True)
    sys.exit(FALLBACK)

try:
    try:
        from hermes_agent.compat import install as _install_compat
        _install_compat()
        from pm.environments import activate_dependencies
        activate_dependencies(root)

        from hermes_cli._early_recovery import interrupted_pull_marker
        from hermes_cli.source_releases import resolve_source_target
        from hermes_cli.steward import read_install_stamp
        from hermes_cli.update_channel import channel_record, read_channel_config, resolve_update_channel, rides_default_channel
        from hermes_cli.update_cmd_commit import arm_tree_move, settle_failed_tree_move
        from hermes_cli.update_cmd_maint import _run_pre_update_backup
        from hermes_cli.update_downgrade_guard import downgrade_refusal
        from hermes_cli.venv_sync import arm_completion, clear_completion, completion_pending_path
    except (ImportError, AttributeError) as exc:
        print(f"This Hermes version does not support fast updates ({exc}).", flush=True)
        sys.exit(FALLBACK)

    stamp = read_install_stamp(root)
    if not stamp or stamp.get("updateMechanism") != "self":
        print("Hermes has no record that it updates itself.", flush=True)
        sys.exit(FALLBACK)

    cfg = read_channel_config(hermes_home)
    channel = resolve_update_channel(config=cfg, project_root=root)
    if channel != "stable":
        print(f"Hermes follows its {channel} channel, not stable releases.", flush=True)
        sys.exit(FALLBACK)

    git_env = {k: v for k, v in os.environ.items() if k not in {
        "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE",
        "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    }}
    git_env["GIT_TERMINAL_PROMPT"] = "0"

    def git(*args, pass_fds=()):
        return subprocess.run(
            ["git", *args], cwd=root, env=git_env, stdin=subprocess.DEVNULL, pass_fds=pass_fds,
            capture_output=True, text=True, encoding="utf-8", errors="replace", check=False,
        )

    pre_sha = git("rev-parse", "HEAD").stdout.strip()
    if not pre_sha:
        print("The Hermes checkout has no commit.", flush=True)
        sys.exit(FALLBACK)
    # A finished install already at the release has nothing to do; an unfinished one is stock's to repair.
    settled = not completion_pending_path(root).exists()
    if pre_sha == target_sha:
        if settled:
            print("Hermes is already up to date.", flush=True)
            sys.exit(0)
        print("The last Hermes update did not finish.", flush=True)
        sys.exit(FALLBACK)

    record = channel_record(cfg, root)
    forward_only = rides_default_channel(record, channel, root)
    if forward_only:
        if git("merge-base", "--is-ancestor", target_sha, "HEAD").returncode == 0:
            print("The Hermes checkout is already past this release.", flush=True)
            sys.exit(0 if settled else FALLBACK)

    try:
        resolved = resolve_source_target(channel, ["git"], root, forward_only=forward_only)
    except Exception as exc:
        print(f"The stable release could not be verified ({str(exc).split(':')[0]}).", flush=True)
        sys.exit(FALLBACK)
    if getattr(resolved, "ahead", False) or getattr(resolved, "commit", None) != target_sha:
        print("The stable release is not the version T3 Code found.", flush=True)
        sys.exit(FALLBACK)

    refusal = downgrade_refusal(["git"], root, target_sha, hermes_home)
    if refusal:
        print("Hermes refuses to move to an older release.", flush=True)
        sys.exit(FALLBACK)

    if git("status", "--porcelain", "--untracked-files=no").stdout.strip():
        print("The Hermes checkout has local edits.", flush=True)
        sys.exit(FALLBACK)

    pre_branch_result = git("symbolic-ref", "-q", "--short", "HEAD")
    pre_branch = pre_branch_result.stdout.strip() if pre_branch_result.returncode == 0 else ""
    if not pre_branch:
        in_branch = git("branch", "--contains", "HEAD").stdout.strip()
        at_tag = git("tag", "--points-at", "HEAD").stdout.strip()
        if not in_branch and not at_tag:
            print("The Hermes checkout has a local commit on no branch.", flush=True)
            sys.exit(FALLBACK)

    print("Backing up Hermes data...", flush=True)
    snapshot_id = _run_pre_update_backup(SimpleNamespace(no_backup=False, backup=False))
    sibling_snapshots = {}
    try:
        import hermes_cli.update_cmd_config as _cfg
        raw_siblings = getattr(_cfg, "_LAST_SIBLING_SNAPSHOTS", None)
        if isinstance(raw_siblings, dict):
            sibling_snapshots = {str(k): str(v) for k, v in raw_siblings.items()}
    except Exception:
        pass

    def move_tree(pre, target, *checkout):
        # Hermes's own marker: if this process dies mid-checkout, its next launch puts the tree back.
        arm_tree_move(["git"], root, pre=pre, target=target, stash=None)
        moved = git("checkout", "--quiet", *checkout, pass_fds=checkout_lock_fds(root))
        if moved.returncode == 0:
            interrupted_pull_marker(root).unlink(missing_ok=True)
        return moved

    def roll_back(failure):
        returned = move_tree(target_sha, pre_sha, *([pre_branch] if pre_branch else ["--detach", pre_sha]))
        if returned.returncode == 0:
            clear_completion(root)
            print(f"{failure}, so Hermes is back on the version it had.", file=sys.stderr, flush=True)
        else:
            reason = (returned.stderr or returned.stdout or f"git exited with {returned.returncode}").strip()
            print(f"{failure}, and so did the rollback. Run hermes update to finish: {reason}", file=sys.stderr, flush=True)

    arm_completion(root)
    print("Switching Hermes to the new version...", flush=True)
    def settle():
        whole = settle_failed_tree_move(root)
        if whole and git("rev-parse", "HEAD").stdout.strip() == pre_sha:
            clear_completion(root)
        return whole

    try:
        moved = move_tree(pre_sha, target_sha, "--detach", target_sha)
    except SystemExit:
        settle()
        raise
    if moved.returncode != 0:
        print(moved.stderr or moved.stdout or "git checkout failed", file=sys.stderr, flush=True)
        if not settle():
            print("The update failed halfway. Start hermes once to put its files back, then update again.",
                  file=sys.stderr, flush=True)
            sys.exit(1)
        print("git could not switch the checkout to the new version.", flush=True)
        sys.exit(FALLBACK)

    critical_files = (
        "hermes_bootstrap.py",
        "hermes_cli/main.py",
        "hermes_cli/config.py",
        "hermes_cli/venv_sync.py",
        "hermes_cli/update_lock.py",
        "pm/__init__.py",
        "pm/environments.py",
    )
    with tempfile.TemporaryDirectory(prefix="hermes-syntax-check-") as tmpdir:
        for rel in critical_files:
            path = root / rel
            if not path.exists():
                continue
            try:
                py_compile.compile(str(path), cfile=str(Path(tmpdir) / (rel.replace("/", "__") + "c")), doraise=True)
            except (py_compile.PyCompileError, OSError) as exc:
                print(f"Syntax error in {rel}: {exc}", file=sys.stderr, flush=True)
                roll_back("The new Hermes failed a syntax check")
                sys.exit(1)

    child_env = {k: v for k, v in os.environ.items() if k not in {"PYTHONPATH", "PYTHONHOME", "VIRTUAL_ENV"}}
    child_env["HERMES_HOME"] = str(hermes_home)
    child_env["PYTHONUNBUFFERED"] = "1"
    fds = checkout_lock_fds(root)
    completed = subprocess.run(
        [
            sys.executable, "-I", "-S", "-u", "-X", "utf8", "-c",
            phase1b_script, str(root), phase2_script, snapshot_id or "", json.dumps(sibling_snapshots),
            phase2_recovery_script,
        ],
        cwd=root,
        env=child_env,
        pass_fds=fds,
        check=False,
    )
    if completed.returncode == DEPENDENCIES_FAILED:
        roll_back("Installing the new Hermes dependencies failed")
        sys.exit(1)
    sys.exit(completed.returncode)
finally:
    lock.release()
`.trim();

/**
 * Compiles `files` for the Python Hermes runs on, so the processes started next need not. Best
 * effort: what is left out compiles on first import.
 */
export const compileHermesBytecode = Effect.fn("hermesFastUpdate.compileBytecode")(
  function* (input: {
    readonly checkoutRoot: string;
    readonly files: ReadonlyArray<string>;
    readonly env: NodeJS.ProcessEnv;
  }) {
    const sources = input.files.filter((file) => file.endsWith(".py"));
    if (sources.length === 0 || (yield* HostProcess.Platform) === "win32") return;
    const python = yield* resolveHermesPython(input.checkoutRoot);
    if (python === null) return;
    yield* spawnAndCollect(
      python,
      ChildProcess.make(python, ["-I", "-m", "compileall", "-f", "-qq", "-j", "0", ...sources], {
        cwd: input.checkoutRoot,
        env: input.env,
        stdin: "ignore",
      }),
    ).pipe(Effect.timeout("1 minute"), Effect.ignore);
  },
);

/**
 * Attempts a fast-path update of an official Hermes git checkout to `targetVersion`.
 * Returns `{ _tag: "fallback" }` without modifying the checkout when any precondition does not
 * hold, so callers can run stock `hermes update --yes --no-gateway-restart`.
 */
export const runHermesFastUpdate = Effect.fn("hermesFastUpdate.run")(function* (input: {
  readonly checkoutRoot: string;
  readonly hermesHome: string;
  readonly env: NodeJS.ProcessEnv;
  readonly targetVersion: string | null | undefined;
  readonly timeout: Duration.Input;
  readonly onProgress?: (line: string) => Effect.Effect<void>;
}): Effect.fn.Return<
  HermesFastUpdateResult,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  if ((yield* HostProcess.Platform) === "win32") {
    return { _tag: "fallback", reason: "Fast updates are not available on Windows." } as const;
  }
  const tag = normalizeReleaseTag(input.targetVersion);
  if (tag === null) {
    return {
      _tag: "fallback",
      reason: "The latest Hermes release could not be looked up.",
    } as const;
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  // Require a modern Hermes PM checkout; test fixtures and old checkouts fall back cleanly.
  for (const required of [
    "pyproject.toml",
    "hermes_cli/source_stamp.py",
    "hermes_cli/venv_sync.py",
    "hermes_cli/update_lock.py",
  ]) {
    const exists = yield* fileSystem
      .exists(path.join(input.checkoutRoot, required))
      .pipe(Effect.orElseSucceed(() => false));
    if (!exists) {
      return { _tag: "fallback", reason: "This Hermes is too old for fast updates." } as const;
    }
  }

  if (yield* hasPackagedDesktopApp(input.checkoutRoot)) {
    return {
      _tag: "fallback",
      reason: "The Hermes desktop app built from this checkout has to be rebuilt too.",
    } as const;
  }

  for (const marker of GIT_IN_PROGRESS_MARKERS) {
    const exists = yield* fileSystem
      .exists(path.join(input.checkoutRoot, ".git", marker))
      .pipe(Effect.orElseSucceed(() => false));
    if (exists) {
      return {
        _tag: "fallback",
        reason: "A git operation is unfinished in the Hermes checkout.",
      } as const;
    }
  }

  const shallow = yield* runGit(
    input.checkoutRoot,
    ["rev-parse", "--is-shallow-repository"],
    input.env,
  ).pipe(
    Effect.map((result) => result.code !== 0 || result.stdout.trim() !== "false"),
    Effect.orElseSucceed(() => true),
  );
  if (shallow) {
    return { _tag: "fallback", reason: "The Hermes checkout is a shallow clone." } as const;
  }

  const dirty = yield* runGit(
    input.checkoutRoot,
    ["status", "--porcelain", "--untracked-files=no"],
    input.env,
  ).pipe(
    Effect.map((result) => result.code !== 0 || result.stdout.trim().length > 0),
    Effect.orElseSucceed(() => true),
  );
  if (dirty) {
    return { _tag: "fallback", reason: "The Hermes checkout has local edits." } as const;
  }

  if (!(yield* isOfficialHermesCheckout(input.checkoutRoot, input.env))) {
    return {
      _tag: "fallback",
      reason: "The Hermes checkout does not follow the official repository.",
    } as const;
  }

  const pythonPath = yield* resolveHermesPython(input.checkoutRoot);
  if (pythonPath === null) {
    return { _tag: "fallback", reason: "The Python that runs Hermes was not found." } as const;
  }

  const targetSha = yield* ensureHermesReleaseTag({
    checkoutRoot: input.checkoutRoot,
    version: tag,
    env: input.env,
    ...(input.onProgress ? { onProgress: input.onProgress } : {}),
  });
  if (targetSha === null) {
    return { _tag: "fallback", reason: "The new release could not be fetched." } as const;
  }

  if (input.onProgress) {
    yield* input.onProgress(`Checking Hermes ${tag}…`);
  }

  const runDriver = Effect.gen(function* () {
    const driverEnv: NodeJS.ProcessEnv = {
      ...input.env,
      HERMES_HOME: input.hermesHome,
      PYTHONUNBUFFERED: "1",
    };
    delete driverEnv.PYTHONPATH;
    delete driverEnv.PYTHONHOME;
    delete driverEnv.VIRTUAL_ENV;

    const child = yield* spawner
      .spawn(
        ChildProcess.make(
          pythonPath,
          [
            "-I",
            "-S",
            "-u",
            "-X",
            "utf8",
            "-c",
            PHASE1_DRIVER_PYTHON,
            input.checkoutRoot,
            targetSha,
            input.hermesHome,
            PHASE1B_DEPS_PYTHON,
            PHASE2_PYTHON,
            PHASE2_RECOVERY_PYTHON,
          ],
          {
            cwd: input.checkoutRoot,
            env: driverEnv,
            stdin: "ignore",
          },
        ),
      )
      .pipe(Effect.orElseSucceed(() => null));
    if (child === null) {
      return { _tag: "fallback", reason: "The fast updater could not be started." } as const;
    }
    yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore));

    const onProgress = input.onProgress;
    const progress = yield* forkProgressPublisher(onProgress, PROGRESS_INTERVAL);

    const observed = yield* Effect.all(
      [
        collectTailTextWithProgress(
          child.stdout,
          FAST_UPDATE_OUTPUT_MAX_BYTES,
          onProgress,
          progress.pendingProgress,
        ),
        collectTailTextWithProgress(
          child.stderr,
          FAST_UPDATE_OUTPUT_MAX_BYTES,
          onProgress,
          progress.pendingProgress,
        ),
        child.exitCode.pipe(Effect.map(Number)),
      ],
      { concurrency: "unbounded" },
    ).pipe(
      Effect.tap(() => progress.finish),
      Effect.orElseSucceed(() => null),
    );
    if (observed === null) {
      return {
        _tag: "failed",
        output: "Hermes fast update failed while reading driver output.",
      } as const;
    }

    const [stdout, stderr, code] = observed;
    const output = `${stdout}${stderr}`;
    if (code === 0) {
      return { _tag: "updated", output } as const;
    }
    if (code === FALLBACK_EXIT_CODE) {
      // The driver says why on its last line of stdout.
      const reason = stdout
        .split("\n")
        .map(toProgressLine)
        .findLast((line) => line !== null);
      return {
        _tag: "fallback",
        reason: reason ?? "The fast updater does not support this install.",
      } as const;
    }
    return { _tag: "failed", output } as const;
  }).pipe(Effect.scoped);

  return yield* runDriver.pipe(
    Effect.timeoutOption(input.timeout),
    Effect.map((result) =>
      Option.getOrElse(
        result,
        () =>
          ({
            _tag: "failed",
            output: "Hermes fast update did not finish in time and was stopped.",
          }) as const,
      ),
    ),
  );
});
