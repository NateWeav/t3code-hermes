import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Fork migration ids recorded in the shared ledger under ids upstream later used. Forgetting fork
 * 55 (`hermes_run_json`) lets upstream's 55 (`OrchestrationV2`) run; the nullable column stays for
 * the V1 importer. This list only shrinks.
 */
const FORK_LEDGER_ROWS = [{ id: 55, name: "ProjectionThreadsHermesRun" }] as const;

export const withoutForkLedgerRows = <Row extends { readonly id: number; readonly name: string }>(
  recorded: ReadonlyArray<Row>,
) =>
  recorded.filter(
    (row) => !FORK_LEDGER_ROWS.some(({ id, name }) => row.id === id && row.name === name),
  );

const readLegacyThreadMoveTables = Effect.fn("readLegacyThreadMoveTables")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const v2Tables = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master
    WHERE type = 'table'
      AND name IN (
        'orchestration_v2_projection_threads',
        'orchestration_v2_projection_turn_items',
        'orchestration_events',
        'orchestration_v2_events'
      )
  `;
  const tableNames = new Set(v2Tables.map((row) => row.name));
  if (!tableNames.has("orchestration_v2_projection_threads")) return null;

  const hasLegacyPayload = sql`
    json_valid(payload_json)
    AND (
      json_extract(payload_json, '$.historyOrigin') = 'portable_import'
      OR json_type(payload_json, '$.move') IS NOT NULL
    )
  `;

  // Read first: an unconditional UPDATE takes the write lock on every startup.
  const hasThreadRows =
    (yield* sql`
      SELECT 1 FROM orchestration_v2_projection_threads
      WHERE ${hasLegacyPayload}
      LIMIT 1
    `).length > 0;
  const hasLiveEventRows =
    tableNames.has("orchestration_events") &&
    (yield* sql`
      SELECT 1 FROM orchestration_events
      WHERE aggregate_kind = 'thread'
        AND event_type LIKE 'thread.%'
        AND ${hasLegacyPayload}
      LIMIT 1
    `).length > 0;
  const hasLegacyV2EventRows =
    tableNames.has("orchestration_v2_events") &&
    (yield* sql`
      SELECT 1 FROM orchestration_v2_events
      WHERE event_type LIKE 'thread.%'
        AND ${hasLegacyPayload}
      LIMIT 1
    `).length > 0;
  return hasThreadRows || hasLiveEventRows || hasLegacyV2EventRows ? tableNames : null;
});

/** True when legacy fork threadMove rows remain, so CLI callers acquire the server ownership lock. */
export const hasLegacyThreadMoves = Effect.fn("hasLegacyThreadMoves")(function* () {
  return (yield* readLegacyThreadMoveTables()) !== null;
});

const reconcileLegacyThreadMoves = Effect.fn("reconcileLegacyThreadMoves")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tableNames = yield* readLegacyThreadMoveTables();
  if (tableNames === null) return;

  // Normalize retired fork threadMove fields: portable_import -> v1_import, and
  // committed/complete outgoing moves -> upstream departed handoff (read-only + link).
  const departedHandoffJson = sql`
    json_remove(
      json_set(
        payload_json,
        '$.handoff',
        json_object(
          'state', 'departed',
          'handoffId', trim(json_extract(payload_json, '$.move.id')),
          'environmentId', trim(json_extract(payload_json, '$.move.environmentId')),
          'label', CASE
            WHEN json_type(payload_json, '$.move.label') = 'text'
              THEN json_extract(payload_json, '$.move.label')
            ELSE ''
          END,
          'threadId', trim(json_extract(payload_json, '$.move.threadId'))
        )
      ),
      '$.move',
      '$.limitRecovery'
    )
  `;
  const isCommittedOutgoingMove = sql`
    json_valid(payload_json)
    AND json_extract(payload_json, '$.move.direction') = 'outgoing'
    AND json_extract(payload_json, '$.move.phase') IN ('committed', 'complete')
    AND (
      json_type(payload_json, '$.handoff') IS NULL
      OR json_extract(payload_json, '$.handoff.state') = 'failed'
    )
    AND json_type(payload_json, '$.move.id') = 'text'
    AND length(trim(json_extract(payload_json, '$.move.id'))) > 0
    AND json_type(payload_json, '$.move.environmentId') = 'text'
    AND length(trim(json_extract(payload_json, '$.move.environmentId'))) > 0
    AND json_type(payload_json, '$.move.threadId') = 'text'
    AND length(trim(json_extract(payload_json, '$.move.threadId'))) > 0
  `;

  yield* sql.withTransaction(
    Effect.gen(function* () {
      if (tableNames.has("orchestration_v2_projection_turn_items")) {
        // Empty-boundary forks check $.historyOrigin on runless turn items directly.
        yield* sql`
          UPDATE orchestration_v2_projection_turn_items
          SET payload_json = json_set(payload_json, '$.historyOrigin', 'v1_import')
          WHERE run_id IS NULL
            AND json_valid(payload_json)
            AND json_extract(payload_json, '$.historyOrigin') IS NULL
            AND thread_id IN (
              SELECT thread_id FROM orchestration_v2_projection_threads
              WHERE json_valid(payload_json)
                AND json_extract(payload_json, '$.historyOrigin') = 'portable_import'
            )
        `;
      }

      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.historyOrigin', 'v1_import')
        WHERE json_valid(payload_json)
          AND json_extract(payload_json, '$.historyOrigin') = 'portable_import'
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = ${departedHandoffJson}
        WHERE ${isCommittedOutgoingMove}
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_remove(payload_json, '$.move')
        WHERE json_valid(payload_json)
          AND json_type(payload_json, '$.move') IS NOT NULL
      `;

      if (tableNames.has("orchestration_events")) {
        yield* sql`
          UPDATE orchestration_events
          SET payload_json = json_set(payload_json, '$.historyOrigin', 'v1_import')
          WHERE aggregate_kind = 'thread'
            AND event_type LIKE 'thread.%'
            AND json_valid(payload_json)
            AND json_extract(payload_json, '$.historyOrigin') = 'portable_import'
        `;
        yield* sql`
          UPDATE orchestration_events
          SET payload_json = ${departedHandoffJson}
          WHERE aggregate_kind = 'thread'
            AND event_type LIKE 'thread.%'
            AND ${isCommittedOutgoingMove}
        `;
        yield* sql`
          UPDATE orchestration_events
          SET payload_json = json_remove(payload_json, '$.move')
          WHERE aggregate_kind = 'thread'
            AND event_type LIKE 'thread.%'
            AND json_valid(payload_json)
            AND json_type(payload_json, '$.move') IS NOT NULL
        `;
      }

      if (tableNames.has("orchestration_v2_events")) {
        yield* sql`
          UPDATE orchestration_v2_events
          SET payload_json = json_set(payload_json, '$.historyOrigin', 'v1_import')
          WHERE event_type LIKE 'thread.%'
            AND json_valid(payload_json)
            AND json_extract(payload_json, '$.historyOrigin') = 'portable_import'
        `;
        yield* sql`
          UPDATE orchestration_v2_events
          SET payload_json = ${departedHandoffJson}
          WHERE event_type LIKE 'thread.%'
            AND ${isCommittedOutgoingMove}
        `;
        yield* sql`
          UPDATE orchestration_v2_events
          SET payload_json = json_remove(payload_json, '$.move')
          WHERE event_type LIKE 'thread.%'
            AND json_valid(payload_json)
            AND json_type(payload_json, '$.move') IS NOT NULL
        `;
      }
    }),
  );
});

export const reconcileForkMigrations = Effect.fn("reconcileForkMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length > 0) {
    for (const row of FORK_LEDGER_ROWS) {
      // Read first: an unconditional DELETE takes the write lock on every startup.
      const present = yield* sql`
        SELECT 1 FROM effect_sql_migrations WHERE migration_id = ${row.id} AND name = ${row.name}
      `;
      if (present.length === 0) continue;
      yield* sql`
        DELETE FROM effect_sql_migrations WHERE migration_id = ${row.id} AND name = ${row.name}
      `;
    }
  }
  yield* reconcileLegacyThreadMoves();
});
