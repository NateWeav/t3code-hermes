import { assert, describe, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventStoreV2 from "../orchestration-v2/EventStore.ts";
import * as ProjectionStoreV2 from "../orchestration-v2/ProjectionStore.ts";
import { checkMigrations, migrationManifest, runMigrations } from "./Migrations.ts";
import { hasLegacyThreadMoves } from "./reconcileForkMigrations.ts";

// What fork builds before orchestration V2 recorded: upstream through 54, then
// their own 55 adding `projection_threads.hermes_run_json`.
const seedForkLedger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toMigrationInclusive: 54 });
  yield* sql`ALTER TABLE projection_threads ADD COLUMN hermes_run_json TEXT`;
  yield* sql`
    INSERT INTO effect_sql_migrations (migration_id, name) VALUES (55, 'ProjectionThreadsHermesRun')
  `;
  yield* sql`
    INSERT INTO projection_threads (
      thread_id, project_id, title, model_selection_json, runtime_mode, created_at, updated_at,
      hermes_run_json
    ) VALUES (
      'hermes-run:default:s1', 'project-1', 'Mirrored run',
      '{"instanceId":"hermes","model":"hermes-4"}', 'full-access',
      '2026-09-30T00:00:00.000Z', '2026-09-30T00:00:00.000Z', '{"live":false}'
    )
  `;
});

const ledger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

describe("fork migration ledger", () => {
  it.effect("runs upstream's 55 and later on a database that recorded the fork's 55", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedForkLedger;
      // Startup checks the history before migrating; the fork's 55 must not read as upstream's.
      assert.deepStrictEqual(yield* checkMigrations(), { latest: 54, preview: false });
      assert.deepStrictEqual(
        yield* runMigrations(),
        migrationManifest.filter(([id]) => id >= 55),
      );
      assert.deepStrictEqual(yield* ledger, migrationManifest);
      assert.strictEqual(
        (yield* sql`SELECT name FROM sqlite_master WHERE name = 'orchestration_v2_projection_threads'`)
          .length,
        1,
      );
      // The fork's V1 column and its data survive for the pre-V2 thread import.
      assert.deepStrictEqual(yield* sql`SELECT hermes_run_json FROM projection_threads`, [
        { hermes_run_json: '{"live":false}' },
      ]);

      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* ledger, migrationManifest);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("leaves a database without fork rows to the migrator", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      assert.deepStrictEqual(yield* ledger, migrationManifest);
      assert.deepStrictEqual(yield* runMigrations(), []);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("normalizes retired fork threadMove rows and events on startup", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProjectionStoreV2.ProjectionStoreV2;
      const eventStore = yield* EventStoreV2.EventStoreV2;

      const now = DateTime.makeUnsafe("2026-12-01T00:00:00.000Z");
      const nowIso = DateTime.formatIso(now);
      const projectId = ProjectId.make("project-1");
      const instanceId = ProviderInstanceId.make("codex");
      const importedId = ThreadId.make("thread:moved:imported");
      const committedId = ThreadId.make("thread:moved:committed");
      const preparingId = ThreadId.make("thread:moved:preparing");
      const destinationEnvId = EnvironmentId.make("env-remote");
      const destinationThreadId = ThreadId.make("thread:moved:dest");

      const baseThread = (id: ThreadId) => ({
        createdBy: "user" as const,
        creationSource: "server" as const,
        id,
        projectId,
        title: `Thread ${id}`,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-6-astra" },
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      });

      const importedCreated = {
        id: EventId.make("event:seed:imported"),
        type: "thread.created" as const,
        threadId: importedId,
        occurredAt: now,
        payload: { ...baseThread(importedId), historyOrigin: "v1_import" as const },
      };
      const committedCreated = {
        id: EventId.make("event:seed:committed"),
        type: "thread.created" as const,
        threadId: committedId,
        occurredAt: now,
        payload: {
          ...baseThread(committedId),
          handoff: {
            state: "failed" as const,
            handoffId: "old-failed-handoff",
            environmentId: destinationEnvId,
            label: "Old Failed",
            lastError: "network error",
          },
        },
      };
      const committedUpdated = {
        id: EventId.make("event:seed:committed:updated"),
        type: "thread.metadata-updated" as const,
        threadId: committedId,
        occurredAt: now,
        payload: committedCreated.payload,
      };
      const preparingCreated = {
        id: EventId.make("event:seed:preparing"),
        type: "thread.created" as const,
        threadId: preparingId,
        occurredAt: now,
        payload: baseThread(preparingId),
      };

      yield* eventStore.append({
        events: [importedCreated, committedCreated, committedUpdated, preparingCreated],
      });
      yield* store.apply(importedCreated);
      const runlessItemId = TurnItemId.make("item:imported:0");
      yield* store.apply({
        id: EventId.make("event:seed:imported-item"),
        type: "turn-item.updated",
        threadId: importedId,
        occurredAt: now,
        payload: {
          id: runlessItemId,
          threadId: importedId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          createdBy: "user",
          creationSource: "server",
          type: "user_message",
          messageId: MessageId.make("msg:imported:0"),
          inputIntent: "turn_start",
          text: "imported message",
          attachments: [],
        },
      });
      yield* store.apply(committedCreated);
      yield* store.apply(committedUpdated);
      yield* store.apply(preparingCreated);

      const incomingMove = JSON.stringify({
        id: "11111111-1111-4111-8111-111111111111",
        direction: "incoming",
        phase: "complete",
        environmentId: "env-source",
        threadId: "thread-source",
        label: "Source Box",
        startedAt: nowIso,
        modelSelection: { instanceId: "codex", model: "gpt-6-astra" },
        resumeAtReset: false,
        resetAt: null,
      });
      const committedMove = JSON.stringify({
        id: "22222222-2222-4222-8222-222222222222",
        direction: "outgoing",
        phase: "committed",
        environmentId: destinationEnvId,
        threadId: destinationThreadId,
        label: "Remote Box",
        startedAt: nowIso,
        modelSelection: { instanceId: "codex", model: "gpt-6-astra" },
        resumeAtReset: true,
        resetAt: null,
      });
      const preparingMove = JSON.stringify({
        id: "33333333-3333-4333-8333-333333333333",
        direction: "outgoing",
        phase: "preparing",
        environmentId: destinationEnvId,
        threadId: "thread:moved:aborted",
        label: "Remote Box",
        startedAt: nowIso,
        modelSelection: { instanceId: "codex", model: "gpt-6-astra" },
        resumeAtReset: false,
        resetAt: null,
      });

      // Simulate legacy fork data in both projections and the live V2 event log.
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.historyOrigin', 'portable_import', '$.move', json(${incomingMove}))
        WHERE thread_id = ${importedId}
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(
          payload_json,
          '$.move', json(${committedMove}),
          '$.limitRecovery', json('{"requestId":"cmd:1","runId":"run:1","resetAt":"2026-12-01T01:00:00.000Z","autoResume":true,"snooze":false}')
        )
        WHERE thread_id = ${committedId}
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = json_set(payload_json, '$.move', json(${preparingMove}))
        WHERE thread_id = ${preparingId}
      `;
      yield* sql`
        UPDATE orchestration_events
        SET payload_json = json_set(payload_json, '$.historyOrigin', 'portable_import', '$.move', json(${incomingMove}))
        WHERE event_id = 'event:seed:imported'
      `;
      yield* sql`
        UPDATE orchestration_events
        SET payload_json = json_set(
          payload_json,
          '$.move', json(${committedMove}),
          '$.limitRecovery', json('{"requestId":"cmd:1","runId":"run:1","resetAt":"2026-12-01T01:00:00.000Z","autoResume":true,"snooze":false}')
        )
        WHERE event_id = 'event:seed:committed:updated'
      `;
      yield* sql`
        UPDATE orchestration_events
        SET payload_json = json_set(payload_json, '$.move', json(${preparingMove}))
        WHERE event_id = 'event:seed:preparing'
      `;

      assert.isTrue(yield* hasLegacyThreadMoves());

      yield* runMigrations();

      assert.isFalse(yield* hasLegacyThreadMoves());

      const expectedDeparted = {
        state: "departed" as const,
        handoffId: "22222222-2222-4222-8222-222222222222",
        environmentId: destinationEnvId,
        label: "Remote Box",
        threadId: destinationThreadId,
      };

      const snapshot = yield* store.getShellSnapshot();
      const importedShell = snapshot.threads.find((thread) => thread.id === importedId);
      const committedShell = snapshot.threads.find((thread) => thread.id === committedId);
      const preparingShell = snapshot.threads.find((thread) => thread.id === preparingId);
      assert.strictEqual(importedShell?.historyOrigin, "v1_import");
      assert.deepStrictEqual(committedShell?.handoff, expectedDeparted);
      assert.isNull(committedShell?.limitRecovery);
      assert.isUndefined(preparingShell?.handoff);

      const [itemRow] = yield* sql<{ readonly origin: string | null }>`
        SELECT json_extract(payload_json, '$.historyOrigin') AS origin
        FROM orchestration_v2_projection_turn_items
        WHERE turn_item_id = ${runlessItemId}
      `;
      assert.strictEqual(itemRow?.origin, "v1_import");

      // Replaying through the live V2 event-store reader decodes every migrated row cleanly.
      const replayed = yield* Stream.runCollect(eventStore.read());
      const replayedImported = replayed.find((entry) => entry.event.id === importedCreated.id);
      const replayedCommitted = replayed.find((entry) => entry.event.id === committedUpdated.id);
      const replayedPreparing = replayed.find((entry) => entry.event.id === preparingCreated.id);
      assert.strictEqual(
        replayedImported?.event.type === "thread.created"
          ? replayedImported.event.payload.historyOrigin
          : undefined,
        "v1_import",
      );
      assert.deepStrictEqual(
        replayedCommitted?.event.type === "thread.metadata-updated"
          ? replayedCommitted.event.payload.handoff
          : undefined,
        expectedDeparted,
      );
      assert.isUndefined(
        replayedCommitted?.event.type === "thread.metadata-updated"
          ? replayedCommitted.event.payload.limitRecovery
          : "unexpected",
      );
      assert.isUndefined(
        replayedPreparing?.event.type === "thread.created"
          ? replayedPreparing.event.payload.handoff
          : "unexpected",
      );

      // Idempotent on subsequent startups.
      yield* runMigrations();
      assert.isFalse(yield* hasLegacyThreadMoves());
    }).pipe(
      Effect.provide(
        Layer.merge(ProjectionStoreV2.layer, EventStoreV2.layer).pipe(
          Layer.provide(NodeCrypto.layerDigest),
          // The event store records its run as it is built, so the tables must exist first.
          Layer.provideMerge(Layer.effectDiscard(runMigrations())),
          Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
        ),
      ),
    ),
  );
});
