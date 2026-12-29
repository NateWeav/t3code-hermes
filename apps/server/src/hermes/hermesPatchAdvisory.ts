/**
 * Which patches a Hermes checkout should have but lacks. `hermes update` run outside T3 Code can
 * drop them all without a trace, so a file in the checkout's git directory, shared by every T3
 * server that uses it, keeps the ones seen `applied` and the ones the user `removed`.
 */
import type { HermesPatchId, HermesPatchMisfitReason } from "@t3tools/contracts/hermesPatches";
import type { ServerProviderPatchAdvisory } from "@t3tools/contracts/server";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { runUnlessUpdating } from "../provider/providerMaintenanceCommandCoordinator.ts";
import { resolveHermesHome } from "./hermesCronState.ts";
import {
  classifyHermesPatchMisfit,
  HERMES_CHECKOUT_LOCK_KEY,
  HERMES_PATCHES,
  hermesPatchTouchedPaths,
  isHermesUpdating,
  locateHermesCheckout,
  readHermesDirtyPaths,
  readHermesHeadCommit,
  readHermesPatchStack,
  resolveHermesGitFile,
  type HermesPatchDefinition,
} from "./hermesPatches.ts";

const HermesPatchChoice = Schema.Literals(["applied", "removed"]);
type HermesPatchChoice = typeof HermesPatchChoice.Type;

const HermesPatchChoices = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    patches: Schema.Record(Schema.String, HermesPatchChoice),
  }),
);
const decodeChoices = Schema.decodeUnknownOption(HermesPatchChoices);
const encodeChoices = Schema.encodeSync(HermesPatchChoices);

const readChoices = Effect.fnUntraced(function* (checkoutRoot: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const filePath = yield* resolveHermesGitFile(checkoutRoot, "t3-code-patches.json");
  const raw = yield* fileSystem.readFileString(filePath).pipe(
    // Any other failure read as an empty record would be saved over the user's choices.
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(""),
    ),
  );
  const choices: Readonly<Record<string, HermesPatchChoice>> =
    Option.getOrNull(decodeChoices(raw))?.patches ?? {};
  return { filePath, choices };
});

/** Callers hold the Hermes checkout lock, which also serializes this file's writers. */
export const recordHermesPatchChoices = Effect.fn("recordHermesPatchChoices")(function* (
  checkoutRoot: string,
  ids: Iterable<HermesPatchId>,
  choice: HermesPatchChoice,
) {
  const { filePath, choices } = yield* readChoices(checkoutRoot);
  const changed = [...ids].filter((id) => choices[id] !== choice);
  if (changed.length === 0) return;
  const patches = { ...choices, ...Object.fromEntries(changed.map((id) => [id, choice])) };
  yield* writeFileStringAtomically({
    filePath,
    contents: `${encodeChoices({ version: 1, patches })}\n`,
  });
});

interface MissingHermesPatches {
  readonly remedy: ServerProviderPatchAdvisory["remedy"];
  readonly patches: ReadonlyArray<HermesPatchDefinition>;
}

/**
 * The wanted patches this checkout lacks, and what would bring them back, or null when none is
 * missing. A patch the user never had is reported only when something can be done about it now.
 * Callers hold the Hermes checkout lock.
 */
export const readMissingHermesPatches = Effect.fn("readMissingHermesPatches")(function* (
  checkoutRoot: string,
  patches: ReadonlyArray<HermesPatchDefinition> = HERMES_PATCHES,
) {
  const { choices } = yield* readChoices(checkoutRoot);
  const wanted = (patch: HermesPatchDefinition) =>
    patch.retired !== true &&
    (choices[patch.id] === "applied" ||
      (choices[patch.id] === undefined && patch.optional !== true));
  const stack = yield* readHermesPatchStack(checkoutRoot, patches, wanted);
  // Applied outside T3 Code, or before it kept a record: remembered now, while it can be seen.
  yield* recordHermesPatchChoices(checkoutRoot, stack.applied, "applied").pipe(
    Effect.catch((cause) => Effect.logWarning("Could not record applied Hermes patches", cause)),
  );
  const missing = patches.filter((patch) => wanted(patch) && !stack.applied.has(patch.id));
  const fits = missing.filter((patch) => stack.restorable.has(patch.id));
  if (fits.length > 0) return { remedy: "apply", patches: fits } satisfies MissingHermesPatches;

  if (missing.length === 0) return null;

  // Fits only on a patch the user removed, so nothing here would bring it back.
  const { restorable: needsRemoved } = yield* readHermesPatchStack(checkoutRoot, patches);
  const reasons = new Map<HermesPatchMisfitReason, HermesPatchDefinition[]>();
  for (const patch of missing) {
    if (needsRemoved.has(patch.id)) continue;
    const reason = yield* classifyHermesPatchMisfit(checkoutRoot, patch, stack.userEdits);
    if (reason !== "hermesTooOld" && choices[patch.id] !== "applied") continue;
    reasons.set(reason, [...(reasons.get(reason) ?? []), patch]);
  }
  for (const [reason, remedy] of [
    ["hermesTooOld", "updateHermes"],
    ["localChanges", "localChanges"],
    ["awaitingPatchUpdate", "t3Update"],
  ] as const) {
    const found = reasons.get(reason);
    if (found !== undefined) return { remedy, patches: found } satisfies MissingHermesPatches;
  }
  return null;
});

/**
 * The advisory for one Hermes binary, for a provider check that runs every few minutes: the
 * hundred or so git reads behind it run only when HEAD, a patched file, or the record changed.
 */
export const makeHermesPatchAdvisoryReader = Effect.fnUntraced(function* (input: {
  readonly binaryPath: string;
  readonly env: NodeJS.ProcessEnv;
  readonly patches?: ReadonlyArray<HermesPatchDefinition>;
}) {
  const patches = input.patches ?? HERMES_PATCHES;
  const lastRef = yield* Ref.make<{
    readonly key: string;
    readonly advisory: ServerProviderPatchAdvisory | null;
  }>({ key: "", advisory: null });
  const touched = [...new Set(patches.flatMap((patch) => [...hermesPatchTouchedPaths(patch)]))];

  const read = Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const checkout = yield* locateHermesCheckout(input.binaryPath, input.env);
    if (checkout.availability !== "ready") {
      return yield* Ref.set(lastRef, { key: "", advisory: null });
    }
    const { checkoutRoot } = checkout;
    const dirty = [...(yield* readHermesDirtyPaths(checkoutRoot, touched))].sort();
    const { filePath } = yield* readChoices(checkoutRoot);
    const stamps = yield* Effect.forEach(
      [filePath, ...dirty.map((file) => path.join(checkoutRoot, file))],
      (file) =>
        fileSystem.stat(file).pipe(
          Effect.map((info) => {
            const modified = Option.getOrNull(info.mtime)?.getTime() ?? 0;
            return `${file}:${modified}:${info.size}`;
          }),
          Effect.orElseSucceed(() => file),
        ),
    );
    const head = yield* readHermesHeadCommit(checkoutRoot);
    const key = [checkoutRoot, head, ...stamps].join("\n");
    const last = yield* Ref.get(lastRef);
    if (last.key === key) return;
    const missing = yield* readMissingHermesPatches(checkoutRoot, patches);
    const advisory =
      missing === null
        ? null
        : { remedy: missing.remedy, missing: missing.patches.map((patch) => patch.title) };
    yield* Ref.set(lastRef, { key, advisory });
  });

  // While patches are off during an update the last answer stands; a T3 Code update refreshes this
  // provider when it is done.
  return Effect.gen(function* () {
    if (!(yield* isHermesUpdating(resolveHermesHome(input.env)))) {
      yield* runUnlessUpdating(HERMES_CHECKOUT_LOCK_KEY, read).pipe(
        Effect.repeat({ until: (ran) => ran, schedule: Schedule.spaced("1 second"), times: 5 }),
      );
    }
    return (yield* Ref.get(lastRef)).advisory;
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Could not read which Hermes patches are missing", cause).pipe(
        Effect.as(null),
      ),
    ),
    Effect.withSpan("HermesPatchAdvisory.read"),
  );
});
