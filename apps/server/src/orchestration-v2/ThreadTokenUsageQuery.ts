import {
  OrchestrationV2GetThreadTokenUsageError,
  type OrchestrationV2GetThreadTokenUsageInput,
  type OrchestrationV2ThreadOwnTokenUsage,
  type OrchestrationV2ThreadTokenUsage,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

/** Token counts summed over one provider thread's turns within one app thread. */
interface ProviderThreadTokenRow {
  readonly thread_id: string;
  readonly provider_thread_id: string;
  readonly input_tokens: number;
  readonly cached_input_tokens: number;
  readonly output_tokens: number;
  readonly reasoning_tokens: number;
  readonly own_other_tokens: number;
  readonly subagent_other_tokens: number;
  readonly reported_turns: number;
  readonly unreported_turns: number;
}

interface SubagentTokenRow {
  readonly provider_thread_id: string | null;
  readonly child_thread_id: string | null;
  readonly usage_input_tokens: number | null;
  readonly usage_output_tokens: number | null;
  readonly usage_total_tokens: number | null;
}

const EMPTY_OWN: OrchestrationV2ThreadOwnTokenUsage = {
  inputTokens: 0,
  cachedInputTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  otherTokens: 0,
  unreportedTurns: 0,
};

function addRow(
  total: OrchestrationV2ThreadOwnTokenUsage,
  row: ProviderThreadTokenRow,
): OrchestrationV2ThreadOwnTokenUsage {
  return {
    inputTokens: total.inputTokens + row.input_tokens,
    cachedInputTokens: total.cachedInputTokens + row.cached_input_tokens,
    outputTokens: total.outputTokens + row.output_tokens,
    reasoningTokens: total.reasoningTokens + row.reasoning_tokens,
    otherTokens: total.otherTokens + row.own_other_tokens,
    unreportedTurns: total.unreportedTurns + row.unreported_turns,
  };
}

const ownTotal = (usage: OrchestrationV2ThreadOwnTokenUsage) =>
  usage.inputTokens + usage.outputTokens + usage.otherTokens;

/**
 * Splits a thread's provider turns into its own usage and its subagents'. A subagent counts its
 * child thread's turns, else its own provider thread's turns in this thread, else what the provider
 * reported for it. Claude reports native subagents only in the root turn's ledger (`otherUsage`).
 */
function summarizeThreadTokenUsage(input: {
  readonly threadId: string;
  readonly turns: ReadonlyArray<ProviderThreadTokenRow>;
  readonly subagents: ReadonlyArray<SubagentTokenRow>;
}): OrchestrationV2ThreadTokenUsage {
  const subagentProviderThreads = new Set(
    input.subagents.flatMap((subagent) => subagent.provider_thread_id ?? []),
  );
  let thread = EMPTY_OWN;
  let ledgerSubagentTokens = 0;
  for (const row of input.turns) {
    if (row.thread_id !== input.threadId || subagentProviderThreads.has(row.provider_thread_id)) {
      continue;
    }
    thread = addRow(thread, row);
    ledgerSubagentTokens += row.subagent_other_tokens;
  }
  if (input.subagents.length === 0) return { thread, subagents: null };

  const turnsTotal = (matches: (row: ProviderThreadTokenRow) => boolean) => {
    const rows = input.turns.filter(matches);
    const total =
      ownTotal(rows.reduce(addRow, EMPTY_OWN)) +
      rows.reduce((sum, row) => sum + row.subagent_other_tokens, 0);
    return total > 0 || rows.some((row) => row.reported_turns > 0) ? total : null;
  };
  const reportedUsage = (subagent: SubagentTokenRow) =>
    subagent.usage_input_tokens !== null || subagent.usage_output_tokens !== null
      ? (subagent.usage_input_tokens ?? 0) + (subagent.usage_output_tokens ?? 0)
      : (subagent.usage_total_tokens ?? 0);
  // A follow-up to a child thread adds another subagent record for the same child.
  const groups = new Map<string, SubagentTokenRow[]>();
  input.subagents.forEach((subagent, index) => {
    const key = subagent.child_thread_id ?? subagent.provider_thread_id ?? `record:${index}`;
    groups.set(key, [...(groups.get(key) ?? []), subagent]);
  });
  let totalTokens = ledgerSubagentTokens;
  for (const records of groups.values()) {
    const childThreadId = records[0]?.child_thread_id ?? null;
    const providerThreadId =
      records.find((record) => record.provider_thread_id !== null)?.provider_thread_id ?? null;
    totalTokens +=
      (childThreadId === null ? null : turnsTotal((row) => row.thread_id === childThreadId)) ??
      (providerThreadId === null
        ? null
        : turnsTotal(
            (row) =>
              row.thread_id === input.threadId && row.provider_thread_id === providerThreadId,
          )) ??
      records.reduce((sum, record) => sum + reportedUsage(record), 0);
  }
  return { thread, subagents: { count: groups.size, totalTokens } };
}

export class ThreadTokenUsageQuery extends Context.Service<
  ThreadTokenUsageQuery,
  {
    readonly getThreadTokenUsage: (
      input: OrchestrationV2GetThreadTokenUsageInput,
    ) => Effect.Effect<OrchestrationV2ThreadTokenUsage, OrchestrationV2GetThreadTokenUsageError>;
  }
>()("t3-hermes/orchestration-v2/ThreadTokenUsageQuery") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const getThreadTokenUsage = Effect.fn("ThreadTokenUsageQuery.getThreadTokenUsage")(
    function* (input: OrchestrationV2GetThreadTokenUsageInput) {
      const subagents = yield* sql<SubagentTokenRow>`
        SELECT
          provider_thread_id,
          child_thread_id,
          json_extract(payload_json, '$.usage.inputTokens') AS usage_input_tokens,
          json_extract(payload_json, '$.usage.outputTokens') AS usage_output_tokens,
          json_extract(payload_json, '$.usage.totalTokens') AS usage_total_tokens
        FROM orchestration_v2_projection_subagents
        WHERE thread_id = ${input.threadId}
      `;
      const threadIds = [
        input.threadId,
        ...subagents.flatMap((subagent) => subagent.child_thread_id ?? []),
      ];
      // A local command's counters describe its output, not model work; its ledger still counts.
      const turns = yield* sql<ProviderThreadTokenRow>`
        WITH turn AS (
          SELECT
            thread_id,
            provider_thread_id,
            status,
            json_extract(payload_json, '$.turnTokenUsage') AS usage,
            COALESCE(json_extract(payload_json, '$.turnTokenUsage.localCommand'), 0) AS is_local
          FROM orchestration_v2_projection_provider_turns
          WHERE thread_id IN ${sql.in(threadIds)}
            AND json_extract(payload_json, '$.promptDropped') IS NULL
        ),
        counted AS (
          SELECT
            thread_id,
            provider_thread_id,
            status,
            is_local,
            CASE WHEN is_local THEN NULL ELSE json_extract(usage, '$.inputTokens') END AS input_tokens,
            CASE WHEN is_local THEN NULL ELSE json_extract(usage, '$.cachedInputTokens') END
              AS cached_input_tokens,
            CASE WHEN is_local THEN NULL ELSE json_extract(usage, '$.outputTokens') END AS output_tokens,
            CASE WHEN is_local THEN NULL ELSE json_extract(usage, '$.reasoningTokens') END
              AS reasoning_tokens,
            COALESCE(json_extract(usage, '$.otherUsage.inputTokens'), 0)
              + COALESCE(json_extract(usage, '$.otherUsage.outputTokens'), 0) AS other_tokens,
            COALESCE(json_extract(usage, '$.hasSubagents'), 0) AS has_subagents
          FROM turn
        )
        SELECT
          thread_id,
          provider_thread_id,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
          SUM(CASE WHEN has_subagents THEN 0 ELSE other_tokens END) AS own_other_tokens,
          SUM(CASE WHEN has_subagents THEN other_tokens ELSE 0 END) AS subagent_other_tokens,
          SUM(input_tokens IS NOT NULL OR output_tokens IS NOT NULL) AS reported_turns,
          SUM(
            input_tokens IS NULL AND output_tokens IS NULL AND NOT is_local
              AND status IN ('completed', 'interrupted', 'failed', 'cancelled')
          ) AS unreported_turns
        FROM counted
        GROUP BY thread_id, provider_thread_id
      `;
      return summarizeThreadTokenUsage({ threadId: input.threadId, turns, subagents });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new OrchestrationV2GetThreadTokenUsageError({ threadId: input.threadId, cause }),
        ),
      ),
  );

  return ThreadTokenUsageQuery.of({ getThreadTokenUsage });
});

export const layer = Layer.effect(ThreadTokenUsageQuery, make);
