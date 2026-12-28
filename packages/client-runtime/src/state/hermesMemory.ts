import {
  normalizeHermesMemoryEntry,
  type HermesMemoryFile,
  type HermesMemoryMutateInput,
  type HermesMemorySnapshot,
  type HermesMemoryTarget,
} from "@t3tools/contracts/hermesMemory";

export const HERMES_MEMORY_LABELS: Record<
  HermesMemoryTarget,
  { title: string; description: string }
> = {
  memory: {
    title: "Memory",
    description:
      "Notes Hermes keeps across conversations: useful facts, lessons, and things to remember.",
  },
  user: {
    title: "User profile",
    description:
      "What Hermes remembers about you: your preferences, habits, and how you like to work.",
  },
};

/** Python's len(str), not JavaScript's UTF-16 length. Delimiters count toward the cap. */
export function hermesMemoryChars(entries: readonly string[]): number {
  return Array.from(entries.join("\n§\n")).length;
}

export function hermesMemoryDraftUsage(
  file: HermesMemoryFile,
  oldText: string | null,
  content: string,
): number {
  const entries = [...file.entries];
  if (oldText === null) {
    if (!entries.includes(normalizeHermesMemoryEntry(content)))
      entries.push(normalizeHermesMemoryEntry(content));
  } else {
    const index = entries.indexOf(oldText);
    const next = normalizeHermesMemoryEntry(content);
    // Replacing with another existing entry collapses to it, matching the server.
    const duplicate = entries.some((entry, i) => i !== index && entry === next);
    if (index !== -1) entries.splice(index, 1, ...(duplicate ? [] : [next]));
  }
  return hermesMemoryChars(entries);
}

export function describeHermesMemoryUsage(file: HermesMemoryFile): string {
  return `${file.charsUsed.toLocaleString()} of ${file.charLimit.toLocaleString()} characters`;
}

/** Why the files cannot be edited right now, or null. `error` is a failed read's own text. */
export function describeHermesMemoryUnavailable(
  snapshot: HermesMemorySnapshot | null,
  error: string | null,
): string | null {
  if (error !== null) return error;
  switch (snapshot?.availability) {
    case "providerDisabled":
      return snapshot.detail ?? "Enable the Hermes provider in this environment to use its memory.";
    case "unreadable":
      return snapshot.detail ?? "Hermes memory could not be read in this environment.";
    default:
      return snapshot?.detail ?? null;
  }
}

/**
 * An open editor. `file` is the snapshot it opened on: a live update must not silently authorize a
 * stale edit, so the change is sent with that revision.
 */
export type HermesMemoryChange =
  | {
      readonly action: "edit";
      readonly file: HermesMemoryFile;
      /** Null adds an entry. */
      readonly oldText: string | null;
      readonly content: string;
    }
  | { readonly action: "remove"; readonly file: HermesMemoryFile; readonly oldText: string };

export function hermesMemoryChangeInput(change: HermesMemoryChange): HermesMemoryMutateInput {
  const base = { target: change.file.target, revision: change.file.revision };
  if (change.action === "remove") return { ...base, action: "remove", oldText: change.oldText };
  return change.oldText === null
    ? { ...base, action: "add", content: change.content }
    : { ...base, action: "replace", oldText: change.oldText, content: change.content };
}

/** What an open editor says about its draft, against the file as it is now. */
export function describeHermesMemoryChange(
  change: HermesMemoryChange,
  file: HermesMemoryFile | null,
) {
  const stale = file !== null && file.revision !== change.file.revision;
  if (change.action === "remove") {
    return { stale, usage: null, overLimit: false, canSave: !stale };
  }
  const limit = file?.charLimit ?? change.file.charLimit;
  const used = hermesMemoryDraftUsage(change.file, change.oldText, change.content);
  const entryChars = hermesMemoryChars([normalizeHermesMemoryEntry(change.content)]);
  const overLimit = used > limit;
  return {
    stale,
    usage: `${entryChars.toLocaleString()} characters in entry · ${used.toLocaleString()} of ${limit.toLocaleString()} after saving`,
    overLimit,
    // The server refuses a change made against an older file.
    canSave: !stale && entryChars > 0 && !overLimit,
  };
}

export { normalizeHermesMemoryEntry };
