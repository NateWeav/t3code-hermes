/**
 * Spawn, model, and mode helpers for `hermes acp`. Hermes reads credentials from its own
 * `HERMES_HOME`, so `authenticate` is a constant.
 */
import type { OrchestrationV2ProviderFailure } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type {
  ProviderApprovalOption,
  ProviderUserInputAnswers,
} from "@t3tools/contracts/providerPolicy";
import type { ServerProviderSlashCommand } from "@t3tools/contracts/server";
import type { HermesSettings } from "@t3tools/contracts/settings";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { normalizeModelSlug } from "@t3tools/shared/model";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";

import {
  collectSessionConfigOptionValues,
  type AcpSessionModeState,
  type AcpToolCallState,
} from "@t3tools/provider-acp/server/runtimeModel";
import type { ProviderAdapterRuntimePolicy } from "@t3tools/provider-core/server/ProviderAdapter";
import type { AcpAdapterExtensionContext } from "@t3tools/provider-acp/server/adapter";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  acpPermissionDisposition,
  type AcpPermissionDisposition,
  unknownRecord,
} from "@t3tools/provider-acp/server/clientPolicy";

const HERMES_DRIVER_KIND = ProviderDriverKind.make("hermes");
/** Hermes authenticates from `~/.hermes/.env`; the method id is a formality. */
const HERMES_AUTH_METHOD_ID = "hermes";
export const HERMES_FALLBACK_MODEL_ID = "hermes-4";

/** How much Hermes asks before it acts, as Claude's permission mode follows T3's policy. */
export type HermesApprovalPosture = "ask" | "acceptEdits" | "dontAsk";

/**
 * Hermes with `acp-command-approval` asks before shell commands and shows an edit it runs unasked.
 * Stock Hermes puts an edit's diff only on its approval request, so it stays in Default and T3's
 * policy answers each edit.
 */
export function hermesFollowsApprovalPosture(
  initializeResult: EffectAcpSchema.InitializeResponse,
): boolean {
  return unknownRecord(initializeResult.agentCapabilities?._meta)?.command_approval === true;
}

/** The parts of T3's policy that decide how much Hermes asks. */
export type HermesPermissionPolicy = Pick<
  ProviderAdapterRuntimePolicy,
  "runtimeMode" | "approvalPolicy" | "sandboxPolicy"
> &
  Partial<Pick<ProviderAdapterRuntimePolicy, "interactionMode">>;

export function hermesApprovalPosture(policy: HermesPermissionPolicy): HermesApprovalPosture {
  // T3 can refuse a change in Plan mode only if Hermes asks first.
  if (policy.interactionMode === "plan") return "ask";
  if (policy.approvalPolicy !== undefined && policy.approvalPolicy !== "never") return "ask";
  // T3 can refuse a write the read-only sandbox forbids only if Hermes asks first.
  if (unknownRecord(policy.sandboxPolicy)?.type === "readOnly") return "ask";
  switch (policy.runtimeMode) {
    // T3 allows every ACP request under Auto, so Hermes asking would only add round trips.
    case "auto":
    case "full-access":
      return "dontAsk";
    case "auto-accept-edits":
      return "acceptEdits";
    default:
      return "ask";
  }
}

/**
 * Hermes's ACP modes (`acp_adapter/modes.py`): `modes` ids, and the values of the
 * `edit_approval_policy` config option that `setMode` writes when Hermes advertises it.
 */
export const HERMES_MODE_CONFIG_ID = "edit_approval_policy";
const HERMES_MODES = {
  ask: { modeId: "default", policy: "ask" },
  acceptEdits: { modeId: "accept_edits", policy: "workspace_session" },
  dontAsk: { modeId: "dont_ask", policy: "session" },
} as const satisfies Record<HermesApprovalPosture, { modeId: string; policy: string }>;

/**
 * T3's answer to a Hermes permission request. Hermes has no plan mode, so Plan reads but changes
 * nothing, whatever the thread's own mode allows.
 */
export function hermesPermissionDisposition(
  policy: ProviderAdapterRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
): AcpPermissionDisposition {
  const command = hermesPermissionCommand(request);
  const disposition = acpPermissionDisposition(policy, request, command);
  return policy.interactionMode !== "plan" || disposition === "deny"
    ? disposition
    : acpPermissionDisposition(
        { ...policy, approvalPolicy: "never", sandboxPolicy: { type: "readOnly" } },
        request,
        command,
      );
}

/**
 * `/yolo` and `/approvals` change what Hermes asks about without T3's mode following. Hermes strips
 * leading control characters JavaScript does not count as whitespace.
 */
export const hermesRefusedMessage = (text: string): string | undefined =>
  /^[\p{Z}\t-\r\x1c-\x1f\x85]*\/(?:yolo|approvals)(?=[\p{Z}\t-\r\x1c-\x1f\x85]|$)/u.test(
    text.toLowerCase(),
  )
    ? "Use this thread's permission mode instead. T3 Code does not send Hermes /yolo or /approvals, because the thread would keep showing its old mode."
    : undefined;

/**
 * What this Hermes cannot enforce in a mode that asks. Stock Hermes asks only before edits and
 * commands it flags itself, and no Hermes asks for a background subagent's other commands.
 */
export function hermesPermissionNotice(
  policy: HermesPermissionPolicy,
  initializeResult: EffectAcpSchema.InitializeResponse,
): { readonly key: string; readonly title: string; readonly description: string } | undefined {
  if (hermesApprovalPosture(policy) === "dontAsk") return undefined;
  if (!hermesFollowsApprovalPosture(initializeResult)) {
    return {
      key: "commands-unasked",
      title: "Hermes can run commands without asking in this mode",
      description:
        "This Hermes asks before it edits a file or runs a command it considers dangerous. It runs every other shell command without asking, in Supervised, Auto-accept edits and Plan, and those commands can change files. To be asked before each command, apply the Command approvals patch in the Hermes panel, restart the Hermes gateway, and start a new thread.",
    };
  }
  return policy.interactionMode === "plan"
    ? {
        key: "plan-background-subagents",
        title: "Hermes background subagents can still run commands in Plan mode",
        description:
          "In a thread started since the Command approvals patch took effect, T3 Code blocks changes from Hermes and from subagents it waits for. A subagent it starts in the background cannot ask, so Hermes refuses its edits and dangerous commands but runs its other shell commands, and those can change files.",
      }
    : undefined;
}

/**
 * Slash commands the Hermes ACP adapter handles, mirroring `_ADVERTISED_COMMANDS` in
 * `acp_adapter/server.py` (not the TUI's set). Seeds the composer before
 * `available_commands_update` lands.
 */
export const HERMES_BUILT_IN_SLASH_COMMANDS: ReadonlyArray<ServerProviderSlashCommand> = [
  { name: "help", description: "List available commands" },
  {
    name: "model",
    description: "Show current model and provider, or switch models",
    input: { hint: "model name to switch to" },
  },
  { name: "tools", description: "List available tools with descriptions" },
  { name: "context", description: "Show conversation message counts by role" },
  { name: "reset", description: "Clear conversation history" },
  { name: "compress", description: "Compress conversation context" },
  {
    name: "steer",
    description: "Inject guidance into the currently running agent turn",
    input: { hint: "guidance for the active turn" },
  },
  {
    name: "queue",
    description: "Queue a prompt to run after the current turn finishes",
    input: { hint: "prompt to run next" },
  },
  { name: "version", description: "Show Hermes version" },
];

/**
 * Hermes's gateway renames an editor's MCP server to `editor_<name>_<8 hex>`, or
 * `editor_<20 hex>_<index>` in sessions frozen before Hermes d28c07b3f2. T3 injects only its own
 * server, so either form is T3's.
 */
const HERMES_EDITOR_T3_SERVER_PREFIX = /^mcp__editor_(?:t3_code_[0-9a-f]{8}|[0-9a-f]{20}_0)__/;

/**
 * Restores the `mcp__t3_code__` prefix T3 recognizes its tools by. Hermes reports a tool only
 * once it runs and never sends `in_progress`, so a T3 call (a blocking wait included) is marked
 * running rather than pending.
 */
export function normalizeHermesT3McpToolCall(toolCall: AcpToolCallState): AcpToolCallState {
  const title = typeof toolCall.data.title === "string" ? toolCall.data.title : undefined;
  if (title === undefined || !HERMES_EDITOR_T3_SERVER_PREFIX.test(title)) return toolCall;
  const t3Title = title.replace(HERMES_EDITOR_T3_SERVER_PREFIX, "mcp__t3_code__");
  return {
    ...toolCall,
    ...(toolCall.title === undefined ? {} : { title: t3Title }),
    ...(toolCall.status === "pending" ? { status: "inProgress" as const } : {}),
    data: { ...toolCall.data, title: t3Title },
  };
}

const HERMES_TERMINAL_RESULT_HEADINGS = new Set(["terminal result", "✅ terminal completed"]);
const HERMES_RESULT_FIELD = /^- \*\*[\w-]+:\*\*/;
const HERMES_OUTPUT_FIELD = "- **output:**";
const HERMES_EXIT_CODE_FIELD = /^- \*\*exit_code:\*\* (-?\d+)$/;

/**
 * Hermes's `terminal` tool sends a markdown summary instead of `rawOutput`, so client previews
 * would read "terminal result". Move the output into `rawOutput.stdout` and drop the summary; other
 * text passes through. A running call's only content is Hermes's `$ <command>` echo of its input,
 * which would read as output; it is dropped too.
 */
export function normalizeHermesTerminalResult(toolCall: AcpToolCallState): AcpToolCallState {
  if (
    toolCall.kind !== "execute" ||
    toolCall.data.rawOutput !== undefined ||
    !Array.isArray(toolCall.data.content) ||
    toolCall.data.content.length !== 1
  ) {
    return toolCall;
  }
  const entry = toolCall.data.content[0] as EffectAcpSchema.ToolCallContent;
  if (entry.type !== "content" || entry.content.type !== "text") {
    return toolCall;
  }
  if (toolCall.status !== "completed" && toolCall.status !== "failed") {
    if (!entry.content.text.startsWith("$ ")) return toolCall;
    const { content: _echo, ...data } = toolCall.data;
    return { ...toolCall, data };
  }
  const [heading = "", ...lines] = entry.content.text.split("\n");
  if (!HERMES_TERMINAL_RESULT_HEADINGS.has(heading.trim())) {
    return toolCall;
  }

  // Hermes writes `output`, then `exit_code`, then optional fields such as
  // `cwd` or `hint`. The output can itself contain lines shaped like fields,
  // so it runs to the last exit-code line rather than the next field.
  const exitCodeIndex = lines.findLastIndex((line) => HERMES_EXIT_CODE_FIELD.test(line));
  const exitCodeMatch =
    exitCodeIndex === -1 ? null : HERMES_EXIT_CODE_FIELD.exec(lines[exitCodeIndex]!);
  const exitCode = exitCodeMatch ? Number(exitCodeMatch[1]) : undefined;
  const outputIndex = lines.findIndex((line) => line.startsWith(HERMES_OUTPUT_FIELD));
  let stdout: string | undefined;
  if (outputIndex !== -1) {
    const nextFieldIndex = lines.findIndex(
      (line, index) => index > outputIndex && HERMES_RESULT_FIELD.test(line),
    );
    const outputEnd =
      exitCodeIndex > outputIndex
        ? exitCodeIndex
        : nextFieldIndex === -1
          ? lines.length
          : nextFieldIndex;
    stdout = [
      lines[outputIndex]!.slice(HERMES_OUTPUT_FIELD.length),
      ...lines.slice(outputIndex + 1, outputEnd),
    ]
      .join("\n")
      .trim();
  }

  const { content: _summary, ...data } = toolCall.data;
  return {
    ...toolCall,
    data: {
      ...data,
      rawOutput: {
        ...(stdout ? { stdout } : {}),
        ...(exitCode !== undefined ? { exitCode } : {}),
      },
    },
  };
}

/**
 * What Hermes's `redact_approval_display` writes in place of what runs: masked secrets (`***`,
 * `abc...wxyz`, `[REDACTED PRIVATE KEY]`, a guillemet-quoted `redacted` sentinel) and escapes of
 * hidden characters (`\r`, `\x1b`, a `\u` escape, a bracketed run count).
 */
const HERMES_DISPLAY_REWRITE = /[^\x20-\x7e\t\n]|\\[rxuU]|\*\*\*|\.\.\.|redacted/i;

/**
 * The command a Hermes command approval runs, when its request shows all of it. `rawInput` holds
 * Hermes's display copy, which can differ from what runs, and a description other than
 * `acp-command-approval`'s "shell command" names a risk Hermes found itself.
 */
function hermesPermissionCommand(
  request: EffectAcpSchema.RequestPermissionRequest,
): string | undefined {
  const rawInput = unknownRecord(request.toolCall.rawInput);
  const command = rawInput?.command;
  return rawInput?.description === "shell command" &&
    typeof command === "string" &&
    !HERMES_DISPLAY_REWRITE.test(command)
    ? command
    : undefined;
}

/** Hermes's permission cards; no tool call shares these ids. */
const HERMES_PERMISSION_CARD_ID = /^(?:edit-approval|perm-check)-\d+$/;
const HERMES_EDIT_DIFFS_KEPT = 64;

function soleDiff(
  content: ReadonlyArray<EffectAcpSchema.ToolCallContent> | null | undefined,
): Extract<EffectAcpSchema.ToolCallContent, { type: "diff"; path: string }> | undefined {
  const diffs = (content ?? []).filter((entry) => entry.type === "diff");
  const diff = diffs.length === 1 ? diffs[0] : undefined;
  return diff?.type === "diff" && "path" in diff ? diff : undefined;
}

/**
 * Hermes sends an edit's diff on its approval request (`edit-approval-N`), or on an unasked edit's
 * start (`acp-command-approval`); the write's completion replaces it with a status line. This keeps
 * the diff on the card, the approved one first, and drops the update closing the approval card.
 */
export function makeHermesEditApprovalCards() {
  const pendingByPath = new Map<string, EffectAcpSchema.ToolCallContent>();
  const startedByToolCallId = new Map<string, EffectAcpSchema.ToolCallContent>();
  const byToolCallId = new Map<string, EffectAcpSchema.ToolCallContent>();
  // One instance serves every session and subagent of a provider instance.
  const scoped = (sessionId: string, key: string) => `${sessionId}\0${key}`;
  const keep = (
    map: Map<string, EffectAcpSchema.ToolCallContent>,
    key: string,
    diff: EffectAcpSchema.ToolCallContent,
  ) => {
    map.delete(key);
    map.set(key, diff);
    if (map.size > HERMES_EDIT_DIFFS_KEPT) map.delete(map.keys().next().value!);
  };
  return {
    onPermissionRequest: (request: EffectAcpSchema.RequestPermissionRequest) => {
      const toolCall = request.toolCall;
      if (toolCall.kind !== "edit" || !HERMES_PERMISSION_CARD_ID.test(toolCall.toolCallId)) return;
      const diff = soleDiff(toolCall.content);
      if (diff === undefined) return;
      // `locations` carry the path as the model wrote it; the diff carries it resolved.
      const requestedPath = unknownRecord(unknownRecord(toolCall.rawInput)?.arguments)?.path;
      for (const path of new Set([diff.path, requestedPath])) {
        if (typeof path === "string" && path.length > 0)
          keep(pendingByPath, scoped(request.sessionId, path), diff);
      }
    },
    normalizeToolCall: (toolCall: AcpToolCallState, sessionId: string): AcpToolCallState => {
      if (toolCall.kind !== "edit") return toolCall;
      const toolCallKey = scoped(sessionId, toolCall.toolCallId);
      const settled = toolCall.status === "completed" || toolCall.status === "failed";
      if (!settled) {
        const started = soleDiff(
          toolCall.data.content as ReadonlyArray<EffectAcpSchema.ToolCallContent> | undefined,
        );
        if (started !== undefined) keep(startedByToolCallId, toolCallKey, started);
      }
      let diff = byToolCallId.get(toolCallKey);
      if (diff === undefined && settled) {
        const locations = toolCall.data.locations;
        const path =
          Array.isArray(locations) && locations.length === 1
            ? unknownRecord(locations[0])?.path
            : undefined;
        diff =
          (typeof path === "string" ? pendingByPath.get(scoped(sessionId, path)) : undefined) ??
          startedByToolCallId.get(toolCallKey);
        if (diff === undefined) return toolCall;
        for (const [key, pending] of pendingByPath) {
          if (pending === diff) pendingByPath.delete(key);
        }
        startedByToolCallId.delete(toolCallKey);
        keep(byToolCallId, toolCallKey, diff);
      }
      // A denied or failed write keeps Hermes's reason; it wrote nothing.
      return diff === undefined || toolCall.status !== "completed"
        ? toolCall
        : { ...toolCall, data: { ...toolCall.data, content: [diff] } };
    },
    ignoreSessionUpdate: (notification: EffectAcpSchema.SessionNotification) =>
      notification.update.sessionUpdate === "tool_call_update" &&
      HERMES_PERMISSION_CARD_ID.test(notification.update.toolCallId),
  };
}

/**
 * Hermes's `clarify` arrives twice: as a tool call titled `clarify: <question>`, and as the
 * `elicitation/create` form T3 shows as the question. This drops the tool call's updates.
 */
export function makeHermesClarifyCallFilter() {
  const clarifyCalls = new Set<string>();
  return (notification: EffectAcpSchema.SessionNotification): boolean => {
    const { update } = notification;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return false;
    }
    const key = `${notification.sessionId}\n${update.toolCallId}`;
    const title = typeof update.title === "string" ? update.title : "";
    if (title === "clarify" || title.startsWith("clarify: ")) clarifyCalls.add(key);
    else if (!clarifyCalls.has(key)) return false;
    if (update.status === "completed" || update.status === "failed") clarifyCalls.delete(key);
    return true;
  };
}

/**
 * Hermes's single-choice `clarify` form lists its choices in `enum` but takes any typed answer,
 * so the question keeps the custom answer the shared form parser refuses for an `enum`.
 */
export function extractHermesClarifyForm(request: EffectAcpSchema.CreateElicitationRequest) {
  if (request.mode !== "form" || !("requestedSchema" in request)) return undefined;
  const properties = unknownRecord(unknownRecord(request.requestedSchema)?.properties);
  const answer = unknownRecord(properties?.answer);
  const choices = Array.isArray(answer?.enum) ? answer.enum : [];
  if (
    Object.keys(properties ?? {}).length !== 1 ||
    answer?.type !== "string" ||
    choices.length === 0 ||
    !choices.every((choice): choice is string => typeof choice === "string" && choice !== "") ||
    new Set(choices).size !== choices.length
  ) {
    return undefined;
  }
  return {
    questions: [
      {
        id: "answer",
        header: "Question 1",
        question: request.message,
        options: choices.map((choice) => ({ label: choice, description: choice, value: choice })),
      },
    ],
    respond: (answers: ProviderUserInputAnswers): EffectAcpSchema.CreateElicitationResponse =>
      typeof answers.answer === "string" && answers.answer.trim() !== ""
        ? { action: "accept", content: { answer: answers.answer } }
        : { action: "cancel" },
  };
}

/** The heading and first value of each `- **field:** value` line of a Hermes result summary. */
function hermesResultSummary(
  toolCall: AcpToolCallState,
): { readonly heading: string; readonly fields: ReadonlyMap<string, string> } | undefined {
  if (toolCall.status !== "completed" && toolCall.status !== "failed") return undefined;
  const content = toolCall.data.content;
  if (!Array.isArray(content) || content.length !== 1) return undefined;
  const entry = content[0] as EffectAcpSchema.ToolCallContent;
  if (entry.type !== "content" || entry.content.type !== "text") return undefined;
  const [heading = "", ...lines] = entry.content.text.split("\n");
  const fields = new Map<string, string>();
  for (const line of lines) {
    const match = /^- \*\*([\w-]+):\*\* (.*)$/.exec(line);
    if (match !== null && !fields.has(match[1]!)) fields.set(match[1]!, match[2]!);
  }
  return { heading: heading.trim(), fields };
}

// `process_manage` statuses after which the process sends no completion wake.
const HERMES_PROCESS_ENDED_STATUSES = new Set([
  "exited",
  "killed",
  "already_exited",
  "not_found",
  "handed_off",
]);

/** Hermes accepts a full `proc_…` id, or any unique prefix with or without `proc_`. */
function resolveHermesProcessId(
  reference: string,
  runningTaskIds: ReadonlySet<string>,
): string | undefined {
  if (runningTaskIds.has(reference)) return reference;
  const prefix = reference.startsWith("proc_") ? reference : `proc_${reference}`;
  const matches = [...runningTaskIds].filter((taskId) => taskId.startsWith(prefix));
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Background processes `t3_background_wait` can hold a Hermes thread on, read from the agent's own
 * results: a background `terminal` start Hermes armed a completion wake for, keyed by the `proc_…`
 * id its result gives the agent, and a `process_manage` result that saw one end. Stock Hermes
 * reports no process lifecycle to ACP viewers; see `registerHermesProcessReports`.
 */
export function extractHermesAwaitableBackgroundTasks(
  toolCall: AcpToolCallState,
  runningTaskIds: ReadonlySet<string>,
): ReadonlyArray<{
  readonly taskId: string;
  readonly status: "running" | "ended";
  readonly description?: string;
}> {
  const summary = hermesResultSummary(toolCall);
  if (summary === undefined) return [];
  const sessionId = summary.fields.get("session_id");
  if (HERMES_TERMINAL_RESULT_HEADINGS.has(summary.heading)) {
    // Without a wake nothing would release a hold, so only notifying processes are awaitable.
    if (!sessionId?.startsWith("proc_") || summary.fields.get("notify_on_complete") !== "True") {
      return [];
    }
    return [
      {
        taskId: sessionId,
        status: "running",
        ...(toolCall.command === undefined ? {} : { description: toolCall.command }),
      },
    ];
  }
  if (summary.heading !== "process_manage result") return [];
  const status = summary.fields.get("status");
  if (status === undefined || !HERMES_PROCESS_ENDED_STATUSES.has(status)) return [];
  // `wait` results omit the id; the call's own arguments carry it.
  const rawInput = toolCall.data.rawInput;
  const argument =
    typeof rawInput === "object" && rawInput !== null ? Reflect.get(rawInput, "session_id") : null;
  const reference = typeof argument === "string" ? argument : sessionId;
  const taskId =
    reference === undefined ? undefined : resolveHermesProcessId(reference, runningTaskIds);
  return taskId === undefined ? [] : [{ taskId, status: "ended" }];
}

/** A background process a `terminal` call started, then its exit, keyed by the same `proc_…` id. */
const HermesProcessReport = Schema.Struct({
  sessionId: Schema.String,
  processId: Schema.String,
  command: Schema.String,
  status: Schema.Literals(["running", "exited"]),
  exitCode: Schema.optional(Schema.NullOr(Schema.Number)),
  reason: Schema.optional(Schema.String),
});

/** How a process ended, for an end Hermes wakes the agent for: not a kill, nor one it lost track of. */
function hermesProcessExit(report: typeof HermesProcessReport.Type) {
  if (report.reason === "killed" || report.reason === "lost") return {};
  const exitCode = report.exitCode ?? undefined;
  return exitCode === undefined
    ? { exit: { outcome: "unknown" as const } }
    : {
        exit: {
          outcome: exitCode === 0 ? ("completed" as const) : ("failed" as const),
          exitCode,
        },
      };
}

/**
 * With the `acp-background-processes` patch, Hermes reports every background process the gateway
 * lists for the session, so each stays listed until it ends, with or without a completion wake.
 */
export const registerHermesProcessReports = ({
  runtime,
  reportBackgroundTask,
}: Pick<AcpAdapterExtensionContext, "runtime" | "reportBackgroundTask">) =>
  runtime.handleExtNotification("_hermes/process", HermesProcessReport, (report) =>
    reportBackgroundTask({
      sessionId: report.sessionId,
      taskId: report.processId,
      status: report.status === "running" ? "running" : "ended",
      ...(report.command.trim() === "" ? {} : { description: report.command }),
      ...(report.status === "exited" ? hermesProcessExit(report) : {}),
    }),
  );

/** Hermes kills the processes it reported running for the session; each then reports its exit. */
export const stopHermesReportedProcesses = (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  sessionId: string,
) => runtime.notify("_hermes/process_stop", { sessionId });

const decodeHermesSubagentsStopped = Schema.decodeUnknownOption(
  Schema.Struct({ stopped: Schema.Boolean }),
);

/**
 * With the `acp-subagent-stop` patch, the gateway ends the session's background subagents and says
 * whether none still runs. Any other Hermes does not know the method, so nothing confirms it.
 */
export const stopHermesSubagents = (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  sessionId: string,
) =>
  runtime.request("_hermes/subagents_stop", { sessionId }).pipe(
    Effect.map((result) =>
      Option.exists(decodeHermesSubagentsStopped(result), ({ stopped }) => stopped),
    ),
    Effect.catchIf(
      (error) => error._tag === "AcpRequestError" && error.code === -32601,
      () => Effect.succeed(false),
    ),
  );

type HermesAcpRuntimeHermesSettings = Pick<HermesSettings, "binaryPath">;

export interface HermesAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "authMethodId" | "spawn"
> {
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly hermesSettings: HermesAcpRuntimeHermesSettings | null | undefined;
  readonly environment?: NodeJS.ProcessEnv;
  /**
   * `probe` launches outside a per-agent systemd scope: `session/new` may start the shared
   * Hermes gateway (setsid, idle-exit), and stopping a probe's scope would kill it mid-boot.
   */
  readonly launch?: "session" | "probe";
  /** Reports each ACP request as it starts, e.g. `initialize` then `session/new`. */
  readonly onRequestStarted?: (method: string) => Effect.Effect<void>;
}

export function buildHermesAcpSpawnInput(
  hermesSettings: HermesAcpRuntimeHermesSettings | null | undefined,
  cwd: string,
  environment?: NodeJS.ProcessEnv,
): AcpSessionRuntime.AcpSpawnInput {
  return {
    command: hermesSettings?.binaryPath || "hermes",
    args: ["acp"],
    cwd,
    ...(environment ? { env: environment } : {}),
  };
}

/**
 * A cold Hermes can spend ~50s on SQLite maintenance during `initialize` and then start its
 * gateway in `session/new`, so its handshake gets longer than the shared ACP startup bound.
 */
export const HERMES_ACP_READINESS_TIMEOUT_MS = 120_000;

export const makeHermesAcpRuntime = Effect.fn("HermesAcpSupport.makeHermesAcpRuntime")(function* (
  input: HermesAcpRuntimeInput,
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  Scope.Scope
> {
  const { launch, onRequestStarted, ...runtimeInput } = input;
  const requestLogger =
    onRequestStarted === undefined
      ? input.requestLogger
      : (event: AcpSessionRuntime.AcpSessionRequestLogEvent) =>
          Effect.andThen(
            event.status === "started" ? onRequestStarted(event.method) : Effect.void,
            input.requestLogger?.(event) ?? Effect.void,
          );
  const build = Layer.build(
    AcpSessionRuntime.layer({
      startupRequestTimeout: Duration.millis(
        resolveProviderProbeTimeoutMs(
          "hermes",
          HERMES_ACP_READINESS_TIMEOUT_MS,
          input.environment ?? process.env,
        ),
      ),
      ...runtimeInput,
      ...(requestLogger === undefined ? {} : { requestLogger }),
      spawn: buildHermesAcpSpawnInput(input.hermesSettings, input.cwd, input.environment),
      authMethodId: HERMES_AUTH_METHOD_ID,
    }).pipe(
      Layer.provide(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, input.childProcessSpawner),
      ),
    ),
  );
  const acpContext = yield* launch === "probe"
    ? build.pipe(Effect.provideService(AgentScope, AgentScope.defaultValue()))
    : build;
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
    Effect.provide(acpContext),
  );
});

export function resolveHermesAcpBaseModelId(model: string | null | undefined): string {
  const trimmed = model?.trim();
  const base = trimmed && trimmed.length > 0 ? trimmed : HERMES_FALLBACK_MODEL_ID;
  return normalizeModelSlug(base, HERMES_DRIVER_KIND) ?? HERMES_FALLBACK_MODEL_ID;
}

export function currentHermesModelIdFromSessionSetup(
  sessionSetupResult:
    | EffectAcpSchema.LoadSessionResponse
    | EffectAcpSchema.NewSessionResponse
    | EffectAcpSchema.ResumeSessionResponse,
): string | undefined {
  return sessionSetupResult.models?.currentModelId?.trim() || undefined;
}

export function applyHermesAcpModelSelection<E>(input: {
  readonly runtime: Pick<AcpSessionRuntime.AcpSessionRuntime["Service"], "setSessionModel">;
  readonly currentModelId: string | undefined;
  readonly requestedModelId: string | undefined;
  readonly mapError: (cause: EffectAcpErrors.AcpError) => E;
  /**
   * Re-send `session/set_model` even when unchanged: Hermes rebuilds the agent from `config.yaml`,
   * which is how reasoning effort reaches a running session. Session id and history survive.
   */
  readonly forceReapply?: boolean;
}): Effect.Effect<string | undefined, E> {
  // Hermes model ids are `provider:model`, so the bare placeholder is never one: asking for it
  // means "keep whatever the profile runs". A bare model naming the one already running (a
  // background run's thread records the bare model when its provider was a `custom` endpoint) is a
  // keep as well.
  const requestedModelId =
    input.requestedModelId === HERMES_FALLBACK_MODEL_ID ||
    (input.requestedModelId !== undefined &&
      !input.requestedModelId.includes(":") &&
      input.currentModelId?.endsWith(`:${input.requestedModelId}`))
      ? undefined
      : input.requestedModelId;
  const targetModelId = requestedModelId ?? input.currentModelId;
  const shouldSwitchModel =
    targetModelId !== undefined &&
    (targetModelId !== input.currentModelId || input.forceReapply === true);
  if (!shouldSwitchModel) {
    return Effect.succeed(input.currentModelId);
  }
  return input.runtime
    .setSessionModel(targetModelId)
    .pipe(Effect.mapError(input.mapError), Effect.as(targetModelId));
}

/**
 * The value to pass `setMode` for a posture and whether it makes Hermes ask more, or `undefined`
 * when Hermes already runs it or does not offer one that asks less. Hermes advertises both `modes` and an `edit_approval_policy` option, and `setMode`
 * writes the option, whose values are not the `modes` ids.
 */
export function hermesSessionModeChange(input: {
  readonly posture: HermesApprovalPosture;
  readonly configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
  readonly modeState: AcpSessionModeState | undefined;
}): { readonly modeId: string; readonly tightens: boolean } | undefined {
  const option = input.configOptions.find(
    (candidate) => candidate.category === "mode" && candidate.type === "select",
  );
  const key = option === undefined ? "modeId" : "policy";
  const current =
    option === undefined ? input.modeState?.currentModeId : String(option.currentValue);
  const target = HERMES_MODES[input.posture][key];
  if (current === undefined || current === target) return undefined;
  const offered =
    option === undefined
      ? input.modeState?.availableModes.some((candidate) => candidate.id === target) === true
      : collectSessionConfigOptionValues(option).includes(target);
  // A mode this does not know may ask less than any it does.
  const strictness = [HERMES_MODES.dontAsk, HERMES_MODES.acceptEdits, HERMES_MODES.ask].map(
    (mode) => mode[key] as string,
  );
  const tightens = Math.max(0, strictness.indexOf(current)) < strictness.indexOf(target);
  return offered || tightens ? { modeId: target, tightens } : undefined;
}

/**
 * The choices a Hermes permission request offers. Hermes drops "Allow for session" when the gate
 * re-asks every time (Smart-DENY overrides, protected writes). T3 answers `acceptForSession` with
 * the first `allow_always` option, so it is offered only when that one is Hermes's `allow_session`.
 */
export function hermesApprovalOptions(
  request: EffectAcpSchema.RequestPermissionRequest,
): ReadonlyArray<ProviderApprovalOption> {
  const has = (kind: EffectAcpSchema.PermissionOption["kind"]) =>
    request.options.some((option) => option.kind === kind && option.optionId.trim() !== "");
  return [
    { decision: "cancel", label: "Cancel" },
    ...(has("reject_once") ? [{ decision: "decline", label: "Deny" } as const] : []),
    ...(request.options.find((option) => option.kind === "allow_always")?.optionId ===
    "allow_session"
      ? [{ decision: "acceptForSession", label: "Allow for this session" } as const]
      : []),
    ...(has("allow_once") ? [{ decision: "accept", label: "Allow once" } as const] : []),
  ];
}

/**
 * Hermes answers `/compress` with its manual-compression summary ("Compressed: 12 → 5 messages",
 * "Approx request size: ~41,200 → ~9,800 tokens"). A no-op, refused or aborted run removed nothing.
 */
export function readHermesCompressReply(text: string): {
  readonly compacted: boolean;
  readonly beforeTokenCount?: number;
  readonly afterTokenCount?: number;
} {
  if (/^(?:No changes from compression|Compression refused|Compression aborted)\b/mu.test(text)) {
    return { compacted: false };
  }
  const tokens = /^Approx request size: ~([\d,]+) → ~([\d,]+) tokens/mu.exec(text);
  const count = (value: string) => Number(value.replaceAll(",", ""));
  return tokens === null
    ? { compacted: true }
    : { compacted: true, beforeTokenCount: count(tokens[1]!), afterTokenCount: count(tokens[2]!) };
}

const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);

/** `hermes acp` answers a failed prompt with `Internal error` and puts its own reason in `data.details`. */
function hermesPromptErrorDetails(cause: unknown): string | undefined {
  if (!isAcpRequestError(cause)) return undefined;
  const details = (cause.data as { readonly details?: unknown } | null | undefined)?.details;
  return typeof details === "string" && details.trim() !== "" ? details.trim() : undefined;
}

/**
 * An update of a gateway turn this editor did not submit, such as a wake run ahead of a queued
 * prompt. The `acp-unprompted-turns` patch stamps it; an unpatched Hermes never does.
 */
export function isHermesUnpromptedTurnUpdate(
  notification: EffectAcpSchema.SessionNotification,
): boolean {
  const hermes = notification._meta?.["hermes"];
  return (
    typeof hermes === "object" && hermes !== null && Reflect.get(hermes, "unprompted") === true
  );
}

/** A replayed ask the model refused: Hermes keeps it on screen but drops it from the context. */
export function isHermesRefusedAsk(notification: EffectAcpSchema.SessionNotification): boolean {
  const { update } = notification;
  const hermes = "_meta" in update ? update._meta?.["hermes"] : undefined;
  return (
    typeof hermes === "object" && hermes !== null && Reflect.get(hermes, "contentRefused") === true
  );
}

/**
 * The gateway restarted or dropped the connection under a turn: Hermes fences that turn as
 * `unknown` and will not say how it ended. The attached `hermes acp` only re-reads the fence
 * after it has queued the next prompt behind it, so that process is replaced first.
 */
export function isHermesGatewayTurnLoss(cause: unknown): boolean {
  const details = hermesPromptErrorDetails(cause);
  return (
    details !== undefined &&
    (details.startsWith("Gateway disconnected;") ||
      details.startsWith("unknown_execution:") ||
      details === "session_replay_gap")
  );
}

/** Why a turn failed, from the `acp-turn-failure` patch. Stock Hermes says only `admitted_turn_failed`. */
const HermesTurnFailure = Schema.Struct({
  kind: Schema.String,
  httpStatus: Schema.optionalKey(Schema.Int),
  resetsAt: Schema.optionalKey(Schema.String),
  provider: Schema.optionalKey(Schema.String),
});
const decodeHermesTurnFailure = Schema.decodeUnknownOption(
  Schema.Struct({ hermes: Schema.Struct({ failure: HermesTurnFailure }) }),
);

const HERMES_TURN_FAILED = "admitted_turn_failed";

function describeHermesTurnFailure(failure: typeof HermesTurnFailure.Type): {
  readonly class: OrchestrationV2ProviderFailure["class"];
  readonly message: string;
} {
  const { kind, httpStatus, resetsAt } = failure;
  const provider = failure.provider?.replace(/^custom(?::|$)/u, "").trim() || "The model provider";
  const http = httpStatus === undefined ? "" : ` (HTTP ${httpStatus})`;
  const usageLimit = {
    class: "usage_limit",
    message: `${provider} refused Hermes's request because a usage or rate limit was reached${http}.`,
  } as const;
  switch (kind) {
    case "rate_limit":
    case "usage_window":
    case "free_plan_limit":
    case "free_tier_rate_limited":
      return usageLimit;
    // The aggregator's own upstream is throttled, which is no limit of the user's unless it names a reset.
    case "upstream_rate_limit":
      return resetsAt === undefined
        ? {
            class: "provider_error",
            message: `The model's upstream provider is rate-limiting requests${http}. Try again shortly, or pick another model.`,
          }
        : usageLimit;
    // Even with a retry header, a hard cap needs a top-up. Hermes reports a resettable plan window apart.
    case "billing":
      return {
        class: "provider_error",
        message: `${provider} refused Hermes's request because the account is out of credits or quota${http}. Check its plan and billing.`,
      };
    case "auth":
    case "auth_permanent":
    case "claude_code_refresh_blocked":
      return {
        class: "permission_error",
        message: `${provider} rejected Hermes's sign-in or API key${http}. Fix it in Hermes, then retry the turn.`,
      };
    case "timeout":
    case "stream_drop":
      return {
        class: "transport_error",
        message: `Hermes lost its connection to the model provider, or got no answer in time${http}. Check the network, then retry the turn.`,
      };
    case "ssl_cert_verification":
      return {
        class: "transport_error",
        message: "Hermes could not verify the model provider's security certificate.",
      };
    case "context_overflow":
    case "payload_too_large":
      return {
        class: "provider_error",
        message: `This conversation is too long for the model${http}. Compact the thread, or continue in a new one.`,
      };
    case "overloaded":
      return {
        class: "provider_error",
        message: `${provider} is overloaded${http}. Try again shortly.`,
      };
    default:
      return {
        class: "provider_error",
        message: `Hermes could not finish this turn: ${kind.replaceAll("_", " ")}${http}.`,
      };
  }
}

export function hermesPromptFailure(cause: unknown): OrchestrationV2ProviderFailure {
  const reported = isAcpRequestError(cause) ? decodeHermesTurnFailure(cause.data) : Option.none();
  if (Option.isSome(reported)) {
    const { failure } = reported.value.hermes;
    const described = describeHermesTurnFailure(failure);
    return makeProviderFailure({
      cause,
      ...described,
      code:
        described.class === "usage_limit" && failure.httpStatus !== undefined
          ? `api_error_${failure.httpStatus}`
          : failure.kind,
      resetAt: failure.resetsAt ?? null,
    });
  }
  const details = hermesPromptErrorDetails(cause);
  return makeProviderFailure({
    cause,
    message: isHermesGatewayTurnLoss(cause)
      ? "The Hermes gateway restarted before this turn finished, so Hermes cannot tell whether it completed. The conversation is kept; send a message to continue."
      : details === HERMES_TURN_FAILED
        ? "Hermes could not finish this turn. Its reply above says why, if it knows."
        : details === undefined
          ? undefined
          : `Hermes: ${details}`,
    ...(isAcpRequestError(cause) ? { code: String(cause.code) } : {}),
    class: "provider_error",
  });
}

/**
 * How stock Hermes words a spent limit in the failed turn's reply. Its rate-limit sentence alone also
 * covers a throttled upstream model, and spent credits can name a reset too, so both must be there.
 * That reset is a rounded duration or a local clock time, so no reset time is read from it.
 */
const HERMES_STOCK_USAGE_LIMIT =
  /(?:^|\n\n)[^\n]{1,120} (?:rate-limited every one of \d+ attempts|is rate-limiting requests right now) — (?:its usage limit resets in |[^\n]+\n\nProvider said: [\s\S]*\n\nLimit resets at \d{2}:\d{2} \(in (?:\d+h )?\d+m\)\.)/u;

/**
 * CLIProxyAPI answers 503 once every account is spent, which Hermes, patched or not, reads as an
 * overloaded provider. Only the upstream's own usage-limit code tells the two apart.
 */
const HERMES_PROXY_ACCOUNTS_SPENT =
  /\n\nProvider said: HTTP 503: auth_unavailable: no auth available \([^\n]*\blast upstream error: usage_limit_reached\b/u;

/**
 * Reports a usage limit that Hermes explains only in the failed turn's reply, without a reset time.
 */
export function readHermesLimitReply(
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
): AcpSessionRuntime.AcpSessionRuntime["Service"] {
  let lastText = "";
  const explainedLimit = (error: unknown): typeof HermesTurnFailure.Type | undefined => {
    if (hermesPromptErrorDetails(error) !== HERMES_TURN_FAILED) return undefined;
    const reported = isAcpRequestError(error)
      ? Option.getOrUndefined(decodeHermesTurnFailure(error.data))?.hermes.failure
      : undefined;
    if (
      (reported === undefined || reported.kind === "overloaded") &&
      HERMES_PROXY_ACCOUNTS_SPENT.test(lastText)
    ) {
      return { ...reported, kind: "rate_limit", httpStatus: 503 };
    }
    return reported === undefined && HERMES_STOCK_USAGE_LIMIT.test(lastText)
      ? { kind: "rate_limit" }
      : undefined;
  };
  return {
    ...runtime,
    handleSessionUpdate: (handler) =>
      runtime.handleSessionUpdate((notification) => {
        const { update } = notification;
        // The gateway sends a failed turn's explanation whole, as the reply's last chunk.
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          lastText = update.content.text;
        }
        return handler(notification);
      }),
    prompt: (payload, options) =>
      Effect.suspend(() => {
        lastText = "";
        return runtime.prompt(payload, options);
      }).pipe(
        Effect.mapError((error) => {
          const failure = explainedLimit(error);
          return failure === undefined || !isAcpRequestError(error)
            ? error
            : new EffectAcpErrors.AcpRequestError({
                ...error,
                data: { details: HERMES_TURN_FAILED, hermes: { failure } },
                cause: error,
              });
        }),
      ),
  };
}

const HERMES_DISCARD_COMMAND = /`\/discard ([^`\s]+)`/g;
const HERMES_DISCARD_REPLY = /^(?:Discarded the lost turn|No unknown \(lost\) admission)/;
/** Hermes's notice naming `/discard` when it re-attaches a session with a lost turn; T3 sends it. */
const HERMES_LOST_TURN_NOTICE = /^do not resend accepted input; a turn in this session was lost/;
const HERMES_TURN_OUTPUT = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
]);

const HERMES_STOP_NOTICE =
  /^(?:Operation interrupted\b|Stopped (?:before this turn started|waiting for another Hermes process on this session)\. Your message was not processed\.$)/u;

const HERMES_REPLAY_GAP_MARKER = "\n[output resumed]\n";
const HERMES_PROJECTED_CODE_REASONING = /^💭 \*\*[^\n*]+\*\*\n```\n([\s\S]*?)\n```\n\n([\s\S]+)$/u;
const HERMES_PROJECTED_BLOCKQUOTE_REASONING =
  /^> 💭 \*\*[^\n*]+\*\*\n((?:>(?: [^\n]*)?)(?:\n>(?: [^\n]*)?)*)\n\n([\s\S]+)$/u;
const HERMES_PROJECTED_SUBTEXT_REASONING =
  /^-# 💭 [^\n]+\n((?:-#(?: [^\n]*)?)(?:\n-#(?: [^\n]*)?)*)\n\n([\s\S]+)$/u;
const HERMES_MAX_TRACKED_SEGMENTS = 16;

function unquotePrefixedLines(text: string, prefix: string): string {
  const spaced = `${prefix} `;
  return text
    .split("\n")
    .map((line) =>
      line.startsWith(spaced) ? line.slice(spaced.length) : line === prefix ? "" : line,
    )
    .join("\n");
}

/**
 * Parses the messaging-platform reasoning block Hermes's gateway prepends to an ACP reply when
 * `display.show_reasoning` is enabled without the `acp-reasoning-once` patch.
 */
function parseHermesProjectedReasoningBlock(
  text: string,
): { readonly reasoning: string; readonly response: string } | undefined {
  if (text.startsWith("💭 **")) {
    const match = HERMES_PROJECTED_CODE_REASONING.exec(text);
    if (match === null) return undefined;
    return {
      reasoning: match[1]!.replaceAll("\\`\\`\\`", "```"),
      response: match[2]!,
    };
  }
  if (text.startsWith("> 💭 **")) {
    const match = HERMES_PROJECTED_BLOCKQUOTE_REASONING.exec(text);
    if (match === null) return undefined;
    return {
      reasoning: unquotePrefixedLines(match[1]!, ">"),
      response: match[2]!,
    };
  }
  if (text.startsWith("-# 💭 ")) {
    const match = HERMES_PROJECTED_SUBTEXT_REASONING.exec(text);
    if (match === null) return undefined;
    return {
      reasoning: unquotePrefixedLines(match[1]!, "-#"),
      response: match[2]!,
    };
  }
  return undefined;
}

function unseenReplySuffix(streamed: string, response: string): string | undefined {
  if (response.startsWith(streamed)) return response.slice(streamed.length);
  const trimmedStreamed = streamed.trim();
  if (trimmedStreamed.length === 0) return response;
  if (response.trim() === trimmedStreamed) return "";
  const trimmedEnd = streamed.trimEnd();
  if (trimmedEnd.length > 0 && response.startsWith(trimmedEnd)) {
    return response.slice(trimmedEnd.length);
  }
  const trimmedStart = streamed.trimStart();
  if (trimmedStart.length > 0 && response.startsWith(trimmedStart)) {
    return response.slice(trimmedStart.length);
  }
  if (response.startsWith(trimmedStreamed)) {
    return response.slice(trimmedStreamed.length);
  }
  return undefined;
}

interface HermesReasoningDedupeState {
  messageId: string | null | undefined;
  streamed: string;
  previousSegments: Array<string>;
  sawThought: boolean;
}

/**
 * Stock Hermes with `display.show_reasoning` enabled prepends a `💭 **Reasoning:**` block to the
 * settled reply even though ACP already streams `reasoning.delta` as `agent_thought_chunk`. Because
 * the prefixed final no longer starts with what streamed, `acp_adapter` appends the block and a
 * second copy of the reply. Strip the projected block and deduplicate any already-streamed reply.
 */
export function stripHermesProjectedReasoning(
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
): AcpSessionRuntime.AcpSessionRuntime["Service"] {
  const sessions = new Map<string, HermesReasoningDedupeState>();
  const keyFor = (notification: EffectAcpSchema.SessionNotification) =>
    `${notification.sessionId}\0${isHermesUnpromptedTurnUpdate(notification) ? "u" : "p"}`;
  const stateFor = (key: string): HermesReasoningDedupeState => {
    let state = sessions.get(key);
    if (state === undefined) {
      state = { messageId: undefined, streamed: "", previousSegments: [], sawThought: false };
      sessions.set(key, state);
    }
    return state;
  };
  const closeSegment = (state: HermesReasoningDedupeState) => {
    const trimmed = state.streamed.trim();
    if (trimmed.length > 0) {
      state.previousSegments.push(trimmed);
      if (state.previousSegments.length > HERMES_MAX_TRACKED_SEGMENTS) {
        state.previousSegments.shift();
      }
    }
    state.streamed = "";
  };

  return {
    ...runtime,
    handleSessionUpdate: (handler) =>
      runtime.handleSessionUpdate((notification) => {
        const update = notification.update;
        const sessionKey = keyFor(notification);
        if (
          update.sessionUpdate === "user_message_chunk" ||
          update.sessionUpdate === "user_message"
        ) {
          sessions.delete(sessionKey);
          return handler(notification);
        }
        if (update.sessionUpdate === "tool_call") {
          const state = sessions.get(sessionKey);
          if (state !== undefined) {
            closeSegment(state);
            state.messageId = undefined;
          }
          return handler(notification);
        }
        if (
          update.sessionUpdate === "agent_thought_chunk" ||
          update.sessionUpdate === "agent_thought"
        ) {
          stateFor(sessionKey).sawThought = true;
          return handler(notification);
        }
        if (update.sessionUpdate !== "agent_message_chunk" || update.content.type !== "text") {
          return handler(notification);
        }

        const state = stateFor(sessionKey);
        const messageId = update.messageId;
        if (
          messageId !== undefined &&
          state.messageId !== undefined &&
          messageId !== state.messageId
        ) {
          closeSegment(state);
        }
        state.messageId = messageId;

        const text = update.content.text;
        const prefix = text.startsWith(HERMES_REPLAY_GAP_MARKER)
          ? HERMES_REPLAY_GAP_MARKER
          : text.startsWith("\n\n")
            ? "\n\n"
            : "";
        const parsed = parseHermesProjectedReasoningBlock(text.slice(prefix.length));
        if (parsed === undefined) {
          state.streamed += text;
          return handler(notification);
        }

        const hadThought = state.sawThought;
        const streamed = state.streamed;
        const previousSegments = state.previousSegments;
        // A projected reasoning block only arrives on `message.complete` (end of turn); clear turn state
        // so a later unprompted background turn cannot match this turn's segments.
        sessions.delete(sessionKey);

        const emitThoughtIfMissing =
          !hadThought && parsed.reasoning.trim().length > 0
            ? handler({
                ...notification,
                update: {
                  ...update,
                  sessionUpdate: "agent_thought_chunk",
                  content: { ...update.content, text: parsed.reasoning },
                },
              })
            : Effect.void;

        if (streamed.length > 0) {
          const suffix = unseenReplySuffix(streamed, parsed.response);
          const nextText = suffix === undefined ? `${prefix}${parsed.response}` : suffix;
          if (nextText.length === 0) return emitThoughtIfMissing;
          return emitThoughtIfMissing.pipe(
            Effect.andThen(
              handler({
                ...notification,
                update: { ...update, content: { ...update.content, text: nextText } },
              }),
            ),
          );
        }

        if (
          prefix !== HERMES_REPLAY_GAP_MARKER &&
          previousSegments.includes(parsed.response.trim())
        ) {
          return emitThoughtIfMissing;
        }
        const nextText =
          prefix === HERMES_REPLAY_GAP_MARKER ? `${prefix}${parsed.response}` : parsed.response;
        return emitThoughtIfMissing.pipe(
          Effect.andThen(
            handler({
              ...notification,
              update: { ...update, content: { ...update.content, text: nextText } },
            }),
          ),
        );
      }),
    prompt: (payload, options) =>
      Effect.suspend(() => {
        sessions.clear();
        return runtime.prompt(payload, options);
      }).pipe(Effect.ensuring(Effect.sync(() => sessions.clear()))),
  };
}

/**
 * Hermes answers a Stop with a status line as reply text, which its gateway calls cancellation
 * metadata but filters only in part. T3 already shows the stop, so it drops them until the next prompt.
 */
export function hideHermesStopNotices(
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
): AcpSessionRuntime.AcpSessionRuntime["Service"] {
  let stopped = false;
  return {
    ...runtime,
    handleSessionUpdate: (handler) =>
      runtime.handleSessionUpdate((notification) => {
        const update = notification.update;
        return stopped &&
          update.sessionUpdate === "agent_message_chunk" &&
          update.content.type === "text" &&
          HERMES_STOP_NOTICE.test(update.content.text.trim())
          ? Effect.void
          : handler(notification);
      }),
    prompt: (payload, options) =>
      Effect.suspend(() => {
        stopped = false;
        return runtime.prompt(payload, options);
      }),
    cancel: Effect.suspend(() => {
      stopped = true;
      return runtime.cancel;
    }),
  };
}

/** How Hermes refused a prompt because a turn lost in a gateway restart blocks the session. */
function lostTurnRefusal(
  cause: unknown,
): { readonly submitted: boolean; readonly lostAdmissionIds: ReadonlyArray<string> } | undefined {
  const details = hermesPromptErrorDetails(cause);
  if (!details?.startsWith("unknown_execution:")) return undefined;
  const lostAdmissionIds = Array.from(
    details.matchAll(HERMES_DISCARD_COMMAND),
    (match) => match[1]!,
  );
  if (lostAdmissionIds.length === 0) return undefined;
  if (details.includes("(nothing was submitted)")) return { submitted: false, lostAdmissionIds };
  if (details.includes("(your input is accepted and kept)"))
    return { submitted: true, lostAdmissionIds };
  return undefined;
}

// The gateway's turn is outside T3's clock; a TestClock sleep would wait for an advance that never comes.
const wallClock = Clock.Clock.defaultValue();

/**
 * Hermes refuses `/compress` and other idle-only commands with `session_busy` while the gateway
 * finishes a turn of its own, such as a background job's wake, whose end ACP never reports. The
 * refusal admitted nothing, so the prompt is resent each `resendAfter` until the gateway is idle
 * or the turn is stopped. Only a live gateway answers `session_busy`, so this needs no cap.
 */
export function resendHermesPromptsRefusedBusy(
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  resendAfter: Duration.Input = "1 second",
): AcpSessionRuntime.AcpSessionRuntime["Service"] {
  let cancels = 0;
  const send = (
    payload: Parameters<typeof runtime.prompt>[0],
    options: Parameters<typeof runtime.prompt>[1],
    cancelsAtSend: number,
  ): ReturnType<typeof runtime.prompt> =>
    runtime.prompt(payload, options).pipe(
      Effect.catchIf(
        (error) => cancels === cancelsAtSend && hermesPromptErrorDetails(error) === "session_busy",
        (error) =>
          Effect.sleep(resendAfter).pipe(
            Effect.provideService(Clock.Clock, wallClock),
            Effect.andThen(
              Effect.suspend(() =>
                cancels === cancelsAtSend
                  ? send(payload, options, cancelsAtSend)
                  : Effect.fail(error),
              ),
            ),
          ),
      ),
    );
  return {
    ...runtime,
    cancel: Effect.suspend(() => {
      cancels += 1;
      return runtime.cancel;
    }),
    prompt: (payload, options) => Effect.suspend(() => send(payload, options, cancels)),
  };
}

/**
 * A lost turn blocks its Hermes session until `/discard <admission>`; the user's next message is
 * that acknowledgement. Refused unsubmitted, the prompt is resent after the discard. Queued behind
 * the lost turn (Hermes without `acp-lost-turn-refusal`), the discard runs it, so it is never
 * resent. Output during the prompt means its own running turn was the one lost.
 */
export function discardLostHermesTurnsOnPrompt(
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
): AcpSessionRuntime.AcpSessionRuntime["Service"] {
  let pendingDiscardReplies = 0;
  let promptOutput = false;
  // A Stop ends the recovery: nothing more is sent, and the next message starts it again.
  let cancels = 0;
  const stopped = Effect.succeed({ stopReason: "cancelled" as const });
  const discard = (admissionIds: ReadonlyArray<string>, isStopped: () => boolean) =>
    Effect.forEach(
      admissionIds,
      (admissionId) =>
        Effect.suspend(() => {
          if (isStopped()) return Effect.void;
          pendingDiscardReplies += 1;
          return runtime.prompt({ prompt: [{ type: "text", text: `/discard ${admissionId}` }] });
        }),
      { discard: true },
    );
  return {
    ...runtime,
    cancel: Effect.suspend(() => {
      cancels += 1;
      return runtime.cancel;
    }),
    handleSessionUpdate: (handler) =>
      runtime.handleSessionUpdate((notification) => {
        const update = notification.update;
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          if (HERMES_LOST_TURN_NOTICE.test(update.content.text)) return Effect.void;
          if (pendingDiscardReplies > 0 && HERMES_DISCARD_REPLY.test(update.content.text)) {
            pendingDiscardReplies -= 1;
            return Effect.void;
          }
        }
        if (HERMES_TURN_OUTPUT.has(update.sessionUpdate)) promptOutput = true;
        return handler(notification);
      }),
    prompt: (payload, options) =>
      Effect.suspend(() => {
        promptOutput = false;
        const cancelsAtSend = cancels;
        const isStopped = () => cancels !== cancelsAtSend;
        return runtime.prompt(payload, options).pipe(
          Effect.catchIf(
            (error) => {
              const refusal = lostTurnRefusal(error);
              return refusal !== undefined && (!refusal.submitted || !promptOutput);
            },
            (error) => {
              const refusal = lostTurnRefusal(error)!;
              return discard(refusal.lostAdmissionIds, isStopped).pipe(
                Effect.andThen(
                  Effect.suspend(() => {
                    if (isStopped()) return stopped;
                    return refusal.submitted
                      ? Effect.succeed({ stopReason: "end_turn" as const })
                      : runtime.prompt(payload, options);
                  }),
                ),
              );
            },
          ),
        );
      }),
  };
}

const HERMES_STEER_METHOD = "_hermes/steer";
const decodeHermesSteerCapability = Schema.decodeUnknownOption(
  Schema.Struct({ hermes: Schema.Struct({ steer: Schema.Literal(true) }) }),
);
const decodeHermesSteerResult = Schema.decodeUnknownOption(
  Schema.Struct({ steered: Schema.Boolean }),
);

/**
 * `hermes acp` with the `acp-active-steering` patch steers the running turn through
 * `_hermes/steer`: Hermes answers whether that turn took the text, and a turn reads every steer
 * it took before it ends, so there is no delivery report to wait for.
 */
export const hermesSteering = {
  supported: (
    initializeResult: AcpSessionRuntime.AcpSessionRuntimeStartResult["initializeResult"],
  ) => Option.isSome(decodeHermesSteerCapability(initializeResult.agentCapabilities?._meta)),
  send: (
    runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    sessionId: string,
    text: string,
  ) =>
    runtime.request(HERMES_STEER_METHOD, { sessionId, text }).pipe(
      Effect.flatMap((result) =>
        Option.match(decodeHermesSteerResult(result), {
          onSome: ({ steered }) => Effect.succeed(steered ? undefined : null),
          onNone: () =>
            Effect.fail(
              new EffectAcpErrors.AcpRequestError({
                code: -32603,
                errorMessage: "Hermes did not say whether it took the steering message.",
                method: HERMES_STEER_METHOD,
                data: result,
              }),
            ),
        }),
      ),
    ),
};
