/**
 * The Hermes patches this server ships, with several versions each for different Hermes commits
 * (`infra/hermes/patches.json`). State is read with `git apply --check` both ways, never recorded,
 * so it holds whoever touched the checkout last.
 */
import {
  HermesPatchId,
  type HermesPatch,
  type HermesPatchMisfitReason,
  type HermesPatchState,
} from "@t3tools/contracts/hermesPatches";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";

import { resolveCommandPath } from "@t3tools/shared/shell";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import {
  HermesCheckoutWriteError,
  withHermesCheckoutRollback,
  type SaveHermesFiles,
} from "./hermesCheckoutRollback.ts";
import { HERMES_PATCH_ADDED_BLOBS, HERMES_PATCH_FILES } from "./hermesPatchFiles.generated.ts";

export interface HermesPatchVersion {
  /** The Hermes commit this version was made and verified against. */
  readonly hermesCommit: string;
  readonly hermesCommitDate: string;
  /** Patch text, as `git apply` reads it. */
  readonly content: string;
}

export interface HermesPatchDefinition {
  readonly id: HermesPatchId;
  readonly title: string;
  readonly neededFor: string;
  /** Kept only so a checkout that has it can remove it: never applied, and listed only while applied. */
  readonly retired?: boolean;
  /** Changes what Hermes does rather than what T3 Code can show, so it is never recommended. */
  readonly optional?: boolean;
  /** Blobs any version ever shipped wrote to a path it added, deleted versions included. */
  readonly addedBlobs?: Readonly<Record<string, ReadonlyArray<string>>>;
  /** Newest first. */
  readonly versions: ReadonlyArray<HermesPatchVersion>;
}

/** Serializes everything that changes a Hermes checkout: updates and patches. */
export const HERMES_UPDATE_LOCK_KEY = "hermes";

/**
 * Held, across every T3 server on this machine, only while patches are being taken off or put on,
 * so a status read never mistakes an update in progress for missing patches. Taken inside the
 * update lock, never around it.
 */
export const HERMES_CHECKOUT_LOCK_KEY = "hermes-checkout";

/** Applying it also opts CLIProxyAPI endpoints in (`hermesFastModeConfig.ts`). */
export const HERMES_FAST_MODE_PATCH_ID = HermesPatchId.make("acp-fast-mode");

/** Applying it also turns its plugin on (`hermesSessionResetConfig.ts`). */
export const HERMES_SESSION_RESET_PATCH_ID = HermesPatchId.make("session-reset-policy");

/** With it, a session `hermes acp` reopens takes that launch's `--yolo`, on or off. */
const HERMES_LAUNCH_YOLO_PATCH_ID = HermesPatchId.make("acp-launch-yolo-resume");

export const HERMES_PATCHES: ReadonlyArray<HermesPatchDefinition> = HERMES_PATCH_FILES.map(
  (patch) => ({
    id: HermesPatchId.make(patch.id),
    title: patch.title,
    neededFor: patch.neededFor,
    ...(patch.retired === true ? { retired: true } : {}),
    ...(patch.optional === true ? { optional: true } : {}),
    addedBlobs: HERMES_PATCH_ADDED_BLOBS,
    versions: patch.versions.map(({ hermesCommit, hermesCommitDate, content }) => ({
      hermesCommit,
      hermesCommitDate,
      content,
    })),
  }),
);

/**
 * The non-test source files the patches touch, relative to the checkout.
 * A running gateway that started before one of them last changed still runs
 * the code from before the change.
 */
export const hermesPatchedSourceFiles = (
  patches: ReadonlyArray<HermesPatchDefinition> = HERMES_PATCHES,
): ReadonlyArray<string> => {
  const files = new Set<string>();
  for (const patch of patches) {
    for (const version of patch.versions) {
      for (const match of version.content.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)) {
        const file = match[2]!;
        if (!file.startsWith("tests/")) files.add(file);
      }
    }
  }
  return [...files];
};

const PATCHED_SOURCE_FILES = hermesPatchedSourceFiles();

/** A launcher is a few lines of shell; anything larger is the program itself. */
const LAUNCHER_MAX_BYTES = 64 * 1024;
const LAUNCHER_MAX_HOPS = 3;
const LAUNCHER_EXEC = /^\s*exec\s+["']?(\/[^\s"']+)/m;

/**
 * The git checkout a Hermes executable was installed from, or null. Follows `sh` launchers to
 * `<checkout>/venv/bin/hermes` or `<checkout>/.hermes/bin/hermes`; Nix, Docker, apt and pip
 * installs have none.
 */
export const resolveHermesGitCheckout = Effect.fn("resolveHermesGitCheckout")(function* (
  realCommandPath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let candidate = realCommandPath;
  for (let hop = 0; hop <= LAUNCHER_MAX_HOPS; hop++) {
    const checkoutRoot = path.dirname(path.dirname(path.dirname(candidate)));
    const isGitCheckout = yield* fileSystem
      .exists(path.join(checkoutRoot, ".git"))
      .pipe(Effect.orElseSucceed(() => false));
    if (isGitCheckout) return checkoutRoot;
    const script = yield* fileSystem.stat(candidate).pipe(
      Effect.flatMap((info) =>
        info.type === "File" && Number(info.size) <= LAUNCHER_MAX_BYTES
          ? fileSystem.readFileString(candidate)
          : Effect.succeed(""),
      ),
      Effect.orElseSucceed(() => ""),
    );
    const target = script.startsWith("#!") ? LAUNCHER_EXEC.exec(script)?.[1] : undefined;
    if (target === undefined) return null;
    candidate = yield* fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => target));
  }
  return null;
});

/** The checkout a configured Hermes binary runs from, or why there is none. */
export const locateHermesCheckout = Effect.fn("locateHermesCheckout")(function* (
  binaryPath: string,
  env: NodeJS.ProcessEnv,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const commandPath = yield* resolveCommandPath(binaryPath || "hermes", { env }).pipe(
    Effect.orElseSucceed(() => null),
  );
  if (commandPath === null) return { availability: "hermesNotFound" } as const;
  const realCommandPath = yield* fileSystem
    .realPath(commandPath)
    .pipe(Effect.orElseSucceed(() => null));
  const checkoutRoot =
    realCommandPath === null ? null : yield* resolveHermesGitCheckout(realCommandPath);
  return checkoutRoot === null
    ? ({ availability: "notGitCheckout" } as const)
    : ({ availability: "ready", checkoutRoot, commandPath } as const);
});

/**
 * Runs git in the checkout. Inherited repository bindings (a server started
 * from a git hook, say) would otherwise point git at a different repository.
 */
const runGit = (
  checkoutRoot: string,
  args: ReadonlyArray<string>,
  env: { readonly GIT_INDEX_FILE?: string } = {},
) =>
  spawnAndCollect(
    "git",
    // `core.safecrlf=true` would refuse to read a file whose line endings the user changed.
    ChildProcess.make("git", ["-c", "core.safecrlf=false", ...args], {
      cwd: checkoutRoot,
      env: {
        ...process.env,
        GIT_DIR: undefined,
        GIT_WORK_TREE: undefined,
        GIT_COMMON_DIR: undefined,
        GIT_INDEX_FILE: undefined,
        GIT_OBJECT_DIRECTORY: undefined,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
        ...env,
      },
    }),
  );

class HermesGitReadError extends Schema.TaggedError<HermesGitReadError>()("HermesGitReadError", {
  subcommand: Schema.String,
  exitCode: Schema.Number,
}) {
  override get message(): string {
    return `git ${this.subcommand} exited with code ${this.exitCode} in the Hermes checkout.`;
  }
}

/** For a step whose failure (a full disk, say) would pass for a checkout without patches. */
const requireGit = Effect.fnUntraced(function* (...input: Parameters<typeof runGit>) {
  const result = yield* runGit(...input);
  if (result.code === 0) return result;
  return yield* new HermesGitReadError({
    subcommand: input[1][0] ?? "",
    exitCode: result.code,
  });
});

/** A file of ours in the checkout's git directory, where no status, stash, or update sees it. */
export const resolveHermesGitFile = Effect.fn("resolveHermesGitFile")(function* (
  checkoutRoot: string,
  name: string,
) {
  const path = yield* Path.Path;
  const { stdout } = yield* requireGit(checkoutRoot, ["rev-parse", "--git-path", name]);
  return path.resolve(checkoutRoot, stdout.trim());
});

const UPDATE_MARKER_MAX_AGE_MS = 6 * 60 * 60_000;

/**
 * Whether `hermes update` is running outside T3 Code, from the marker it keeps in its home (pid on
 * the first line). It takes local changes off and puts them back, so nobody else may touch them.
 */
export const isHermesUpdating = Effect.fn("isHermesUpdating")(function* (hermesHome: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // A named profile's home sits at <root>/profiles/<name>; the marker is in the root.
  const parent = path.dirname(hermesHome);
  const root = path.basename(parent) === "profiles" ? path.dirname(parent) : hermesHome;
  const marker = path.join(root, ".hermes-update-in-progress");
  const { mtime } = yield* fileSystem
    .stat(marker)
    .pipe(Effect.orElseSucceed(() => ({ mtime: Option.none<Date>() })));
  const now = yield* Clock.currentTimeMillis;
  // Past this it was left by a crash, and its pid may belong to something else by now.
  if (now - (Option.getOrNull(mtime)?.getTime() ?? 0) > UPDATE_MARKER_MAX_AGE_MS) return false;
  const pid = Number.parseInt(
    yield* fileSystem.readFileString(marker).pipe(Effect.orElseSucceed(() => "")),
    10,
  );
  if (!(pid > 0)) return false;
  return yield* Effect.sync(() => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (cause) {
      return (cause as { code?: unknown } | null)?.code === "EPERM";
    }
  });
});

/** Writes every version of the given patches to a scoped temp directory for `git apply`. */
const writeHermesPatchFiles = Effect.fn("writeHermesPatchFiles")(function* (
  patches: ReadonlyArray<HermesPatchDefinition>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-hermes-patches-" });
  const files = new Map<HermesPatchId, ReadonlyArray<string>>();
  for (const patch of patches) {
    const versionFiles: string[] = [];
    for (const [index, version] of patch.versions.entries()) {
      const file = path.join(directory, `${patch.id}.${index}.patch`);
      yield* fileSystem.writeFileString(file, version.content);
      versionFiles.push(file);
    }
    files.set(patch.id, versionFiles);
  }
  return files;
});

// The ways of taking other applied patches out that are tried when picking
// the applied version: one per combination of their reversing versions.
const MAX_OTHER_COMBINATIONS = 16;

// Every patch is read at once, so this keeps a full read to a few dozen git
// processes however many versions the manifest retains.
const GIT_CHECK_CONCURRENCY = 4;

/**
 * The version files, newest first, that git accepts. `--check` only reads, so
 * the versions are checked side by side rather than one git process after
 * another.
 */
const fitting = (
  checkoutRoot: string,
  versionFiles: ReadonlyArray<string>,
  args: ReadonlyArray<string>,
  env?: { readonly GIT_INDEX_FILE: string },
) =>
  Effect.forEach(versionFiles, (file) => runGit(checkoutRoot, [...args, file], env), {
    concurrency: GIT_CHECK_CONCURRENCY,
  }).pipe(Effect.map((results) => versionFiles.filter((_, index) => results[index]?.code === 0)));

/** The newest of the version files git accepts, or undefined; versions after a fit go unread. */
const newestFitting = Effect.fnUntraced(function* (
  checkoutRoot: string,
  versionFiles: ReadonlyArray<string>,
  args: ReadonlyArray<string>,
  env: { readonly GIT_INDEX_FILE: string },
) {
  for (let start = 0; start < versionFiles.length; start += GIT_CHECK_CONCURRENCY) {
    const batch = versionFiles.slice(start, start + GIT_CHECK_CONCURRENCY);
    const [file] = yield* fitting(checkoutRoot, batch, args, env);
    if (file !== undefined) return file;
  }
  return undefined;
});

/**
 * Every repository path a patch reads or writes, from its `diff --git`,
 * `rename`/`copy`, and `---`/`+++` headers: a rename's source as well as its
 * destination.
 */
const patchFilePaths = (content: string): ReadonlySet<string> => {
  const paths = new Set<string>();
  const header =
    /^(?:diff --git a\/(\S+) b\/(\S+)|(?:rename|copy) (?:from|to) (.+)|(?:---|\+\+\+) [ab]\/(.+))$/gm;
  for (const match of content.matchAll(header)) {
    for (const path of match.slice(1)) if (path !== undefined) paths.add(path);
  }
  return paths;
};

/**
 * The applied version among those that reverse cleanly, or null when that can't be proven. Prefer a
 * version whose result matches the checkout once other applied patches are taken out, else a lone
 * version that applies to HEAD. Checks use scratch indexes; null makes Remove refuse rather than
 * guess.
 */
const pickAppliedVersion = Effect.fn("pickHermesAppliedVersion")(function* (
  checkoutRoot: string,
  candidates: ReadonlyArray<string>,
  allOthers: ReadonlyArray<ReadonlyArray<string>>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-hermes-index-" });
  const pathsOf = (files: ReadonlyArray<string>) =>
    Effect.forEach(files, (file) =>
      fileSystem.readFileString(file).pipe(Effect.map(patchFilePaths)),
    ).pipe(Effect.map((sets) => sets.flatMap((set) => [...set])));
  // Compared over every path any candidate touches, both sides of a rename included: a version that
  // changes fewer files would otherwise match while another's change sits elsewhere. Only other
  // patches' versions sharing one of those files matter; the rest, and any edit in their files,
  // have no bearing on this patch.
  const candidatePaths = new Set(yield* pathsOf(candidates));
  if (candidatePaths.size === 0) return null;
  // Each other patch sharing a file with the candidates may have one of its
  // versions applied, or none: its change can be upstream's own, or absent.
  // Every way of choosing is tried.
  const choices: ReadonlyArray<string | null>[] = [];
  for (const versionFiles of allOthers) {
    const options: (string | null)[] = [null];
    // Only versions that share a file and reverse from the working tree can
    // be the applied one, so only those count toward the cap below.
    const sharing: string[] = [];
    for (const file of versionFiles) {
      const touched = yield* pathsOf([file]);
      if (touched.some((path) => candidatePaths.has(path))) sharing.push(file);
    }
    options.push(...(yield* fitting(checkoutRoot, sharing, ["apply", "--check", "-R"])));
    if (options.length > 1) choices.push(options);
  }
  const combinations = choices.reduce<ReadonlyArray<ReadonlyArray<string>>>(
    (acc, options) =>
      acc.flatMap((combo) => options.map((file) => (file === null ? combo : [...combo, file]))),
    [[]],
  );
  if (combinations.length > MAX_OTHER_COMBINATIONS) return null;
  // Per choice, the working tree over the candidates' paths and the chosen versions' own, as a
  // tree, with the chosen versions reversed out. Built through a scratch index so files a patch
  // added, which `git apply` leaves untracked, count too; a plain `git diff` would skip them. Paths
  // no chosen version touches stay at HEAD, so edits there have no bearing.
  const normalized = new Set<string>();
  for (const [index, combo] of combinations.entries()) {
    const env = { GIT_INDEX_FILE: path.join(directory, `index-worktree-${index}`) };
    const paths = new Set([...candidatePaths, ...(yield* pathsOf(combo))]);
    if ((yield* runGit(checkoutRoot, ["read-tree", "HEAD"], env)).code !== 0) continue;
    const staged = yield* runGit(
      checkoutRoot,
      ["update-index", "--add", "--remove", "--", ...paths],
      env,
    );
    if (staged.code !== 0) continue;
    let reversedAll = true;
    for (const file of combo) {
      if ((yield* runGit(checkoutRoot, ["apply", "--cached", "-R", file], env)).code !== 0) {
        reversedAll = false;
        break;
      }
    }
    if (!reversedAll) continue;
    const tree = yield* runGit(checkoutRoot, ["write-tree"], env);
    if (tree.code === 0) normalized.add(tree.stdout.trim());
  }
  const checks = yield* Effect.forEach(
    candidates,
    (file, index) =>
      Effect.gen(function* () {
        const env = { GIT_INDEX_FILE: path.join(directory, `index-${index}`) };
        const missing = { file, onHead: false, tree: null, matches: false } as const;
        if ((yield* runGit(checkoutRoot, ["read-tree", "HEAD"], env)).code !== 0) return missing;
        if ((yield* runGit(checkoutRoot, ["apply", "--cached", file], env)).code !== 0) {
          return missing;
        }
        const written = yield* runGit(checkoutRoot, ["write-tree"], env);
        const tree = written.code === 0 ? written.stdout.trim() : null;
        return { file, onHead: true, tree, matches: tree !== null && normalized.has(tree) };
      }),
    { concurrency: GIT_CHECK_CONCURRENCY },
  );
  // A version that rebuilds the checkout exactly also undoes back to HEAD.
  // Several can, once the other patches are taken out more than one way;
  // they are interchangeable only when they build the same tree.
  const exact = checks.filter((check) => check.matches);
  if (exact.length > 0) {
    return exact.every((check) => check.tree === exact[0]!.tree) ? exact[0]!.file : null;
  }
  // Otherwise take only a lone version that applies to HEAD, or on another patch's version it
  // builds on, without also reversing from HEAD: HEAD can hold a patch's before and after text in
  // different places, and reversing would rewrite upstream text.
  if (candidates.length !== 1) return null;
  const only = candidates[0]!;
  const headEnv = { GIT_INDEX_FILE: path.join(directory, "index-head") };
  if ((yield* runGit(checkoutRoot, ["read-tree", "HEAD"], headEnv)).code !== 0) return null;
  const reversesOnHead = yield* runGit(
    checkoutRoot,
    ["apply", "--check", "--cached", "-R", only],
    headEnv,
  );
  if (reversesOnHead.code === 0) return null;
  if (checks[0]!.onHead) return only;
  for (const [index, base] of allOthers.flat().entries()) {
    const env = { GIT_INDEX_FILE: path.join(directory, `index-base-${index}`) };
    if ((yield* runGit(checkoutRoot, ["read-tree", "HEAD"], env)).code !== 0) continue;
    if ((yield* runGit(checkoutRoot, ["apply", "--cached", base], env)).code !== 0) continue;
    const builds = yield* runGit(checkoutRoot, ["apply", "--check", "--cached", only], env);
    if (builds.code === 0) return only;
  }
  return null;
}, Effect.scoped);

/**
 * The version to apply when several fit: the newest made for a commit HEAD contains, since older
 * versions can fit other text occurrences. Without a known commit, only versions producing the same
 * tree are interchangeable; else null and Apply refuses.
 */
const pickForwardVersion = Effect.fn("pickHermesForwardVersion")(function* (
  checkoutRoot: string,
  candidates: ReadonlyArray<{ readonly file: string; readonly hermesCommit: string }>,
) {
  for (const candidate of candidates) {
    const contained = yield* runGit(checkoutRoot, [
      "merge-base",
      "--is-ancestor",
      candidate.hermesCommit,
      "HEAD",
    ]);
    if (contained.code === 0) return candidate.file;
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-hermes-index-" });
  const trees = yield* Effect.forEach(
    candidates,
    (candidate, index) =>
      Effect.gen(function* () {
        const env = { GIT_INDEX_FILE: path.join(directory, `index-${index}`) };
        if ((yield* runGit(checkoutRoot, ["read-tree", "HEAD"], env)).code !== 0) return null;
        const applied = yield* runGit(checkoutRoot, ["apply", "--cached", candidate.file], env);
        if (applied.code !== 0) return null;
        const tree = yield* runGit(checkoutRoot, ["write-tree"], env);
        return tree.code === 0 ? tree.stdout.trim() : null;
      }),
    { concurrency: GIT_CHECK_CONCURRENCY },
  );
  const first = trees[0];
  return first != null && trees.every((tree) => tree === first) ? candidates[0]!.file : null;
}, Effect.scoped);

/**
 * Files the patch adds that already sit untracked in the checkout, byte for byte as a version
 * shipped now or before writes them. A `hermes update` whose autostash restore conflicts resets tracked files
 * only, leaving the stash's untracked ones behind, and `git apply` refuses to create a file that
 * exists. Anything else at those paths is the user's and blocks applying.
 */
const readLeftoverAddedFiles = Effect.fn("readHermesLeftoverAddedFiles")(function* (
  checkoutRoot: string,
  patch: HermesPatchDefinition,
) {
  const added = /^diff --git a\/\S+ b\/(\S+)\nnew file mode \d+\nindex 0+\.\.([0-9a-f]+)$/gm;
  const blobs = new Map<string, string[]>();
  for (const version of patch.versions) {
    for (const [, file, blob] of version.content.matchAll(added)) {
      // `--exclude` takes a glob.
      if (file === undefined || blob === undefined || /[*?[\\]/.test(file)) continue;
      blobs.set(file, [...(blobs.get(file) ?? []), blob]);
    }
  }
  for (const [file, known] of blobs) known.push(...(patch.addedBlobs?.[file] ?? []));
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const leftovers: string[] = [];
  for (const [file, known] of blobs) {
    // A link may share its content with a file of the user's, which deleting it would lose.
    const info = yield* fileSystem
      .lstat(path.join(checkoutRoot, file))
      .pipe(Effect.orElseSucceed(() => null));
    if (info?.type !== "File" || Option.getOrElse(info.nlink, () => 1n) !== 1n) continue;
    const tracked = yield* runGit(checkoutRoot, ["ls-files", "--error-unmatch", "--", file]);
    if (tracked.code === 0) continue;
    const hash = yield* runGit(checkoutRoot, ["hash-object", "--", file]);
    if (hash.code !== 0) continue;
    const object = hash.stdout.trim();
    if (known.some((blob) => object.startsWith(blob))) leftovers.push(file);
  }
  return leftovers;
});

/**
 * Where one patch stands, and the version file that got it there: the version
 * whose change the checkout contains, or the one that applies cleanly. A null
 * file means the state is known but not which version made it, and changing it
 * is refused. `leftovers` are added files to clear before applying.
 */
const resolvePatchState = Effect.fn("resolveHermesPatchState")(function* (
  checkoutRoot: string,
  patch: HermesPatchDefinition,
  files: ReadonlyMap<HermesPatchId, ReadonlyArray<string>>,
) {
  const versionFiles = files.get(patch.id) ?? [];
  const others = [...files].filter(([id]) => id !== patch.id).map(([, other]) => other);
  const result = (
    state: HermesPatchState,
    file: string | null,
    leftovers: ReadonlyArray<string> = [],
  ) => ({ state, file, leftovers });
  // Reverse first, over every version: a checkout that already has a change
  // must read as applied, not as a conflict of a forward patch with itself.
  // Even a lone candidate is checked against HEAD: a change upstream now
  // carries reverses cleanly too, and removing it would rewrite upstream code.
  const reverse = yield* fitting(checkoutRoot, versionFiles, ["apply", "--check", "-R"]);
  if (reverse.length > 0) {
    return result("applied", yield* pickAppliedVersion(checkoutRoot, reverse, others));
  }
  let forward = yield* fitting(checkoutRoot, versionFiles, ["apply", "--check"]);
  const leftovers = forward.length === 0 ? yield* readLeftoverAddedFiles(checkoutRoot, patch) : [];
  if (leftovers.length > 0) {
    const exclude = leftovers.map((leftover) => `--exclude=${leftover}`);
    forward = yield* fitting(checkoutRoot, versionFiles, ["apply", "--check", ...exclude]);
  }
  const fits = (file: string | null) => result("notApplied", file, leftovers);
  if (forward.length === 1) return fits(forward[0]!);
  if (forward.length > 1) {
    const candidates = forward.map((file) => ({
      file,
      hermesCommit: patch.versions[versionFiles.indexOf(file)]?.hermesCommit ?? "",
    }));
    return fits(yield* pickForwardVersion(checkoutRoot, candidates));
  }
  return result("doesNotApply", null);
});

/** Paths every version of a patch touches. */
export const hermesPatchTouchedPaths = (patch: HermesPatchDefinition) =>
  new Set(patch.versions.flatMap((version) => [...patchFilePaths(version.content)]));

/** Paths with uncommitted changes, untracked files included. */
export const readHermesDirtyPaths = Effect.fn("readHermesDirtyPaths")(function* (
  checkoutRoot: string,
  pathspecs?: ReadonlyArray<string>,
) {
  const args = ["status", "--porcelain=v1", "-z", "--untracked-files=all"];
  if (pathspecs !== undefined) {
    if (pathspecs.length === 0) return new Set<string>();
    args.push("--", ...pathspecs);
  }
  const result = yield* requireGit(checkoutRoot, args);
  const paths = new Set<string>();
  const fields = result.stdout.split("\0");
  for (let index = 0; index < fields.length; index++) {
    const entry = fields[index]!;
    if (entry.length < 4) continue;
    paths.add(entry.slice(3));
    // A rename or copy carries its source path as the next field.
    if (entry[0] === "R" || entry[0] === "C") {
      const source = fields[++index];
      if (source) paths.add(source);
    }
  }
  return paths;
});

/**
 * The given patches whose change sits in HEAD itself (committed, or carried
 * upstream) rather than only in the working tree: some version reverses
 * against HEAD in a scratch index. Removing one of those would leave a
 * reverse diff behind, not a clean tree.
 */
export const readHermesPatchesInHead = Effect.fn("readHermesPatchesInHead")(function* (
  checkoutRoot: string,
  patches: ReadonlyArray<HermesPatchDefinition>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = yield* writeHermesPatchFiles(patches);
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-hermes-index-" });
  const env = { GIT_INDEX_FILE: path.join(directory, "index") };
  if ((yield* runGit(checkoutRoot, ["read-tree", "HEAD"], env)).code !== 0) {
    return new Set<HermesPatchId>();
  }
  const inHead = yield* Effect.forEach(
    patches,
    (patch) =>
      fitting(
        checkoutRoot,
        files.get(patch.id) ?? [],
        ["apply", "--check", "--cached", "-R"],
        env,
      ).pipe(Effect.map((reversing) => (reversing.length > 0 ? [patch.id] : []))),
    { concurrency: "unbounded" },
  );
  return new Set(inHead.flat());
}, Effect.scoped);

/** The checkout's HEAD, abbreviated, or null in a repository without commits. */
export const readHermesHeadCommit = (checkoutRoot: string) =>
  runGit(checkoutRoot, ["rev-parse", "--short", "HEAD"]).pipe(
    Effect.map((result) => (result.code === 0 ? result.stdout.trim() || null : null)),
  );

/**
 * The newest stash entry, or null when there is none or git cannot say. In full: `git stash` takes
 * an abbreviated hash that happens to be all digits for an entry's number.
 */
export const readHermesStashTop = (checkoutRoot: string) =>
  runGit(checkoutRoot, ["rev-parse", "-q", "--verify", "refs/stash"]).pipe(
    Effect.map((result) => (result.code === 0 ? result.stdout.trim() || null : null)),
    Effect.orElseSucceed(() => null),
  );

/**
 * Every path a stash entry changes, both ends of a rename and files it holds as untracked included.
 * Null when git cannot say.
 */
export const readHermesStashPaths = (checkoutRoot: string, stash: string) =>
  runGit(checkoutRoot, [
    "stash",
    "show",
    "--name-only",
    "--no-renames",
    "--include-untracked",
    "-z",
    stash,
  ]).pipe(
    Effect.map((result) =>
      result.code === 0
        ? new Set(result.stdout.split("\0").filter((path) => path.length > 0))
        : null,
    ),
    Effect.orElseSucceed(() => null),
  );

const isAncestor = (checkoutRoot: string, ancestor: string, descendant: string) =>
  runGit(checkoutRoot, ["merge-base", "--is-ancestor", ancestor, descendant]).pipe(
    Effect.map((result) => result.code === 0),
  );

/**
 * Whether HEAD is older than a version's Hermes commit, so updating Hermes moves toward it.
 * Ancestry decides when the commit is known locally, including a HEAD whose local commits sit on an
 * older base; a commit the checkout has never fetched falls back to comparing HEAD's committer date
 * with the recorded commit date.
 */
const isHeadOlderThan = Effect.fn("isHermesHeadOlderThan")(function* (
  checkoutRoot: string,
  version: HermesPatchVersion,
) {
  const known = yield* runGit(checkoutRoot, ["cat-file", "-e", `${version.hermesCommit}^{commit}`]);
  if (known.code === 0) {
    // Checked first so HEAD at the version's own commit reads as not older.
    if (yield* isAncestor(checkoutRoot, version.hermesCommit, "HEAD")) return false;
    if (yield* isAncestor(checkoutRoot, "HEAD", version.hermesCommit)) return true;
    // Diverged: local commits on an older upstream base, which `hermes update`
    // rebases forward. The version is ahead whenever it lies past the point
    // the two lines split, however recent the local tip is.
    const base = yield* runGit(checkoutRoot, ["merge-base", "HEAD", version.hermesCommit]);
    if (base.code === 0) return base.stdout.trim() !== "";
  }
  const headDate = yield* runGit(checkoutRoot, ["log", "-1", "--format=%cI", "HEAD"]);
  const head = Date.parse(headDate.stdout.trim());
  const recorded = Date.parse(version.hermesCommitDate);
  return Number.isFinite(head) && Number.isFinite(recorded) && head < recorded;
});

/**
 * Why a patch that applies in neither direction does not fit, which decides
 * what the user can do about it. `userEdits` are the user's own edits, apart
 * from the changes of patches that are applied.
 */
export const classifyHermesPatchMisfit = Effect.fn("classifyHermesPatchMisfit")(function* (
  checkoutRoot: string,
  patch: HermesPatchDefinition,
  userEdits: ReadonlySet<string>,
) {
  for (const path of hermesPatchTouchedPaths(patch)) {
    if (userEdits.has(path)) return "localChanges" satisfies HermesPatchMisfitReason;
  }
  const newest = patch.versions[0];
  if (newest === undefined) return "awaitingPatchUpdate" satisfies HermesPatchMisfitReason;
  const reason: HermesPatchMisfitReason = (yield* isHeadOlderThan(checkoutRoot, newest))
    ? "hermesTooOld"
    : "awaitingPatchUpdate";
  return reason;
});

const changedLines = (content: string) => content.match(/^[+-](?![+-]{2} )/gm)?.length ?? 0;

/**
 * Of the versions that reverse, the one that is on. One that changes more explains more of the
 * checkout, and nothing it changes could be missing; between equals, the one Apply would pick.
 */
const pickReversingVersion = Effect.fn("pickHermesReversingVersion")(function* (
  checkoutRoot: string,
  patch: HermesPatchDefinition,
  versionFiles: ReadonlyArray<string>,
  reversing: ReadonlyArray<string>,
) {
  if (reversing.length === 1) return reversing[0]!;
  const versionOf = (file: string) => patch.versions[versionFiles.indexOf(file)]!;
  const most = Math.max(...reversing.map((file) => changedLines(versionOf(file).content)));
  const largest = reversing.filter((file) => changedLines(versionOf(file).content) === most);
  for (const file of largest) {
    if (yield* isAncestor(checkoutRoot, versionOf(file).hermesCommit, "HEAD")) return file;
  }
  return largest[0]!;
});

/**
 * Where every patch stands, tried on scratch indexes as the stack they form: one may reverse only
 * with later ones off, and fit only with earlier ones on. `restorable` are the `wanted` ones that go
 * on together; with no `userEdits` (changes no patch explains), `lifts` lead exactly back to HEAD.
 */
export const readHermesPatchStack = Effect.fn("readHermesPatchStack")(function* (
  checkoutRoot: string,
  patches: ReadonlyArray<HermesPatchDefinition> = HERMES_PATCHES,
  wanted: (patch: HermesPatchDefinition) => boolean = () => true,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = yield* writeHermesPatchFiles(patches);
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-hermes-index-" });
  const indexAt = (name: string) => ({ GIT_INDEX_FILE: path.join(directory, name) });
  const head = indexAt("head");
  // The checkout as it is, and the same with applied patches taken out.
  const current = indexAt("current");
  const unpatched = indexAt("unpatched");
  const touched = [...new Set(patches.flatMap((patch) => [...hermesPatchTouchedPaths(patch)]))];
  const dirty = [...(yield* readHermesDirtyPaths(checkoutRoot, touched))];
  for (const env of [head, current, unpatched]) {
    yield* requireGit(checkoutRoot, ["read-tree", "HEAD"], env);
    if (env === head || dirty.length === 0) continue;
    yield* requireGit(checkoutRoot, ["update-index", "--add", "--remove", "--", ...dirty], env);
  }

  // Top of the stack first: the order that takes them off, each with the version that is on.
  const lifts: { readonly patch: HermesPatchDefinition; readonly version: number }[] = [];
  const applied = new Set<HermesPatchId>();
  let pending = patches.toReversed();
  for (let progressed = true; progressed;) {
    progressed = false;
    for (const patch of pending) {
      const versionFiles = files.get(patch.id) ?? [];
      const reversing = yield* fitting(
        checkoutRoot,
        versionFiles,
        ["apply", "--check", "--cached", "-R"],
        unpatched,
      );
      if (reversing.length === 0) continue;
      const file = yield* pickReversingVersion(checkoutRoot, patch, versionFiles, reversing);
      applied.add(patch.id);
      progressed = true;
      // A change HEAD already holds is not the working tree's to take out.
      const inHead = yield* runGit(
        checkoutRoot,
        ["apply", "--check", "--cached", "-R", file],
        head,
      );
      if (inHead.code !== 0) {
        yield* requireGit(checkoutRoot, ["apply", "--cached", "-R", file], unpatched);
        lifts.push({ patch, version: versionFiles.indexOf(file) });
      }
    }
    pending = pending.filter((patch) => !applied.has(patch.id));
  }

  const missing = patches.filter((patch) => !applied.has(patch.id) && patch.retired !== true);
  const leftovers = new Set(
    (yield* Effect.forEach(missing, (patch) => readLeftoverAddedFiles(checkoutRoot, patch))).flat(),
  );
  if (leftovers.size > 0) {
    yield* requireGit(
      checkoutRoot,
      ["update-index", "--force-remove", "--", ...leftovers],
      current,
    );
  }
  // What is left once patches and leftovers are accounted for is the user's own.
  const residue = yield* requireGit(
    checkoutRoot,
    ["diff-index", "--cached", "--name-only", "-z", "HEAD"],
    unpatched,
  );
  const userEdits = new Set(
    residue.stdout.split("\0").filter((entry) => entry.length > 0 && !leftovers.has(entry)),
  );

  const fitsNow = (patch: HermesPatchDefinition) =>
    newestFitting(
      checkoutRoot,
      files.get(patch.id) ?? [],
      ["apply", "--check", "--cached"],
      current,
    );
  const fitsAlone = new Set<HermesPatchId>();
  for (const patch of missing) {
    if ((yield* fitsNow(patch)) !== undefined) fitsAlone.add(patch.id);
  }
  const restorable = new Set<HermesPatchId>();
  for (const patch of missing) {
    if (!wanted(patch)) continue;
    const file = yield* fitsNow(patch);
    if (file === undefined) continue;
    yield* requireGit(checkoutRoot, ["apply", "--cached", file], current);
    restorable.add(patch.id);
  }
  return { applied, lifts, fitsAlone, restorable, userEdits };
}, Effect.scoped);

export const readHermesPatches = Effect.fn("readHermesPatches")(function* (
  checkoutRoot: string,
  patches: ReadonlyArray<HermesPatchDefinition> = HERMES_PATCHES,
) {
  const stack = yield* readHermesPatchStack(checkoutRoot, patches);
  const statuses: HermesPatch[] = [];
  for (const patch of patches) {
    const state: HermesPatchState = stack.applied.has(patch.id)
      ? "applied"
      : stack.fitsAlone.has(patch.id)
        ? "notApplied"
        : "doesNotApply";
    if (patch.retired === true && state !== "applied") continue;
    const reason: HermesPatchMisfitReason | null =
      state !== "doesNotApply"
        ? null
        : stack.restorable.has(patch.id)
          ? "needsEarlierPatches"
          : yield* classifyHermesPatchMisfit(checkoutRoot, patch, stack.userEdits);
    statuses.push({
      id: patch.id,
      title: patch.title,
      neededFor: patch.neededFor,
      state,
      ...(patch.retired === true ? { retired: true } : {}),
      ...(reason === null ? {} : { reason }),
    });
  }
  return statuses;
});

/** `withHermesCheckoutRollback`, keeping its copies in the checkout's git directory. */
const withRollback = Effect.fnUntraced(function* <A, E, R>(
  checkoutRoot: string,
  change: (save: SaveHermesFiles) => Effect.Effect<A, E, R>,
) {
  const path = yield* Path.Path;
  const { stdout } = yield* requireGit(checkoutRoot, ["rev-parse", "--absolute-git-dir"]);
  return yield* withHermesCheckoutRollback(checkoutRoot, path.normalize(stdout.trim()), change);
});

/**
 * Applies one version file to the checkout, or takes it out. False when git finds that it does not
 * fit, which it settles before writing anything; a write that fails is an error, for the caller to
 * stop and roll back.
 */
const applyVersionFile = Effect.fn("applyHermesVersionFile")(function* (
  checkoutRoot: string,
  file: string,
  direction: "forward" | "reverse",
  save: SaveHermesFiles,
  /** Cleared first, so the version writes its own copy. */
  leftovers: ReadonlyArray<string> = [],
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* save([...patchFilePaths(yield* fileSystem.readFileString(file)), ...leftovers]);
  for (const leftover of leftovers) {
    yield* fileSystem
      .remove(path.join(checkoutRoot, leftover))
      .pipe(Effect.mapError((cause) => new HermesCheckoutWriteError({ cause })));
  }
  const [change, undo] = direction === "forward" ? [[], ["-R"]] : [["-R"], []];
  const result = yield* runGit(checkoutRoot, ["apply", ...change, file]);
  if (result.code === 1 && leftovers.length === 0) return false;
  // Git only warns about a file it could not delete, so success is a change that can be undone.
  const complete =
    result.code === 0 &&
    (yield* runGit(checkoutRoot, ["apply", "--check", ...undo, file])).code === 0;
  if (!complete) return yield* new HermesCheckoutWriteError({ cause: result.stderr });
  return true;
});

/** Records a change once it is on disk. When that fails, the change is undone too. */
type RecordHermesPatches = (
  ids: ReadonlyArray<HermesPatchId>,
) => Effect.Effect<void, HermesCheckoutWriteError>;
const recordNothing: RecordHermesPatches = () => Effect.void;

class HermesPatchRefusedError extends Schema.TaggedError<HermesPatchRefusedError>()(
  "HermesPatchRefusedError",
  {},
) {}

/**
 * Takes every applied patch off, top of the stack first. `lifted` is null, with nothing changed,
 * unless together they lead exactly back to HEAD and git takes off every one; each then has to be
 * proven on its own. `record` gets every applied patch.
 */
export const liftHermesPatchStack = Effect.fn("liftHermesPatchStack")(function* (
  checkoutRoot: string,
  patches: ReadonlyArray<HermesPatchDefinition>,
  record: RecordHermesPatches = recordNothing,
) {
  const { applied, lifts, userEdits } = yield* readHermesPatchStack(
    checkoutRoot,
    patches,
    () => false,
  );
  if (userEdits.size > 0) return { applied, lifted: null };
  const files = yield* writeHermesPatchFiles(patches);
  const lifted = yield* withRollback(checkoutRoot, (save) =>
    Effect.forEach(lifts, ({ patch, version }) =>
      applyVersionFile(checkoutRoot, files.get(patch.id)![version]!, "reverse", save).pipe(
        Effect.flatMap((ok) => (ok ? Effect.succeed(patch) : new HermesPatchRefusedError())),
      ),
    ).pipe(Effect.tap(() => record([...applied]))),
  ).pipe(Effect.catchTags({ HermesPatchRefusedError: () => Effect.succeed(null) }));
  return { applied, lifted };
}, Effect.scoped);

/** The checkout the instance's Hermes command runs from, or null when it is not a git checkout. */
const resolveInstanceCheckout = Effect.fn("resolveHermesInstanceCheckout")(function* (input: {
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const commandPath = yield* resolveCommandPath(input.binaryPath || "hermes", {
    env: input.environment,
  });
  if (commandPath === null) return null;
  return yield* resolveHermesGitCheckout(yield* fileSystem.realPath(commandPath));
});

/**
 * Whether a `hermes acp` started at `launchedAt` predates an update or a patch change. It imports
 * modules as it needs them, so it would run old and new code together. Git logs every move of HEAD,
 * whoever made it, and a patch rewrites the files it touches. False when that cannot be told.
 */
export const hermesChangedSince = Effect.fn("hermesChangedSince")(
  function* (input: {
    readonly binaryPath: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly launchedAt: number;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const checkoutRoot = yield* resolveInstanceCheckout(input);
    if (checkoutRoot === null) return false;
    const changedAt = yield* Effect.forEach(
      [path.join(".git", "logs", "HEAD"), ...PATCHED_SOURCE_FILES],
      (file) =>
        fileSystem.stat(path.join(checkoutRoot, file)).pipe(
          Effect.map((info) => Option.getOrUndefined(info.mtime)?.getTime() ?? 0),
          Effect.orElseSucceed(() => 0),
        ),
      { concurrency: "unbounded" },
    );
    return changedAt.some((mtime) => mtime >= input.launchedAt);
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not tell whether Hermes changed since it launched.", { cause }).pipe(
      Effect.as(false),
    ),
  ),
);

/**
 * Whether a `hermes acp` started at `launchedAt` gives a session it reopens its own `--yolo`
 * setting. Unknown means a bypass might be applied and cannot be assumed revoked.
 */
export const hermesReopenFollowsLaunch = Effect.fn("hermesReopenFollowsLaunch")(
  function* (input: {
    readonly binaryPath: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly launchedAt: number;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const patches = HERMES_PATCHES.filter((patch) => patch.id === HERMES_LAUNCH_YOLO_PATCH_ID);
    const checkoutRoot = yield* resolveInstanceCheckout(input);
    if (checkoutRoot === null) return undefined;
    const [status] = yield* readHermesPatches(checkoutRoot, patches);
    if (status?.state !== "applied" && status?.state !== "notApplied") return undefined;
    // An older process may still run the code from before the patch was applied or removed.
    const changedAt = yield* Effect.forEach(hermesPatchedSourceFiles(patches), (file) =>
      fileSystem.stat(path.join(checkoutRoot, file)).pipe(Effect.map((info) => info.mtime)),
    );
    if (
      changedAt.some((mtime) => Option.isNone(mtime) || mtime.value.getTime() >= input.launchedAt)
    )
      return undefined;
    return status.state === "applied";
  },
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not tell whether Hermes revokes approvals bypass on reopen.", {
      cause,
    }).pipe(Effect.as(undefined)),
  ),
);

/**
 * Applies (`forward`) or removes (`reverse`) patches one after another, and returns the ones that
 * changed: one that does not fit is passed over. A write that fails is an error instead, and leaves
 * the checkout as it was before the first. `patches` are those that may be applied alongside, so
 * shared-file changes are told apart.
 */
export const changeHermesPatches = Effect.fn("changeHermesPatches")(function* (
  checkoutRoot: string,
  targets: ReadonlyArray<HermesPatchDefinition>,
  direction: "forward" | "reverse",
  patches: ReadonlyArray<HermesPatchDefinition> = HERMES_PATCHES,
  record: RecordHermesPatches = recordNothing,
) {
  const files = yield* writeHermesPatchFiles([
    ...targets,
    ...patches.filter((other) => targets.every((target) => target.id !== other.id)),
  ]);
  const expected: HermesPatchState = direction === "forward" ? "notApplied" : "applied";
  return yield* withRollback(checkoutRoot, (save) =>
    Effect.gen(function* () {
      const changed: HermesPatchDefinition[] = [];
      for (const patch of targets) {
        const { state, file, leftovers } = yield* resolvePatchState(checkoutRoot, patch, files);
        if (state !== expected || file === null) continue;
        if (yield* applyVersionFile(checkoutRoot, file, direction, save, leftovers)) {
          changed.push(patch);
        }
      }
      yield* record(changed.map(({ id }) => id));
      return changed;
    }),
  );
}, Effect.scoped);

/** `changeHermesPatches` for one patch: whether it changed. */
export const changeHermesPatch = (
  checkoutRoot: string,
  patch: HermesPatchDefinition,
  direction: "forward" | "reverse",
  patches?: ReadonlyArray<HermesPatchDefinition>,
  record?: RecordHermesPatches,
) =>
  changeHermesPatches(checkoutRoot, [patch], direction, patches, record).pipe(
    Effect.map((changed) => ({ ok: changed.length > 0 })),
  );
