import type { HermesMemoryFile } from "@t3tools/contracts/hermesMemory";
import { describe, expect, it } from "vite-plus/test";

import {
  describeHermesMemoryChange,
  hermesMemoryChangeInput,
  hermesMemoryChars,
  hermesMemoryDraftUsage,
} from "./hermesMemory.ts";

const file: HermesMemoryFile = {
  target: "memory",
  entries: ["🙂", "B"],
  charsUsed: 5,
  charLimit: 8,
  revision: "hash",
  error: null,
};

describe("Hermes memory draft usage", () => {
  it("matches Python character counts, including separators but not UTF-16 surrogates", () => {
    expect(hermesMemoryChars(file.entries)).toBe(5);
    expect(hermesMemoryDraftUsage(file, null, " C ")).toBe(9);
    expect(hermesMemoryDraftUsage(file, "B", "𐐀 longer")).toBe(12);
  });
  it("does not count an idempotent duplicate add as consuming capacity", () => {
    expect(hermesMemoryDraftUsage(file, null, "🙂")).toBe(5);
  });
  it("previews normalized pasted newlines and Python whitespace without stripping BOM content", () => {
    expect(hermesMemoryDraftUsage(file, "B", "\u0085A\r\nB\u0085")).toBe(7);
    expect(hermesMemoryDraftUsage(file, "B", "\ufeffB")).toBe(6);
  });
  it("previews a replacement onto an existing entry as the collapsed result", () => {
    expect(hermesMemoryDraftUsage(file, "B", "🙂")).toBe(1);
    expect(hermesMemoryDraftUsage(file, "🙂", "B")).toBe(1);
    expect(hermesMemoryDraftUsage(file, "B", "B")).toBe(5);
  });
  it("does not mutate live entries while previewing an edit", () => {
    expect(hermesMemoryDraftUsage(file, "B", "New")).toBe(7);
    expect(file.entries).toEqual(["🙂", "B"]);
  });
  it("saves against the file as it was opened, so the server refuses a stale edit", () => {
    const change = { action: "edit", file, oldText: "B", content: "C" } as const;
    const live = { ...file, entries: ["🙂", "changed by Hermes"], revision: "newer" };
    expect(describeHermesMemoryChange(change, live).stale).toBe(true);
    expect(hermesMemoryChangeInput(change)).toMatchObject({ revision: "hash", oldText: "B" });
  });
});
