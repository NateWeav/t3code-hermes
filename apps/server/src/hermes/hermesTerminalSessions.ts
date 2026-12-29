/**
 * Readers for conversations a person had in Hermes itself. `state.db` can be huge and in use, so
 * they query a read-only connection in a worker. Columns differ between Hermes versions: a missing
 * optional one reads as null. Verified against Hermes Agent 1.1.2 (state schema 35).
 */
import { stripT3PromptInstructions } from "@t3tools/provider-core/server/orchestrationInstructions";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { sessionModelFrom } from "./hermesRunState.ts";

/**
 * Surfaces a person starts a conversation on. Everything else stays out: `acp` is T3 and other
 * editors, `oneshot` is scripts (Hermes hides those from its own picker), and messaging platforms
 * show in Conversations.
 */
const PERSONAL_SURFACES = ["cli", "tui", "desktop", "gui"];
const PERSONAL_SURFACES_SQL = PERSONAL_SURFACES.map((surface) => `'${surface}'`).join(", ");

const MAX_SESSION_ROWS = 50_000;

/** Binds a list as one parameter, for `json_each`. */
const encodeList = Schema.encodeSync(
  Schema.fromJsonString(Schema.Array(Schema.Union([Schema.String, Schema.Number]))),
);

/** One conversation: a session and every session compression continued it in. */
export interface HermesTerminalSession {
  /** The first session's id, which Hermes resolves to the newest one when it loads it. */
  readonly id: string;
  /** Oldest first. */
  readonly sessionIds: ReadonlyArray<string>;
  /** The folder Hermes recorded; never inferred. */
  readonly cwd: string;
  readonly title: string | null;
  readonly model: string | null;
  readonly messageCount: number;
  readonly startedAtMs: number;
  readonly lastActiveAtMs: number;
}

export interface HermesTerminalMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly timestampMs: number;
}

type Row = Record<string, unknown>;

const text = (value: unknown) => (typeof value === "string" ? value.trim() || null : null);
// Hermes trusts no timestamp past this bound (its `EPOCH_MAX`): a damaged page can hold any number.
const number = (value: unknown) =>
  typeof value === "number" && value >= 0 && value <= 4_200_000_000 ? value : null;
const milliseconds = (seconds: number) => Math.round(seconds * 1000);

/** Opens `state.db` off the event loop until the scope closes. Never creates or writes it. */
export const openHermesStateDb = Effect.fn("hermesTerminalSessions.open")(function* (
  filename: string,
) {
  // `writerWorker` moves the client's only connection to a worker; `readonly` keeps it read-only.
  const context = yield* Layer.build(
    NodeSqliteClient.layer({ filename, readonly: true, writerWorker: true }),
  );
  return Context.get(context, SqlClient.SqlClient);
});

const columnReader = Effect.fn("hermesTerminalSessions.columns")(function* (
  sql: SqlClient.SqlClient,
  table: "sessions" | "messages",
) {
  const rows = yield* sql.unsafe<Row>(`SELECT name FROM pragma_table_info('${table}')`);
  const names = new Set(rows.map((row) => row["name"]));
  return {
    has: (name: string) => names.has(name),
    /** The column, or `fallback` in a Hermes version without it. */
    or: (name: string, fallback = "NULL") =>
      names.has(name) ? `COALESCE(t.${name}, ${fallback})` : fallback,
  };
});

interface SessionRow {
  readonly row: Row;
  readonly id: string;
  readonly parentId: string | null;
  readonly endReason: string | null;
  readonly startedAt: number;
  readonly lastMessageAt: number | null;
}

/** Compression keeps the conversation going in a child. Other children name the parent they left. */
const continues = (child: SessionRow, parent: SessionRow) =>
  parent.endReason === "compression" &&
  ["delegate_from", "branched_from", "reset_from"].every(
    (marker) => child.row[marker] !== parent.id,
  );

/** Whether a session starts a conversation of its own, as Hermes's picker decides it. */
function startsConversation(session: SessionRow, parent: SessionRow | undefined): boolean {
  if (text(session.row["delegate_from"]) !== null) return false;
  if (session.parentId === null) return true;
  if (parent !== undefined && continues(session, parent)) return false;
  if (text(session.row["branched_from"]) !== null || text(session.row["reset_from"]) !== null) {
    return true;
  }
  // Branches from before the marker. A child with neither is a subagent.
  const parentEndedAt = number(parent?.row["ended_at"]);
  return (
    parent?.endReason === "branched" && parentEndedAt !== null && session.startedAt >= parentEndedAt
  );
}

/** Which of two continuations of one session Hermes resumes. */
function goesOnBefore(left: SessionRow, right: SessionRow): boolean {
  const rank = ({ endReason, row }: SessionRow) =>
    endReason === "compression" ? 0 : number(row["ended_at"]) === null ? 1 : 2;
  const active = ({ row, lastMessageAt, startedAt }: SessionRow) =>
    Math.max(number(row["last_activity_at"]) ?? 0, lastMessageAt ?? 0) || startedAt;
  return (
    (rank(left) - rank(right) ||
      active(right) - active(left) ||
      right.startedAt - left.startedAt ||
      (left.id > right.id ? -1 : 1)) < 0
  );
}

/**
 * Conversations that `/new` replaced in the same Hermes chat. Loading any of a chat's ids opens its
 * current conversation, so a thread for an earlier one would continue the wrong one.
 */
const resetSegments = Effect.fn("hermesTerminalSessions.resetSegments")(function* (
  sql: SqlClient.SqlClient,
  sessions: ReadonlyMap<string, SessionRow>,
) {
  const superseded = new Set<string>();
  const [table] = yield* sql.unsafe<Row>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'state_meta'",
  );
  if (table === undefined) return superseded;
  const rows = yield* sql.unsafe<Row>(
    `SELECT receipt.key AS receipt, segment.value AS id
     FROM state_meta AS receipt, json_each(CASE WHEN json_valid(receipt.value)
       THEN receipt.value ELSE '{}' END, '$.lineage') AS segment
     WHERE receipt.key GLOB 'gateway.local_policy.v1:*'
     ORDER BY receipt.key, segment.key`,
  );
  let start: string | null = null;
  rows.forEach((row, index) => {
    const id = text(row["id"]);
    const previous = rows[index - 1];
    if (previous?.["receipt"] !== row["receipt"]) {
      start = id;
    } else if (sessions.get(text(previous?.["id"]) ?? "")?.endReason === "session_reset") {
      if (start !== null) superseded.add(start);
      start = id;
    }
  });
  return superseded;
});

/** Conversations with a recorded folder and at least one message, newest first. */
export const listHermesTerminalSessions = Effect.fn("hermesTerminalSessions.list")(function* (
  sql: SqlClient.SqlClient,
) {
  const column = yield* columnReader(sql, "sessions");
  if (!column.has("cwd")) return { sessions: [], truncated: false };
  const marker = (name: string) =>
    column.has("model_config")
      ? `CASE WHEN json_valid(t.model_config) THEN json_extract(t.model_config, '$.${name}') END`
      : "NULL";
  // Newer Hermes stores every local chat as `local` and names its surface in `created_source`. A
  // `local` row without one may be an editor's, so it stays out.
  const createdSource = `NULLIF(${column.or("created_source", "''")}, 'unknown')`;
  const rows = yield* sql.unsafe<Row>(
    `SELECT t.id, t.cwd, t.parent_session_id, t.started_at,
       ${column.or("ended_at")} AS ended_at, ${column.or("end_reason")} AS end_reason,
       ${column.or("last_activity_at")} AS last_activity_at, ${column.or("title")} AS title, ${column.or("model")} AS model,
       ${column.or("billing_provider")} AS billing_provider,
       ${column.or("message_count", "0")} AS message_count,
       ${column.or("archived", "0")} AS archived, ${column.or("hidden", "0")} AS hidden,
       ${marker("_delegate_from")} AS delegate_from,
       ${marker("_branched_from")} AS branched_from,
       ${marker("_reset_from")} AS reset_from,
       (SELECT MAX(m.timestamp) FROM messages AS m WHERE m.session_id = t.id) AS last_message_at
     FROM sessions AS t
     WHERE t.source IN ('local', ${PERSONAL_SURFACES_SQL})
       AND COALESCE(NULLIF(${createdSource}, ''), t.source) IN (${PERSONAL_SURFACES_SQL})
     ORDER BY t.started_at DESC LIMIT ?`,
    [MAX_SESSION_ROWS],
  );

  const byId = new Map<string, SessionRow>();
  for (const row of rows) {
    const id = text(row["id"]);
    const startedAt = number(row["started_at"]);
    if (id === null || startedAt === null) continue;
    byId.set(id, {
      row,
      id,
      startedAt,
      parentId: text(row["parent_session_id"]),
      endReason: text(row["end_reason"]),
      lastMessageAt: number(row["last_message_at"]),
    });
  }
  const continuationOf = new Map<string, SessionRow>();
  for (const session of byId.values()) {
    const parent = session.parentId === null ? undefined : byId.get(session.parentId);
    if (parent === undefined || !continues(session, parent)) continue;
    const other = continuationOf.get(parent.id);
    if (other === undefined || goesOnBefore(session, other)) continuationOf.set(parent.id, session);
  }
  const superseded = yield* resetSegments(sql, byId);

  const sessions: Array<HermesTerminalSession> = [];
  for (const root of byId.values()) {
    if (superseded.has(root.id)) continue;
    if (!startsConversation(root, root.parentId === null ? undefined : byId.get(root.parentId))) {
      continue;
    }
    const chain = [root];
    for (
      let next = continuationOf.get(root.id);
      next !== undefined && !chain.includes(next);
      next = continuationOf.get(next.id)
    ) {
      chain.push(next);
    }
    if ([root, chain.at(-1)!].some(({ row }) => row["archived"] === 1 || row["hidden"] === 1)) {
      continue;
    }
    // Untrimmed: a folder name can end in a space.
    const cwd = chain.map(({ row }) => row["cwd"]).findLast((value) => text(value) !== null);
    const lastMessageAt = Math.max(...chain.map((session) => session.lastMessageAt ?? -1));
    if (typeof cwd !== "string" || lastMessageAt < 0) continue;
    const modelRow = chain.findLast(({ row }) => text(row["model"]) !== null)?.row;
    sessions.push({
      id: root.id,
      sessionIds: chain.map(({ id }) => id),
      cwd,
      title: chain.map(({ row }) => text(row["title"])).findLast((title) => title !== null) ?? null,
      model: modelRow === undefined ? null : sessionModelFrom(modelRow),
      messageCount: chain.reduce((sum, { row }) => sum + (number(row["message_count"]) ?? 0), 0),
      startedAtMs: milliseconds(root.startedAt),
      lastActiveAtMs: milliseconds(lastMessageAt),
    });
  }
  sessions.sort((left, right) => right.lastActiveAtMs - left.lastActiveAtMs);
  return { sessions, truncated: rows.length === MAX_SESSION_ROWS };
});

// Structured content is stored as NUL + "json:" + a JSON array. SQLite's text functions stop at the
// NUL, hence the blob casts. Only text parts leave the worker, never an inline image.
const STRUCTURED_SQL = "CAST(substr(CAST(t.content AS BLOB), 7) AS TEXT)";
const MESSAGE_TEXT_SQL = `CASE
  WHEN substr(CAST(t.content AS BLOB), 1, 6) != x'006a736f6e3a' THEN t.content
  WHEN json_valid(${STRUCTURED_SQL}) THEN (
    SELECT group_concat(part.text, char(10)) FROM (
      SELECT CASE entry.type WHEN 'text' THEN entry.value
        WHEN 'object' THEN json_extract(entry.value, '$.text') END AS text
      FROM json_each(${STRUCTURED_SQL}) AS entry
    ) AS part WHERE part.text IS NOT NULL
  ) END`;

const SUMMARY_PREFIX = /^\[CONTEXT (?:COMPACTION|SUMMARY)\b/;

interface MessageOutline {
  readonly id: number;
  readonly role: "user" | "assistant";
  readonly uid: string | null;
  readonly bytes: number;
  /** The text's first and last 200 characters. */
  readonly edges: string;
}

const sameMessage = (left: MessageOutline, right: MessageOutline) =>
  left.role === right.role && left.bytes === right.bytes && left.edges === right.edges;

/**
 * Drops compression summaries and the messages Hermes copied around them. A copy keeps its
 * message's uid, except in rows older than uids, which each got their own on upgrade. There the
 * copies are the opening messages in front of a summary and the latest ones, unbroken, behind it.
 */
function withoutReplayedCopies(rows: ReadonlyArray<Row>): ReadonlyArray<MessageOutline> {
  const kept: Array<MessageOutline> = [];
  const uids = new Set<string>();
  let block: Array<MessageOutline> = [];
  let carriesUids = false;
  const finishBlock = (beforeSummary: boolean) => {
    const opening =
      beforeSummary &&
      block.every((message, index) => {
        const original = kept[index];
        return original !== undefined && sameMessage(original, message);
      });
    let copies = carriesUids ? 0 : opening ? block.length : Math.min(block.length, kept.length);
    while (
      !opening &&
      copies > 0 &&
      !block
        .slice(0, copies)
        .every((message, index) => sameMessage(kept[kept.length - copies + index]!, message))
    ) {
      copies -= 1;
    }
    kept.push(...block.slice(copies));
    block = [];
    carriesUids = false;
  };
  let segment = rows[0]?.["segment"];
  for (const row of rows) {
    const message: MessageOutline = {
      id: Number(row["id"]),
      role: row["role"] === "user" ? "user" : "assistant",
      uid: text(row["uid"]),
      bytes: Number(row["bytes"]),
      edges: String(row["edges"]),
    };
    const summary = row["summary"] === 1 || SUMMARY_PREFIX.test(message.edges);
    const continued = row["segment"] !== segment;
    if (summary || continued) finishBlock(summary && !continued);
    segment = row["segment"];
    if (summary) continue;
    if (message.uid !== null && uids.has(message.uid)) {
      carriesUids = true;
      continue;
    }
    if (message.uid !== null) uids.add(message.uid);
    block.push(message);
  }
  finishBlock(false);
  return kept;
}

const SKILL_HEADER = /^\[IMPORTANT: The user has invoked the "([^"]*)" skill( bundle,)?/;

/** What the person typed, without the skill Hermes or the instructions T3 put around it. */
function typedText(stored: string): string {
  const content = stripT3PromptInstructions(stored);
  const header = SKILL_HEADER.exec(content);
  if (header === null) return content;
  const [opening, closing] = header[2]
    ? ["\nUser instruction: ", "\n\n[Loaded as part of the "]
    : [
        "The user has provided the following instruction alongside the skill invocation: ",
        "\n\n[Runtime note:",
      ];
  // A skill's own body may quote the marker, and it comes before a single skill's instruction.
  const at = header[2] ? content.indexOf(opening!) : content.lastIndexOf(opening!);
  const instruction = at < 0 ? "" : content.slice(at + opening!.length).split(closing!, 1)[0]!;
  const command = header[1]!.startsWith("/") ? header[1]! : `/${header[1]!}`;
  return `${command} ${instruction.trim()}`.trim();
}

/**
 * A conversation's first user message and its newest visible messages, oldest first. Like the other
 * agents' imports it carries text only: no tool calls, reasoning, or images. `limit` means it is
 * over `maxRows` or `maxBytes`, and nothing of it was loaded.
 */
export const readHermesTerminalHistory = Effect.fn("hermesTerminalSessions.history")(function* (
  sql: SqlClient.SqlClient,
  session: Pick<HermesTerminalSession, "sessionIds">,
  limits: { readonly maxMessages: number; readonly maxRows: number; readonly maxBytes: number },
) {
  const column = yield* columnReader(sql, "messages");
  const sessionIds = encodeList(session.sessionIds);
  // Counted first, from an index: ordering and text extraction below read every row.
  const [count] = yield* sql.unsafe<Row>(
    `SELECT COUNT(*) AS total FROM (SELECT 1 FROM messages
     WHERE session_id IN (SELECT value FROM json_each(?)) LIMIT ?)`,
    [sessionIds, limits.maxRows + 1],
  );
  if (Number(count?.["total"]) > limits.maxRows) return "limit" as const;
  // Rewound messages are inactive too, but only compaction's archive is still conversation.
  const visible = `(${column.or("active", "1")} = 1 OR ${column.or("compacted", "0")} = 1)
    AND ${column.or("display_kind", "''")} IN ('', 'steer')`;
  const rows = yield* sql.unsafe<Row>(
    `WITH visible AS (
       SELECT t.id, segment.key AS segment, t.role, ${column.or("message_uid")} AS uid,
         ${column.or("_compressed_summary", "0")} AS summary,
         ${MESSAGE_TEXT_SQL} AS text
       FROM json_each(?) AS segment JOIN messages AS t ON t.session_id = segment.value
       WHERE t.role IN ('user', 'assistant') AND t.content != '' AND ${visible}
     )
     SELECT id, segment, role, uid, summary, LENGTH(CAST(text AS BLOB)) AS bytes,
       substr(text, 1, 200) || substr(text, -200) AS edges
     FROM visible WHERE TRIM(text, char(9, 10, 13, 32)) != ''
     ORDER BY segment, id`,
    [sessionIds],
  );
  const messages = withoutReplayedCopies(rows);
  const firstUser = messages.find(({ role }) => role === "user");
  if (firstUser === undefined) return { messages: [], omittedMessageCount: messages.length };
  const newest = messages.slice(-limits.maxMessages);
  const retained = newest.includes(firstUser) ? newest : [firstUser, ...newest.slice(1)];
  if (retained.reduce((sum, { bytes }) => sum + bytes, 0) > limits.maxBytes) {
    return "limit" as const;
  }
  const contents = yield* sql.unsafe<Row>(
    `SELECT t.id, t.timestamp, ${MESSAGE_TEXT_SQL} AS text FROM messages AS t
     WHERE t.id IN (SELECT value FROM json_each(?))`,
    [encodeList(retained.map(({ id }) => id))],
  );
  const byId = new Map(contents.map((row) => [row["id"], row]));
  return {
    messages: retained.flatMap(({ id, role }): ReadonlyArray<HermesTerminalMessage> => {
      const row = byId.get(id);
      const content = typeof row?.["text"] === "string" ? row["text"] : "";
      return [
        {
          role,
          text: role === "user" ? typedText(content) : content,
          timestampMs: milliseconds(number(row?.["timestamp"]) ?? 0),
        },
      ];
    }),
    omittedMessageCount: messages.length - retained.length,
  };
});
