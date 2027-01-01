// oxlint-disable effecttsgo/node-builtin-import -- Test fixtures write files and databases with Node APIs directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { describe, expect, it } from "@effect/vitest";
import { UsageSummary } from "@t3tools/contracts/usage";
import * as Schema from "effect/Schema";

import { readHermesUsageRecords, usageSummaryForClient } from "./usageHermes.ts";

const decodeUsageSummary = Schema.decodeUnknownSync(UsageSummary);

function withDatabase(run: (path: string, database: NodeSqlite.DatabaseSync) => void): void {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-hermes-usage-"));
  const dbPath = NodePath.join(dir, "state.db");
  const database = new NodeSqlite.DatabaseSync(dbPath);
  try {
    database.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        model TEXT,
        started_at REAL NOT NULL,
        ended_at REAL,
        input_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        cache_read_tokens INTEGER DEFAULT 0,
        cache_write_tokens INTEGER DEFAULT 0,
        reasoning_tokens INTEGER DEFAULT 0,
        estimated_cost_usd REAL,
        actual_cost_usd REAL
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL,
        timestamp REAL NOT NULL
      );
    `);
    run(dbPath, database);
  } finally {
    database.close();
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
}

describe("readHermesUsageRecords", () => {
  it("maps canonical Hermes session counters without double-counting cached input", () => {
    withDatabase((dbPath, database) => {
      database
        .prepare(`
          INSERT INTO sessions (
            id, model, started_at, input_tokens, output_tokens,
            cache_read_tokens, cache_write_tokens, reasoning_tokens,
            estimated_cost_usd, actual_cost_usd
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run("session-a", "custom/gpt-5.6-sol", 1_786_000_000, 120, 40, 900, 20, 15, 0.25, 0.2);
      database
        .prepare("INSERT INTO messages (session_id, timestamp) VALUES (?, ?)")
        .run("session-a", 1_786_000_500);

      const records = readHermesUsageRecords(dbPath, 0);

      expect(records).toEqual([
        {
          provider: "hermes",
          timestampMs: 1_786_000_500_000,
          model: "custom/gpt-5.6-sol",
          sessionId: "session-a",
          totals: {
            uncachedInputTokens: 120,
            cachedInputTokens: 900,
            cacheCreationTokens: 20,
            outputTokens: 40,
            reasoningTokens: 15,
          },
          speed: "standard",
          reportedCostUsd: 0.2,
          requestSizeUnknown: true,
          dedupeKey: null,
        },
      ]);
    });
  });

  it("reports the session's API call count so context tiers price each call", () => {
    withDatabase((dbPath, database) => {
      database.exec("ALTER TABLE sessions ADD COLUMN api_call_count INTEGER DEFAULT 0");
      const insert = database.prepare(`
        INSERT INTO sessions (id, model, started_at, input_tokens, output_tokens, api_call_count)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      insert.run("many", "model-a", 100, 600_000, 10, 12);
      insert.run("one", "model-a", 200, 50, 10, 1);
      insert.run("uncounted", "model-a", 300, 600_000, 10, 0);

      const records = readHermesUsageRecords(dbPath, 0);

      expect(
        records?.map((record) => [record.sessionId, record.modelCalls, record.requestSizeUnknown]),
      ).toEqual([
        ["many", 12, undefined],
        ["one", undefined, undefined],
        ["uncounted", undefined, true],
      ]);
    });
  });

  it("uses estimated cost when actual cost is absent and filters by last activity", () => {
    withDatabase((dbPath, database) => {
      database
        .prepare(`
          INSERT INTO sessions (
            id, model, started_at, ended_at, input_tokens, output_tokens, estimated_cost_usd
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        .run("old", "model-old", 100, 200, 10, 5, 0.1);
      database
        .prepare(`
          INSERT INTO sessions (
            id, model, started_at, ended_at, input_tokens, output_tokens, estimated_cost_usd
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        .run("new", "model-new", 300, 400, 20, 6, 0.3);

      const records = readHermesUsageRecords(dbPath, 300_000);

      expect(records).not.toBeNull();
      if (records === null) return;
      expect(records).toHaveLength(1);
      expect(records[0]?.sessionId).toBe("new");
      expect(records[0]?.timestampMs).toBe(400_000);
      expect(records[0]?.reportedCostUsd).toBe(0.3);
    });
  });

  it("treats Hermes' zero unknown-cost sentinel as unreported", () => {
    withDatabase((dbPath, database) => {
      database
        .prepare(`
          INSERT INTO sessions (
            id, model, started_at, input_tokens, output_tokens,
            estimated_cost_usd, actual_cost_usd
          ) VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        .run("unknown-cost", "gpt-5.6-sol", 500, 100, 20, 0, null);

      const records = readHermesUsageRecords(dbPath, 0);

      expect(records).not.toBeNull();
      expect(records?.[0]?.reportedCostUsd).toBeNull();
    });
  });

  it("skips empty and model-less session rows", () => {
    withDatabase((dbPath, database) => {
      const insert = database.prepare(`
        INSERT INTO sessions (id, model, started_at, input_tokens, output_tokens)
        VALUES (?, ?, ?, ?, ?)
      `);
      insert.run("empty", "gpt-5.6-sol", 100, 0, 0);
      insert.run("model-less", null, 200, 10, 5);

      expect(readHermesUsageRecords(dbPath, 0)).toEqual([]);
    });
  });
});

describe("usageSummaryForClient", () => {
  const totals = {
    uncachedInputTokens: 10,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 5,
    reasoningTokens: 0,
  };
  const bucket = (provider: "claude" | "hermes") => ({
    day: "2026-11-07",
    provider,
    model: "model",
    totals,
    costUsd: 0,
    cacheSavingsUsd: 0,
    costSource: "unpriced",
    records: 1,
    unpricedRecords: 1,
    sessions: 1,
  });
  const source = (provider: "claude" | "hermes") => ({
    fingerprint: { hostId: "host", provider, resolvedHomePath: "/home", volumeId: "1:1" },
    status: "ok",
    scannedFiles: 1,
    skippedFiles: 0,
    malformedRecords: 0,
    distinctSessions: 1,
    message: null,
  });
  const summary = decodeUsageSummary({
    contractVersion: 6,
    readAt: "2026-11-07T00:00:00.000Z",
    timeZone: "UTC",
    sinceDay: "2026-11-01",
    untilDay: "2026-11-07",
    buckets: [bucket("claude"), bucket("hermes")],
    sources: [source("claude"), source("hermes")],
    pricing: { status: "fresh", source: "test", fetchedAt: null, knownModels: 0 },
    scanDurationMs: 1,
  });

  it("leaves Hermes out for clients that do not know the hermes usage kind", () => {
    const filtered = usageSummaryForClient(summary, { hermesUsage: false });

    expect(filtered.buckets.map((entry) => entry.provider)).toEqual(["claude"]);
    expect(filtered.sources.map((entry) => entry.fingerprint.provider)).toEqual(["claude"]);
  });

  it("keeps Hermes for clients that announce it", () => {
    expect(usageSummaryForClient(summary, { hermesUsage: true })).toBe(summary);
  });
});
