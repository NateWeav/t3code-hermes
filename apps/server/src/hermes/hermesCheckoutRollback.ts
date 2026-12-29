/**
 * Puts the Hermes checkout back when changing it fails. `git apply` deletes every file a patch
 * changes before it writes the new ones, so a write that fails (a read-only folder, a full disk)
 * leaves files missing, the user's own edits in them included.
 */
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

const PATHS_NAMED = 5;
const nameSome = (paths: ReadonlyArray<string>) =>
  paths.length <= PATHS_NAMED
    ? paths.join(", ")
    : `${paths.slice(0, PATHS_NAMED).join(", ")} and ${paths.length - PATHS_NAMED} more`;

/** Writing to the checkout failed. Every file is as it was, but for `notRestored` and `notRemoved`. */
export class HermesCheckoutWriteError extends Schema.TaggedError<HermesCheckoutWriteError>()(
  "HermesCheckoutWriteError",
  {
    /** Folders that refused writes before anything was changed. */
    readOnlyFolders: Schema.optional(Schema.Array(Schema.String)),
    /** Files that could not be put back; `originals` holds their old contents. */
    notRestored: Schema.optional(Schema.Array(Schema.String)),
    originals: Schema.optional(Schema.String),
    /** New files that could not be taken out again. */
    notRemoved: Schema.optional(Schema.Array(Schema.String)),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  get halfWritten(): boolean {
    return (this.notRestored?.length ?? 0) + (this.notRemoved?.length ?? 0) > 0;
  }

  override get message(): string {
    if (this.halfWritten) {
      const { notRestored = [], notRemoved = [], originals } = this;
      return [
        "Writing to the Hermes checkout failed and could not be undone, so Hermes may not start.",
        "Make sure T3 Code can write there and the disk has free space.",
        ...(notRestored.length > 0
          ? [`Then copy everything in ${originals} into the checkout: ${nameSome(notRestored)}.`]
          : []),
        ...(notRemoved.length > 0 ? [`Then delete ${nameSome(notRemoved)}.`] : []),
      ].join(" ");
    }
    return this.readOnlyFolders === undefined
      ? "A file could not be written, so T3 Code put every file back. Check the permissions and the free disk space, then try again."
      : `T3 Code cannot write to ${nameSome(this.readOnlyFolders)}, so it changed no files. Fix the permissions, then try again.`;
  }
}

export const isHermesCheckoutWriteError = Schema.is(HermesCheckoutWriteError);

const isNotFound = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound";

/** Saves files, relative to the checkout, before they are changed. A second save of one is a no-op. */
export type SaveHermesFiles = (
  files: Iterable<string>,
) => Effect.Effect<void, HermesCheckoutWriteError>;

/**
 * Runs `change`, which saves each file before changing it, and puts all of them back when it fails
 * in any way. Copies wait in `gitDirectory`, on the checkout's own disk, so that putting one back
 * is a rename and needs no free space.
 */
export const withHermesCheckoutRollback = Effect.fn("withHermesCheckoutRollback")(function* <
  A,
  E,
  R,
>(
  checkoutRoot: string,
  gitDirectory: string,
  change: (save: SaveHermesFiles) => Effect.Effect<A, E, R>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let originals: string | null = null;
  /** Whether each file existed. */
  const saved = new Map<string, boolean>();
  const absentFolders = new Set<string>();

  const save = Effect.fnUntraced(
    function* (files: Iterable<string>) {
      const readOnlyFolders = new Set<string>();
      const existing: { readonly file: string; readonly info: FileSystem.File.Info }[] = [];
      const absent: string[] = [];
      for (const file of new Set(files)) {
        if (saved.has(file)) continue;
        const target = path.join(checkoutRoot, file);
        const info = yield* fileSystem
          .lstat(target)
          .pipe(Effect.catchIf(isNotFound, () => Effect.succeed(null)));
        // Git refuses to patch anything else that sits at a patched path.
        if (info !== null && info.type !== "File") continue;
        let folder = path.dirname(target);
        while (!(yield* fileSystem.exists(folder))) {
          absentFolders.add(folder);
          folder = path.dirname(folder);
        }
        yield* fileSystem.access(folder, { writable: true }).pipe(
          Effect.catch(() =>
            Effect.sync(() => {
              readOnlyFolders.add(folder);
            }),
          ),
        );
        if (info === null) absent.push(file);
        else existing.push({ file, info });
      }
      if (readOnlyFolders.size > 0) {
        return yield* new HermesCheckoutWriteError({ readOnlyFolders: [...readOnlyFolders] });
      }
      for (const { file, info } of existing) {
        originals ??= yield* fileSystem.makeTempDirectory({
          directory: gitDirectory,
          prefix: "t3-code-originals-",
        });
        const copy = path.join(originals, file);
        yield* fileSystem.makeDirectory(path.dirname(copy), { recursive: true });
        yield* fileSystem.copyFile(path.join(checkoutRoot, file), copy);
        // A new time on an unchanged file would read as a gateway running outdated code.
        const modified = Option.getOrNull(info.mtime);
        if (modified !== null) yield* fileSystem.utimes(copy, modified, modified);
        saved.set(file, true);
      }
      for (const file of absent) saved.set(file, false);
    },
    Effect.catchTags({
      PlatformError: (cause) => Effect.fail(new HermesCheckoutWriteError({ cause })),
    }),
  ) satisfies SaveHermesFiles;

  const isIntact = Effect.fnUntraced(function* (target: string, copy: string) {
    const [now, before] = yield* Effect.all([fileSystem.lstat(target), fileSystem.lstat(copy)]);
    if (now.type !== "File" || now.mode !== before.mode || now.size !== before.size) return false;
    const [current, original] = yield* Effect.all([
      fileSystem.readFile(target),
      fileSystem.readFile(copy),
    ]);
    return Buffer.compare(current, original) === 0;
  });

  const putBack = Effect.gen(function* () {
    const notRestored: string[] = [];
    const notRemoved: string[] = [];
    for (const [file, existed] of saved) {
      const target = path.join(checkoutRoot, file);
      if (!existed) {
        yield* fileSystem.remove(target).pipe(
          Effect.catchIf(isNotFound, () => Effect.void),
          Effect.catch(() => Effect.sync(() => notRemoved.push(file))),
        );
        continue;
      }
      const copy = path.join(originals!, file);
      if (yield* isIntact(target, copy).pipe(Effect.orElseSucceed(() => false))) continue;
      yield* fileSystem.makeDirectory(path.dirname(target), { recursive: true }).pipe(
        Effect.andThen(fileSystem.rename(copy, target)),
        // In a folder that turned read-only, a file that is still there can be written in place.
        Effect.catch(() => fileSystem.copyFile(copy, target)),
        Effect.catch(() => Effect.sync(() => notRestored.push(file))),
      );
    }
    // Deepest first, and only what git made for the new files.
    for (const folder of [...absentFolders].sort((a, b) => b.length - a.length)) {
      const entries = yield* fileSystem
        .readDirectory(folder)
        .pipe(Effect.orElseSucceed(() => null));
      if (entries?.length === 0) {
        yield* fileSystem.remove(folder, { recursive: true }).pipe(Effect.ignore);
      }
    }
    return { notRestored, notRemoved };
  });

  const discardOriginals = Effect.suspend(() =>
    originals === null
      ? Effect.void
      : fileSystem.remove(originals, { recursive: true }).pipe(Effect.ignore({ log: true })),
  );

  const exit = yield* Effect.exit(change(save));
  if (Exit.isSuccess(exit)) {
    yield* discardOriginals;
    return exit.value;
  }
  const { notRestored, notRemoved } = yield* putBack;
  if (notRestored.length === 0) yield* discardOriginals;
  if (notRestored.length + notRemoved.length === 0) return yield* Effect.failCause(exit.cause);
  yield* Effect.logError("Could not put the Hermes checkout back after a failed change").pipe(
    Effect.annotateLogs({ originals, notRestored, notRemoved }),
  );
  return yield* new HermesCheckoutWriteError({
    notRestored,
    notRemoved,
    ...(originals === null ? {} : { originals }),
    cause: Cause.squash(exit.cause),
  });
}, Effect.uninterruptible);
