import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ThreadTokenUsageQuery from "./ThreadTokenUsageQuery.ts";

const layerTest = ThreadTokenUsageQuery.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const PARENT = ThreadId.make("thread:parent");

let nextTurn = 0;
const insertTurn = Effect.fn(function* (input: {
  readonly threadId: string;
  readonly providerThreadId: string;
  readonly status?: string;
  readonly turnTokenUsage?: Record<string, unknown>;
  readonly promptDropped?: true;
}) {
  const sql = yield* SqlClient.SqlClient;
  nextTurn += 1;
  const payload = JSON.stringify({
    ...(input.turnTokenUsage === undefined ? {} : { turnTokenUsage: input.turnTokenUsage }),
    ...(input.promptDropped === undefined ? {} : { promptDropped: true }),
  });
  yield* sql`
    INSERT INTO orchestration_v2_projection_provider_turns (
      provider_turn_id, thread_id, provider_thread_id, node_id, ordinal, status, payload_json
    ) VALUES (
      ${`turn:${nextTurn}`}, ${input.threadId}, ${input.providerThreadId}, 'node', ${nextTurn},
      ${input.status ?? "completed"}, ${payload}
    )
  `;
});

const insertSubagent = Effect.fn(function* (input: {
  readonly id: string;
  readonly providerThreadId?: string;
  readonly childThreadId?: string;
  readonly usage?: Record<string, number>;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_subagents (
      subagent_id, thread_id, parent_node_id, provider, provider_thread_id, child_thread_id,
      origin, status, updated_at, payload_json
    ) VALUES (
      ${input.id}, ${PARENT}, 'node', 'codex', ${input.providerThreadId ?? null},
      ${input.childThreadId ?? null}, 'provider_native', 'completed', '2026-11-30T00:00:00.000Z',
      ${JSON.stringify(input.usage === undefined ? {} : { usage: input.usage })}
    )
  `;
});

const usage = (fields: Record<string, unknown>) => ({
  usageStatus: "complete",
  usageScope: "main_agent",
  hasSubagents: false,
  ...fields,
});

it.effect("sums the thread's own turns and leaves subagents out until one starts", () =>
  Effect.gen(function* () {
    const query = yield* ThreadTokenUsageQuery.ThreadTokenUsageQuery;
    yield* insertTurn({
      threadId: PARENT,
      providerThreadId: "pt:root",
      turnTokenUsage: usage({
        inputTokens: 1_000,
        cachedInputTokens: 800,
        outputTokens: 200,
        reasoningTokens: 50,
      }),
    });
    // Compaction reported beside a turn without subagents belongs to the thread.
    yield* insertTurn({
      threadId: PARENT,
      providerThreadId: "pt:root",
      turnTokenUsage: usage({
        inputTokens: 500,
        outputTokens: 100,
        otherUsage: { inputTokens: 40, outputTokens: 10 },
      }),
    });
    yield* insertTurn({
      threadId: PARENT,
      providerThreadId: "pt:root",
      // A local command like /compact still reports its compaction through the ledger.
      turnTokenUsage: usage({
        inputTokens: 9_999,
        outputTokens: 9_999,
        localCommand: true,
        otherUsage: { inputTokens: 30, outputTokens: 0 },
      }),
    });
    yield* insertTurn({
      threadId: PARENT,
      providerThreadId: "pt:root",
      promptDropped: true,
      turnTokenUsage: usage({ inputTokens: 9_999, outputTokens: 9_999 }),
    });
    yield* insertTurn({ threadId: PARENT, providerThreadId: "pt:root", status: "failed" });
    yield* insertTurn({ threadId: PARENT, providerThreadId: "pt:root", status: "running" });
    yield* insertTurn({
      threadId: "thread:other",
      providerThreadId: "pt:other",
      turnTokenUsage: usage({ inputTokens: 9_999, outputTokens: 9_999 }),
    });

    assert.deepStrictEqual(yield* query.getThreadTokenUsage({ threadId: PARENT }), {
      thread: {
        inputTokens: 1_500,
        cachedInputTokens: 800,
        outputTokens: 300,
        reasoningTokens: 50,
        otherTokens: 80,
        unreportedTurns: 1,
      },
      subagents: null,
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("adds up each kind of subagent apart from the thread's own usage", () =>
  Effect.gen(function* () {
    const query = yield* ThreadTokenUsageQuery.ThreadTokenUsageQuery;
    // Claude reports native subagents only in the root turn's ledger.
    yield* insertTurn({
      threadId: PARENT,
      providerThreadId: "pt:root",
      turnTokenUsage: usage({
        inputTokens: 100,
        outputTokens: 10,
        hasSubagents: true,
        otherUsage: { inputTokens: 3_000, outputTokens: 300 },
      }),
    });
    // A delegated child thread counts its own turns, not the usage reported on its record.
    yield* insertSubagent({
      id: "sub:child",
      childThreadId: "thread:child",
      usage: { inputTokens: 9_999, outputTokens: 9_999 },
    });
    // A follow-up to the same child adds a second record for it.
    yield* insertSubagent({ id: "sub:child-follow-up", childThreadId: "thread:child" });
    yield* insertTurn({
      threadId: "thread:child",
      providerThreadId: "pt:child",
      turnTokenUsage: usage({ inputTokens: 400, outputTokens: 40 }),
    });
    // A native subagent whose turns sit in the parent thread under its own provider thread.
    yield* insertSubagent({ id: "sub:native", providerThreadId: "pt:native" });
    yield* insertTurn({
      threadId: PARENT,
      providerThreadId: "pt:native",
      turnTokenUsage: usage({ inputTokens: 20, outputTokens: 2 }),
    });
    yield* insertSubagent({ id: "sub:reported", usage: { inputTokens: 7, outputTokens: 3 } });
    yield* insertSubagent({ id: "sub:total-only", usage: { totalTokens: 5 } });
    yield* insertSubagent({ id: "sub:silent" });
    // A child whose only work was a local command still reports its ledger usage.
    yield* insertSubagent({ id: "sub:ledger-only", childThreadId: "thread:ledger-only" });
    yield* insertTurn({
      threadId: "thread:ledger-only",
      providerThreadId: "pt:ledger-only",
      turnTokenUsage: usage({
        inputTokens: 9_999,
        outputTokens: 9_999,
        localCommand: true,
        otherUsage: { inputTokens: 30, outputTokens: 0 },
      }),
    });
    // Without child turns, every record for the child adds the usage it reported.
    yield* insertSubagent({ id: "sub:no-turns-1", childThreadId: "thread:no-turns" });
    yield* insertSubagent({
      id: "sub:no-turns-2",
      childThreadId: "thread:no-turns",
      usage: { inputTokens: 60, outputTokens: 10 },
    });

    assert.deepStrictEqual(yield* query.getThreadTokenUsage({ threadId: PARENT }), {
      thread: {
        inputTokens: 100,
        cachedInputTokens: 0,
        outputTokens: 10,
        reasoningTokens: 0,
        otherTokens: 0,
        unreportedTurns: 0,
      },
      subagents: { count: 7, totalTokens: 3_300 + 440 + 22 + 10 + 5 + 30 + 70 },
    });
  }).pipe(Effect.provide(layerTest)),
);
