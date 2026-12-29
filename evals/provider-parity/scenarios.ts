/**
 * Which replay scenarios count toward Hermes parity. Every registry scenario with a Claude or Codex
 * variant must appear here. A `twin` scores 0 until its Hermes-worded twin (reusing the reference
 * assertion) exists; `na` is excluded with its reason.
 */

export const FACETS = [
  "turns",
  "tools",
  "approvals",
  "control",
  "planning",
  "subagents",
  "background",
  "context",
  "threads",
] as const;
export type Facet = (typeof FACETS)[number];

export type Applicability =
  | { readonly kind: "applicable" }
  | { readonly kind: "twin"; readonly reason: string; readonly twin?: string }
  | { readonly kind: "na"; readonly reason: string };

export interface ParityScenario {
  readonly name: string;
  readonly facet: Facet;
  readonly hermes: Applicability;
  /** Capability paths (`group.flag`) a passing run demonstrates. */
  readonly exercises?: ReadonlyArray<string>;
  /** Why a live run cannot reach what it tests, so `--live` skips it unless `--scenario` names it. */
  readonly replayOnly?: string;
}

const applicable = { kind: "applicable" } as const;
const twin = (reason: string, twinName?: string): Applicability => ({
  kind: "twin",
  reason,
  ...(twinName === undefined ? {} : { twin: twinName }),
});
const na = (reason: string): Applicability => ({ kind: "na", reason });

const CLAUDE_AGENT_TOOLS = "The prompt drives Claude's Agent/TaskStop/SendMessage tools.";
const CLAUDE_BASH_BACKGROUND =
  "The prompt drives Claude's Bash run_in_background; the Hermes twin starts the command with terminal (background, notify).";
const CLAUDE_COMPACT =
  "The prompt sends Claude's /compact; Hermes compacts with /compress, and its peer turn and wake are a notify background job's own turn.";

export const PARITY_SCENARIOS: ReadonlyArray<ParityScenario> = [
  // Turn loop
  {
    name: "simple",
    facet: "turns",
    hermes: applicable,
    exercises: ["turns.emitsTurnCompleted", "streaming.streamsAssistantText"],
  },
  { name: "multi_turn", facet: "turns", hermes: applicable },
  {
    name: "multi_turn_restart",
    facet: "turns",
    hermes: na(
      "The restart is the Claude recorder's per-turn SDK query mode; for any other provider the input is multi_turn.",
    ),
  },
  { name: "claude_idle_resume", facet: "turns", hermes: applicable },
  {
    name: "claude_result_is_error",
    facet: "turns",
    hermes: na("Replays a Claude SDK auth-error result frame."),
  },
  // The prompt is `simple`'s; only the reported failure class is under test.
  {
    name: "usage_limit",
    facet: "turns",
    hermes: applicable,
    replayOnly: "Needs an account that is out of usage.",
  },
  {
    name: "codex_model_reroute",
    facet: "turns",
    hermes: na("Replays Codex's server-side model reroute notice."),
  },

  // Tools and their output
  { name: "tool_call_read_only", facet: "tools", hermes: applicable },
  {
    name: "command_output_streaming",
    facet: "tools",
    hermes: applicable,
    exercises: ["streaming.streamsToolOutput", "tools.emitsToolOutput"],
  },
  { name: "web_search", facet: "tools", hermes: applicable },
  {
    name: "claude_local_bash_task",
    facet: "tools",
    hermes: na(
      "Covers Claude SDK local_bash task frames not becoming subagents; the assertion pins Claude's recorded command and replies.",
    ),
  },
  {
    name: "claude_mcp_tool_presentation",
    facet: "tools",
    hermes: na("Needs a Firecrawl MCP server configured for the agent."),
  },
  {
    name: "claude_send_user_message",
    facet: "tools",
    hermes: na("Covers Claude's SendUserMessage tool."),
  },

  // Approvals and permission modes
  {
    name: "tool_call_read_only_on_request",
    facet: "approvals",
    hermes: applicable,
    exercises: ["approvals.supportsCommandApproval", "approvals.supportsFileChangeApproval"],
  },
  { name: "tool_call_workspace_never", facet: "approvals", hermes: applicable },
  { name: "tool_call_restricted_granular", facet: "approvals", hermes: applicable },
  {
    name: "tool_call_denied_write",
    facet: "approvals",
    hermes: twin("The prompt names Claude's Write tool.", "hermes_tool_call_denied_write"),
  },
  {
    name: "claude_auto_mode",
    facet: "approvals",
    hermes: twin(
      "The prompt names Claude's Write tool. Hermes uses write_file in dont_ask mode under Auto.",
      "hermes_auto_mode",
    ),
  },
  {
    name: "claude_auto_mode_blocked",
    facet: "approvals",
    hermes: na(
      "Covers Claude Code's own auto mode refusing calls; under Auto, T3 allows every Hermes request itself.",
    ),
  },
  {
    name: "claude_auto_mode_unavailable",
    facet: "approvals",
    hermes: na("Covers Claude's own project setting that turns its auto mode off."),
  },

  // Interrupt, steer, queue
  {
    name: "turn_interrupt",
    facet: "control",
    hermes: applicable,
    exercises: ["turns.supportsInterrupt"],
  },
  // Not provider-bound: this and the restart below share an assertion on the stopped command row,
  // which every provider's fixture passes.
  {
    name: "turn_interrupt_mid_tool",
    facet: "control",
    hermes: applicable,
    exercises: ["turns.supportsInterrupt"],
  },
  { name: "turn_interrupt_restart", facet: "control", hermes: applicable },
  // Not provider-bound: Claude, Codex and Hermes share the active-steering assertion; the provider
  // identity and Hermes's `_hermes/steer` wire are each variant's assertProviderDetails.
  {
    name: "message_steering",
    facet: "control",
    hermes: applicable,
    exercises: ["turns.supportsActiveSteering"],
  },
  {
    name: "queued_turn",
    facet: "control",
    hermes: applicable,
    exercises: ["turns.supportsQueuedMessages"],
  },
  { name: "queued_cancelled_while_active", facet: "control", hermes: applicable },

  // Plans, todos, questions
  {
    name: "todo_list",
    facet: "planning",
    hermes: twin(
      "The prompt names Codex's update_plan tool; Hermes tracks todos with its todo tool.",
      "hermes_todo_list",
    ),
    exercises: ["planning.emitsTodoList"],
  },
  {
    name: "plan_questions",
    facet: "planning",
    hermes: twin(
      "The prompt names Codex's request_user_input tool; Hermes asks with clarify, which its ACP sessions offer once the acp-editor-clarify patch is applied.",
      "hermes_plan_questions",
    ),
    exercises: ["planning.supportsStructuredQuestions"],
  },
  {
    name: "proposed_plan",
    facet: "planning",
    hermes: applicable,
    exercises: ["planning.emitsProposedPlan"],
  },

  // Subagents
  {
    name: "subagent",
    facet: "subagents",
    // Not provider-bound: Claude's and Codex's prompts, ids and provider threads are in their details.
    hermes: applicable,
    exercises: ["subagents.supportsSubagents", "subagents.emitsSubagentLifecycle"],
  },
  { name: "subagent_continue", facet: "subagents", hermes: applicable },
  // Not provider-bound: Codex's agent-path title, provider thread and token counts are in its details.
  { name: "subagent_v2", facet: "subagents", hermes: applicable },
  {
    name: "subagent_v2_approval",
    facet: "subagents",
    hermes: applicable,
    exercises: ["approvals.approvalsCanOriginateFromSubagents"],
  },
  // Not provider-bound: Codex's agent-path titles and provider threads are in its details.
  { name: "subagent_v2_nested", facet: "subagents", hermes: applicable },
  { name: "subagent_v2_nested_approval", facet: "subagents", hermes: applicable },
  {
    name: "claude_nested_subagent_model",
    facet: "subagents",
    hermes: {
      kind: "twin",
      reason:
        "The prompt drives Claude's Agent tool. The Hermes twin names the outer task's model with delegate_task's per-task model (the subagent-model patch), and the outer subagent launches its own (the subagents-in-the-turn patch).",
      twin: "hermes_nested_subagent_model",
    },
  },

  // Background work that outlives the turn
  {
    name: "claude_background_task_after_root",
    facet: "background",
    hermes: {
      kind: "twin",
      reason: CLAUDE_BASH_BACKGROUND,
      twin: "hermes_background_task_after_root",
    },
  },
  {
    name: "claude_background_task_wake",
    facet: "background",
    hermes: { kind: "twin", reason: CLAUDE_BASH_BACKGROUND, twin: "hermes_background_task_wake" },
  },
  {
    name: "claude_background_task_interrupt",
    facet: "background",
    hermes: {
      kind: "twin",
      reason: CLAUDE_BASH_BACKGROUND,
      twin: "hermes_background_task_interrupt",
    },
  },
  {
    name: "claude_background_subagent_after_root",
    facet: "background",
    hermes: {
      kind: "twin",
      reason: `${CLAUDE_AGENT_TOOLS} The Hermes twin runs delegate_task in the background.`,
      twin: "hermes_background_subagent_after_root",
    },
  },
  {
    name: "claude_background_subagent_lifecycle",
    facet: "background",
    hermes: {
      kind: "twin",
      reason: `${CLAUDE_AGENT_TOOLS} The Hermes twin uses delegate_task's per-task model, stop and continue actions (the subagent-model and subagent-continue patches).`,
      twin: "hermes_background_subagent_lifecycle",
    },
  },
  {
    name: "claude_background_wake_before_queued_prompt",
    facet: "background",
    hermes: {
      kind: "twin",
      reason: `${CLAUDE_AGENT_TOOLS} The twin resumes Agent A with delegate_task's continue action.`,
      twin: "hermes_background_wake_before_queued_prompt",
    },
  },
  {
    name: "claude_background_wake_before_queued_prompt_no_echo",
    facet: "background",
    hermes: na("Covers Claude's SDK not echoing a queued prompt."),
  },
  {
    name: "claude_nested_background_subagent_wake",
    facet: "background",
    hermes: {
      kind: "twin",
      reason: `${CLAUDE_AGENT_TOOLS} A Hermes subagent's own delegate_task always waits, so the twin's grandchild runs inside the background child's call.`,
      twin: "hermes_nested_background_subagent_wake",
    },
  },
  {
    name: "claude_background_mcp_task",
    facet: "background",
    hermes: na("Covers Claude Code moving a slow MCP call to the background by itself."),
  },
  {
    name: "claude_background_monitor_wake",
    facet: "background",
    hermes: na("Claude's Monitor tool has no Hermes counterpart."),
  },

  // Context: compaction and resume
  {
    name: "claude_compact_after_resume_wake",
    facet: "context",
    hermes: twin(CLAUDE_COMPACT, "hermes_compact_after_resume_wake"),
  },
  {
    name: "claude_compact_after_peer_turn",
    facet: "context",
    hermes: twin(CLAUDE_COMPACT, "hermes_compact_after_peer_turn"),
  },
  {
    name: "claude_compact_after_peer_turn_no_echo",
    facet: "context",
    hermes: na("Covers Claude's SDK not echoing /compact."),
  },
  {
    name: "claude_compact_between_turns",
    facet: "context",
    hermes: na(
      "Covers a Claude plugin invoking /compact while the session is idle, without a user turn.",
    ),
  },

  // Thread operations
  {
    name: "thread_rollback",
    facet: "threads",
    hermes: applicable,
    exercises: ["threads.canRollbackThread", "checkpointing.providerCanRollbackConversation"],
  },
  { name: "thread_rollback_after_restart", facet: "threads", hermes: applicable },
  { name: "thread_rollback_to_stopped_turn", facet: "threads", hermes: applicable },
];
