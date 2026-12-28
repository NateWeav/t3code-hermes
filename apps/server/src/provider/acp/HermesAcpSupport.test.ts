import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  hermesApprovalOptions,
  readHermesCompressReply,
  hermesApprovalPosture,
  hermesFollowsApprovalPosture,
  hermesPermissionDisposition,
  hermesSessionModeChange,
  applyHermesAcpModelSelection,
  buildHermesAcpSpawnInput,
  extractHermesClarifyForm,
  HERMES_BUILT_IN_SLASH_COMMANDS,
  makeHermesEditApprovalCards,
  resolveHermesAcpBaseModelId,
  normalizeHermesT3McpToolCall,
  normalizeHermesTerminalResult,
  stripHermesProjectedReasoning,
} from "./HermesAcpSupport.ts";
import { makeHermesTodoCallFilter, normalizeHermesToolCard } from "./HermesToolCards.ts";
import {
  agentActivityDisplayName,
  classifyAgentActivity,
} from "../../../../../packages/client-runtime/src/work-log/agentActivity.ts";
import { parseGrepOutput } from "@t3tools/shared/grepOutput";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  extractMcpToolCallIdentity,
  mergeToolCallState,
  parseSessionUpdateEvent,
  type AcpToolCallState,
} from "@t3tools/provider-acp/server/runtimeModel";

describe("resolveHermesAcpBaseModelId", () => {
  it("falls back to the placeholder model for empty ids", () => {
    expect(resolveHermesAcpBaseModelId(undefined)).toBe("hermes-4");
    expect(resolveHermesAcpBaseModelId("   ")).toBe("hermes-4");
  });

  it("passes provider-owned model ids through untouched", () => {
    expect(resolveHermesAcpBaseModelId("  openai/gpt-5  ")).toBe("openai/gpt-5");
    expect(resolveHermesAcpBaseModelId("NousResearch/Hermes-4-405B")).toBe(
      "NousResearch/Hermes-4-405B",
    );
  });
});

describe("buildHermesAcpSpawnInput", () => {
  it("launches the ACP stdio server and forwards the environment untouched", () => {
    const spawn = buildHermesAcpSpawnInput(
      { binaryPath: "/usr/local/bin/hermes" },
      "/tmp/project",
      {
        HERMES_HOME: "/home/dev/.hermes",
      },
    );

    expect(spawn).toEqual({
      command: "/usr/local/bin/hermes",
      args: ["acp"],
      cwd: "/tmp/project",
      env: { HERMES_HOME: "/home/dev/.hermes" },
    });
  });

  it("defaults to `hermes` on PATH and omits env when none is supplied", () => {
    expect(buildHermesAcpSpawnInput(null, "/tmp/project")).toEqual({
      command: "hermes",
      args: ["acp"],
      cwd: "/tmp/project",
    });
  });
});

describe("hermesApprovalPosture", () => {
  it("asks whenever T3's policy asks, as Claude's permission mode does", () => {
    const granular = { granular: { rules: true, sandbox_approval: true } };
    expect(hermesApprovalPosture({ runtimeMode: "full-access" })).toBe("dontAsk");
    expect(hermesApprovalPosture({ runtimeMode: "auto" })).toBe("dontAsk");
    expect(hermesApprovalPosture({ runtimeMode: "auto-accept-edits" })).toBe("acceptEdits");
    expect(hermesApprovalPosture({ runtimeMode: "approval-required" })).toBe("ask");
    expect(hermesApprovalPosture({ runtimeMode: "full-access", interactionMode: "plan" })).toBe(
      "ask",
    );
    expect(
      hermesApprovalPosture({ runtimeMode: "full-access", approvalPolicy: "on-request" }),
    ).toBe("ask");
    expect(hermesApprovalPosture({ runtimeMode: "full-access", approvalPolicy: granular })).toBe(
      "ask",
    );
    expect(
      hermesApprovalPosture({
        runtimeMode: "full-access",
        approvalPolicy: "never",
        sandboxPolicy: { type: "workspaceWrite" },
      }),
    ).toBe("dontAsk");
    expect(
      hermesApprovalPosture({
        runtimeMode: "full-access",
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly" },
      }),
    ).toBe("ask");
  });
});

describe("hermesFollowsApprovalPosture", () => {
  it("follows T3's policy only on a Hermes that shows an edit it runs unasked", () => {
    const initialize = (agentCapabilities: Record<string, unknown>) => ({
      protocolVersion: 1,
      agentCapabilities,
    });
    expect(hermesFollowsApprovalPosture(initialize({ _meta: { command_approval: true } }))).toBe(
      true,
    );
    expect(hermesFollowsApprovalPosture(initialize({ loadSession: true }))).toBe(false);
  });
});

describe("hermesSessionModeChange", () => {
  // Hermes's session/new reply carries both; `setMode` writes the option.
  const modeState = {
    currentModeId: "default",
    availableModes: [
      { id: "default", name: "Default" },
      { id: "accept_edits", name: "Accept Edits" },
      { id: "dont_ask", name: "Don't Ask" },
    ],
  };
  const editApprovalPolicy = (currentValue: string) => ({
    id: "edit_approval_policy",
    name: "Edits",
    category: "mode" as const,
    type: "select" as const,
    currentValue,
    options: [
      { value: "ask", name: "Default" },
      { value: "workspace_session", name: "Accept Edits" },
      { value: "session", name: "Don't Ask" },
    ],
  });

  it("writes the edit_approval_policy value, not the modes id", () => {
    const change = (posture: "ask" | "acceptEdits" | "dontAsk", current: string) =>
      hermesSessionModeChange({ posture, configOptions: [editApprovalPolicy(current)], modeState });
    expect(change("dontAsk", "ask")).toEqual({ modeId: "session", tightens: false });
    expect(change("acceptEdits", "ask")).toEqual({ modeId: "workspace_session", tightens: false });
    expect(change("ask", "ask")).toBeUndefined();
    expect(change("ask", "session")).toEqual({ modeId: "ask", tightens: true });
    expect(change("acceptEdits", "session")).toEqual({
      modeId: "workspace_session",
      tightens: true,
    });
    // A mode this does not know may ask for nothing.
    expect(change("ask", "future_mode")).toEqual({ modeId: "ask", tightens: true });
  });

  it("falls back to the modes ids, and leaves a Hermes without either alone", () => {
    const change = (posture: "ask" | "dontAsk", state: typeof modeState | undefined) =>
      hermesSessionModeChange({ posture, configOptions: [], modeState: state });
    expect(change("dontAsk", modeState)).toEqual({ modeId: "dont_ask", tightens: false });
    expect(change("ask", modeState)).toBeUndefined();
    expect(change("dontAsk", undefined)).toBeUndefined();
  });
});

describe("hermesPermissionDisposition", () => {
  const request = (kind: "execute" | "edit" | "other", command?: string) => ({
    sessionId: "s",
    options: [],
    toolCall: {
      toolCallId: "perm-check-1",
      kind,
      ...(command === undefined ? {} : { rawInput: { command, description: "shell command" } }),
    },
  });

  it("reads but changes nothing in Plan mode, whatever the thread's own mode allows", () => {
    for (const runtimeMode of [
      "approval-required",
      "auto-accept-edits",
      "auto",
      "full-access",
    ] as const) {
      const plan = { runtimeMode, interactionMode: "plan" as const, cwd: "/project" };
      expect(hermesPermissionDisposition(plan, request("execute", "cat a.ts"))).toBe("allow");
      expect(hermesPermissionDisposition(plan, request("execute", "cat a.ts > b.ts"))).toBe("deny");
      expect(hermesPermissionDisposition(plan, request("edit"))).toBe("deny");
      expect(hermesPermissionDisposition(plan, request("other"))).toBe("deny");
    }
    const build = {
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      cwd: "/project",
    };
    expect(hermesPermissionDisposition(build, request("edit"))).toBe("allow");
  });
});

describe("applyHermesAcpModelSelection", () => {
  const makeRecordingRuntime = (failure?: EffectAcpErrors.AcpError) => {
    const modelCalls: Array<string> = [];
    const runtime = {
      setSessionModel: (modelId: string) =>
        Effect.gen(function* () {
          modelCalls.push(modelId);
          if (failure) return yield* failure;
          return {};
        }),
    };
    return { runtime, modelCalls };
  };

  it.effect("calls session/set_model when the requested model differs from current", () =>
    Effect.gen(function* () {
      const { runtime, modelCalls } = makeRecordingRuntime();
      const result = yield* applyHermesAcpModelSelection({
        runtime,
        currentModelId: "hermes-4",
        requestedModelId: "openai/gpt-5",
        mapError: (cause) => cause.message,
      });
      expect(modelCalls).toEqual(["openai/gpt-5"]);
      expect(result).toBe("openai/gpt-5");
    }),
  );

  it.effect("keeps the profile's model when asked for the bare placeholder", () =>
    Effect.gen(function* () {
      const { runtime, modelCalls } = makeRecordingRuntime();
      const result = yield* applyHermesAcpModelSelection({
        runtime,
        currentModelId: "cliproxyapi:claude-opus-5-5",
        requestedModelId: "hermes-4",
        mapError: (cause) => cause.message,
      });
      expect(modelCalls).toEqual([]);
      expect(result).toBe("cliproxyapi:claude-opus-5-5");
    }),
  );

  it.effect("keeps the running model when asked for it without its provider", () =>
    Effect.gen(function* () {
      const { runtime, modelCalls } = makeRecordingRuntime();
      const result = yield* applyHermesAcpModelSelection({
        runtime,
        currentModelId: "custom:cliproxyapi:claude-opus-5-5",
        requestedModelId: "claude-opus-5-5",
        mapError: (cause) => cause.message,
      });
      expect(modelCalls).toEqual([]);
      expect(result).toBe("custom:cliproxyapi:claude-opus-5-5");
    }),
  );

  it.effect("switches when a provider-qualified request only shares the running model's tail", () =>
    Effect.gen(function* () {
      const { runtime, modelCalls } = makeRecordingRuntime();
      const result = yield* applyHermesAcpModelSelection({
        runtime,
        currentModelId: "custom:cliproxyapi:gpt-6-astra",
        requestedModelId: "cliproxyapi:gpt-6-astra",
        mapError: (cause) => cause.message,
      });
      expect(modelCalls).toEqual(["cliproxyapi:gpt-6-astra"]);
      expect(result).toBe("cliproxyapi:gpt-6-astra");
    }),
  );

  it.effect("skips set_model when requested matches current or is absent", () =>
    Effect.gen(function* () {
      const { runtime, modelCalls } = makeRecordingRuntime();
      expect(
        yield* applyHermesAcpModelSelection({
          runtime,
          currentModelId: "hermes-4",
          requestedModelId: "hermes-4",
          mapError: (cause) => cause.message,
        }),
      ).toBe("hermes-4");
      expect(
        yield* applyHermesAcpModelSelection({
          runtime,
          currentModelId: "hermes-4",
          requestedModelId: undefined,
          mapError: (cause) => cause.message,
        }),
      ).toBe("hermes-4");
      expect(modelCalls).toEqual([]);
    }),
  );

  it.effect("re-sends the current model when forceReapply asks for an agent rebuild", () =>
    Effect.gen(function* () {
      const { runtime, modelCalls } = makeRecordingRuntime();
      // Hermes rebuilds the session's agent from config.yaml on every
      // set_session_model, which is the only way a reasoning level reaches a
      // session that is already running.
      expect(
        yield* applyHermesAcpModelSelection({
          runtime,
          currentModelId: "openai/gpt-5",
          requestedModelId: "openai/gpt-5",
          forceReapply: true,
          mapError: (cause) => cause.message,
        }),
      ).toBe("openai/gpt-5");
      // No requested model still rebuilds, using whatever the session is on.
      expect(
        yield* applyHermesAcpModelSelection({
          runtime,
          currentModelId: "openai/gpt-5",
          requestedModelId: undefined,
          forceReapply: true,
          mapError: (cause) => cause.message,
        }),
      ).toBe("openai/gpt-5");
      expect(modelCalls).toEqual(["openai/gpt-5", "openai/gpt-5"]);
    }),
  );

  it.effect("has nothing to re-send when forceReapply hits a session with no model", () =>
    Effect.gen(function* () {
      const { runtime, modelCalls } = makeRecordingRuntime();
      expect(
        yield* applyHermesAcpModelSelection({
          runtime,
          currentModelId: undefined,
          requestedModelId: undefined,
          forceReapply: true,
          mapError: (cause) => cause.message,
        }),
      ).toBeUndefined();
      expect(modelCalls).toEqual([]);
    }),
  );

  it.effect("propagates session/set_model failures via mapError", () =>
    Effect.gen(function* () {
      const failure = EffectAcpErrors.AcpRequestError.invalidParams("unknown model id");
      const { runtime } = makeRecordingRuntime(failure);
      const error = yield* Effect.flip(
        applyHermesAcpModelSelection({
          runtime,
          currentModelId: "hermes-4",
          requestedModelId: "openai/gpt-5",
          mapError: (cause) => cause.message,
        }),
      );
      expect(error).toBe(failure.message);
    }),
  );
});

describe("HERMES_BUILT_IN_SLASH_COMMANDS", () => {
  it("mirrors the ACP adapter's advertised command names", () => {
    // Source of truth: `_ADVERTISED_COMMANDS` in hermes-agent's
    // `acp_adapter/server.py`. These are the adapter's commands, not the
    // interactive `hermes` TUI's.
    expect(HERMES_BUILT_IN_SLASH_COMMANDS.map((command) => command.name)).toEqual([
      "help",
      "model",
      "tools",
      "context",
      "reset",
      "compress",
      "steer",
      "queue",
      "version",
    ]);
  });

  it("gives every seeded command a description and only hints the ones that take input", () => {
    for (const command of HERMES_BUILT_IN_SLASH_COMMANDS) {
      expect(command.description).toBeTruthy();
    }
    expect(
      HERMES_BUILT_IN_SLASH_COMMANDS.filter((command) => command.input !== undefined).map(
        (command) => command.name,
      ),
    ).toEqual(["model", "steer", "queue"]);
  });
});

describe("normalizeHermesTerminalResult", () => {
  const completedTerminal = (text: string, status: "completed" | "failed" = "completed") => ({
    toolCallId: "tc-1",
    kind: "execute",
    status,
    command: "git status",
    detail: "git status",
    data: {
      toolCallId: "tc-1",
      kind: "execute",
      command: "git status",
      content: [{ type: "content" as const, content: { type: "text" as const, text } }],
    },
  });

  it("moves multi-line terminal output out of Hermes's markdown summary", () => {
    const normalized = normalizeHermesTerminalResult(
      completedTerminal(
        "terminal result\n- **output:** On branch main\n- clean tree\n\nnothing to commit\n- **exit_code:** 0",
      ),
    );
    expect(normalized.data.content).toBeUndefined();
    expect(normalized.data.rawOutput).toEqual({
      stdout: "On branch main\n- clean tree\n\nnothing to commit",
      exitCode: 0,
    });
    expect(normalized.command).toBe("git status");
  });

  it("keeps field-shaped lines that belong to the command's own output", () => {
    const normalized = normalizeHermesTerminalResult(
      completedTerminal(
        [
          "terminal result",
          "- **output:** # Report",
          "- **output:** quoted",
          "- **exit_code:** 1",
          "tail line",
          "- **exit_code:** 0",
          "- **cwd:** /repo",
        ].join("\n"),
      ),
    );
    expect(normalized.data.rawOutput).toEqual({
      stdout: "# Report\n- **output:** quoted\n- **exit_code:** 1\ntail line",
      exitCode: 0,
    });
  });

  it("keeps the exit code when a failing command printed nothing", () => {
    const normalized = normalizeHermesTerminalResult(
      completedTerminal("✅ terminal completed\n- **exit_code:** 1", "failed"),
    );
    expect(normalized.data.content).toBeUndefined();
    expect(normalized.data.rawOutput).toEqual({ exitCode: 1 });
  });

  it("drops a running call's echo of its command, which is not output", () => {
    const running = { ...completedTerminal("$ git status"), status: "inProgress" as const };
    const normalized = normalizeHermesTerminalResult(running);
    expect(normalized.data.content).toBeUndefined();
    expect(normalized.command).toBe("git status");
  });

  it("leaves failure text, in-flight calls, and other tools untouched", () => {
    const failure = completedTerminal("terminal failed: command timed out", "failed");
    expect(normalizeHermesTerminalResult(failure)).toBe(failure);

    const running = {
      ...completedTerminal("terminal result\n- **output:** x"),
      status: "inProgress" as const,
    };
    expect(normalizeHermesTerminalResult(running)).toBe(running);

    const edit = { ...completedTerminal("terminal result\n- **output:** x"), kind: "edit" };
    expect(normalizeHermesTerminalResult(edit)).toBe(edit);
  });
});

describe("makeHermesEditApprovalCards", () => {
  const diff = {
    type: "diff" as const,
    path: "/repo/notes.txt",
    oldText: null,
    newText: "approved text",
  };
  const approval = {
    sessionId: "sess-1",
    options: [{ kind: "allow_once" as const, name: "Allow once", optionId: "allow_once" }],
    toolCall: {
      toolCallId: "edit-approval-1",
      kind: "edit" as const,
      content: [diff],
      rawInput: { tool: "write_file", arguments: { path: "notes.txt", content: "approved text" } },
    },
  };
  const write = (toolCallId: string, status: "completed" | "failed", text: string) => ({
    toolCallId,
    kind: "edit",
    status,
    data: {
      locations: [{ path: "notes.txt" }],
      content: [{ type: "content" as const, content: { type: "text" as const, text } }],
    },
  });

  it("shows the approved diff on the write, once, and keeps a denied write's reason", () => {
    const cards = makeHermesEditApprovalCards();
    const normalize = (toolCall: AcpToolCallState) => cards.normalizeToolCall(toolCall, "sess-1");
    cards.onPermissionRequest(approval);
    const done = normalize(write("toolu_1", "completed", "✅ write_file completed"));
    expect(done.data.content).toEqual([diff]);
    expect(normalize(done).data.content).toEqual([diff]);

    const unasked = write("toolu_2", "completed", "✅ write_file completed");
    expect(normalize(unasked)).toBe(unasked);

    cards.onPermissionRequest(approval);
    const denied = write("toolu_3", "failed", "Edit approval denied by ACP client");
    expect(normalize(denied)).toBe(denied);
    expect(normalize(unasked)).toBe(unasked);
  });

  it("keeps each session's diff for the same path", () => {
    const cards = makeHermesEditApprovalCards();
    const otherDiff = { ...diff, newText: "other session's text" };
    cards.onPermissionRequest(approval);
    cards.onPermissionRequest({
      ...approval,
      sessionId: "sess-2",
      toolCall: { ...approval.toolCall, content: [otherDiff] },
    });
    const done = write("toolu_1", "completed", "✅ write_file completed");
    expect(cards.normalizeToolCall(done, "sess-1").data.content).toEqual([diff]);
    expect(cards.normalizeToolCall(done, "sess-2").data.content).toEqual([otherDiff]);
  });

  it("keeps the diff an unasked write showed when it started, after an approved one", () => {
    const cards = makeHermesEditApprovalCards();
    const startedDiff = { ...diff, newText: "started text" };
    const started = (toolCallId: string) => ({
      toolCallId,
      kind: "edit",
      status: "pending" as const,
      data: { locations: [{ path: "notes.txt" }], content: [startedDiff] },
    });
    const unasked = started("toolu_4");
    expect(cards.normalizeToolCall(unasked, "sess-1")).toBe(unasked);
    expect(
      cards.normalizeToolCall(write("toolu_4", "completed", "✅ write_file completed"), "sess-1")
        .data.content,
    ).toEqual([startedDiff]);

    cards.normalizeToolCall(started("toolu_5"), "sess-1");
    cards.onPermissionRequest(approval);
    expect(
      cards.normalizeToolCall(write("toolu_5", "completed", "✅ write_file completed"), "sess-1")
        .data.content,
    ).toEqual([diff]);
  });

  it("drops only the status update that closes a permission card", () => {
    const { ignoreSessionUpdate } = makeHermesEditApprovalCards();
    const update = (toolCallId: string) => ({
      sessionId: "sess-1",
      update: {
        sessionUpdate: "tool_call_update" as const,
        toolCallId,
        status: "completed" as const,
      },
    });
    expect(ignoreSessionUpdate(update("edit-approval-1"))).toBe(true);
    expect(ignoreSessionUpdate(update("perm-check-12"))).toBe(true);
    expect(ignoreSessionUpdate(update("toolu_1"))).toBe(false);
  });
});

describe("normalizeHermesToolCard", () => {
  const text = (value: string) => [
    { type: "content" as const, content: { type: "text" as const, text: value } },
  ];
  /** A call's start and result, each merged and read as the adapter does. */
  const card = (
    title: string,
    kind: EffectAcpSchema.ToolKind,
    start: string,
    result: string,
    rawOutput?: unknown,
  ) => {
    const updates: ReadonlyArray<EffectAcpSchema.SessionUpdate> = [
      { sessionUpdate: "tool_call", toolCallId: "tc-1", title, kind, content: text(start) },
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "tc-1",
        kind,
        status: "completed",
        content: text(result),
        ...(rawOutput === undefined ? {} : { rawOutput }),
      },
    ];
    let state: AcpToolCallState | undefined;
    for (const update of updates) {
      const event = parseSessionUpdateEvent({ sessionId: "s", update }).events[0];
      if (event?._tag !== "ToolCallUpdated") throw new Error("expected a tool call");
      state = normalizeHermesToolCard(mergeToolCallState(state, event.toolCall));
    }
    return state!;
  };

  it.each([
    [
      'session_search: recall: "how do the tool cards..."',
      "other",
      "Searching past sessions for: how do the tool cards look",
      "Session search results for `how do the tool cards look`",
      "Searched past sessions: how do the tool cards look",
    ],
    [
      "session_search",
      "other",
      "Loading recent sessions",
      "Session search results",
      "Browsed recent sessions",
    ],
    [
      'memory: +user: "User prefers short answer..." (2 more)',
      "other",
      "Memory manage (user)",
      "✅ Memory memory saved (user)",
      "Saved to the user profile",
    ],
    [
      'memory: -memory: "Old fact"',
      "other",
      "Memory manage (memory)",
      "✅ Memory memory saved (memory)",
      "Removed from memory",
    ],
    [
      "skill_view: pdf → references/forms.md",
      "read",
      "Loading skill 'pdf' (references/forms.md)",
      "**Skill loaded**",
      "Read skill file pdf/references/forms.md",
    ],
    [
      "skills_list: devops",
      "read",
      '{\n  "category": "devops"\n}',
      "✅ skills_list completed",
      "Listed skills in devops",
    ],
    [
      "skill_manage: demo",
      "edit",
      "Running skill_manage action 'edit' on skill 'demo' (SKILL.md)",
      "**✅ Skill updated**\n\n- **Action:** `edit`\n- **Skill:** `demo`",
      "Updated skill demo",
    ],
  ] as const)("names %s for the clients", (title, kind, start, result, label) => {
    const activity = classifyAgentActivity(card(title, kind, start, result).title);
    expect(activity && agentActivityDisplayName(activity, "completed")).toBe(label);
  });

  it("reads a file search's matches back as one result per line", () => {
    const { rawInput, rawOutput } = card(
      "search_files: alpha",
      "search",
      "Searching for 'alpha' (content) in src",
      "Search results\nFound 14 matches; showing 2.\n\n- src/a.ts:1\n  const alpha = 1;\n- src/b.ts:9\n  use(alpha);\n\nResults truncated. Narrow the search, add file_glob, or use offset to page.",
    ).data;
    expect(rawInput).toEqual({ pattern: "alpha", path: "src" });
    expect(parseGrepOutput(rawOutput as string, "src")).toEqual([
      { fileName: "src/a.ts", line: 1, preview: "const alpha = 1;" },
      { fileName: "src/b.ts", line: 9, preview: "use(alpha);" },
      {
        fileName: "src",
        preview: "(Results truncated. Narrow the search, add file_glob, or use offset to page.)",
      },
    ]);
  });

  it("lists each file a search by name found", () => {
    const listed = (counts: string, rawOutput?: unknown) =>
      card(
        "search_files: *.ts",
        "search",
        "Searching for '*.ts' (files) in src",
        `File search results\nFound ${counts}.\n\n- src/a.ts\n- src/my dir/b.ts`,
        rawOutput,
      ).foundFiles;
    const files = [{ fileName: "src/a.ts" }, { fileName: "src/my dir/b.ts" }];
    expect(listed("2 files; showing 2")).toEqual(files);
    expect(listed("90 files; showing 2")).toEqual([
      ...files,
      { fileName: "src", preview: "(Found 90 files; showing 2.)" },
    ]);
    // `acp-delegation-progress` sends every file; the text stops at 20.
    const whole = { total_count: 3, files: ["src/a.ts", "src/my dir/b.ts", "src/c.ts"] };
    expect(listed("3 files; showing 2", whole)).toEqual([...files, { fileName: "src/c.ts" }]);
  });

  it("prefers the whole result `acp-delegation-progress` sends over Hermes's cut text", () => {
    const web = card(
      "web_search: node",
      "fetch",
      "Searching the web for: node",
      "Web results: 2\n• Node — https://nodejs.org\n  Cut\n... (9000 chars total, truncated)",
      {
        data: {
          web: [
            { title: "Node", url: "https://nodejs.org", description: "Whole" },
            { title: "Relative", url: "/go/v1/abc", description: "" },
          ],
        },
      },
    );
    expect(web.webSearch?.results).toEqual([
      { title: "Node", url: "https://nodejs.org", snippet: "Whole" },
      { title: "Relative" },
    ]);
    const long = "x".repeat(2_000);
    const mcp = card("mcp__linear__get_issue", "other", "{}", "mcp__linear__get_issue result", {
      result: long,
    });
    expect(mcp.data).toMatchObject({ content: text(long) });
    expect(mcp.data).not.toHaveProperty("rawOutput");
    const t3 = card("mcp__t3_code__t3_thread_list", "other", "{}", "summary", { result: "{}" });
    expect(t3.data.rawOutput).toBeUndefined();
  });

  it("reads the path-grouped form Hermes sends five or more matches in", () => {
    const result = {
      total_count: 9,
      matches_text: "src/a.ts\n  1: const alpha = 1;\n  12:   alpha();\nsrc/b.ts\n  3: alpha",
      truncated: true,
    };
    const expected =
      "src/a.ts:1:const alpha = 1;\nsrc/a.ts:12:  alpha();\nsrc/b.ts:3:alpha\n(Results truncated: 9 matches.)";
    const start = "Searching for 'alpha' (content) in src";
    // Without the patch the same JSON arrives as the text, a hint for the model after it.
    for (const [shown, raw] of [
      ["cut", result],
      [`${JSON.stringify(result)}\n\n[Hint: narrow the search]`, undefined],
    ] as const) {
      expect(card("search_files: alpha", "search", start, shown, raw).data.rawOutput).toBe(
        expected,
      );
    }
  });

  it("shows the code a script ran and the image a vision call read", () => {
    const code = "print(6 * 7)\nprint('done')";
    const start = `Running Python helper script:\n\n\`\`\`python\n${code}\n\`\`\``;
    expect(card("execute_code: print(6 * 7)", "execute", start, "Exit code: 0").command).toBe(code);
    const question = '{\n  "image_url": "/tmp/red \\"1\\".png",\n  "question": "What colour?"\n}';
    const seen = card(
      "vision_analyze: What colour?",
      "read",
      question,
      "✅ vision_analyze completed",
    );
    expect(seen.data.rawInput).toEqual({ path: '/tmp/red "1".png' });
  });

  it("shows an MCP tool's own result, and a summary of several fields whole", () => {
    const issue = '{"id": "T3-1", "title": "Fix the cards"}';
    const start = '{\n  "id": "T3-1"\n}';
    const result = (body: string) =>
      card(
        "mcp__issue-tracker__get_issue",
        "other",
        start,
        `mcp__issue-tracker__get_issue result\n${body}`,
      ).data.content;
    expect(result(`- **result:** ${issue}`)).toEqual(text(issue));
    const several = `- **result:** ${issue}\n- **structuredContent:**\n  - **id:** T3-1`;
    expect(result(several)).toEqual(text(`mcp__issue-tracker__get_issue result\n${several}`));
  });
});

describe("makeHermesTodoCallFilter", () => {
  it("drops a todo call its plan update shows, and keeps one that failed", () => {
    const ignored = (result: string) => {
      const ignore = makeHermesTodoCallFilter();
      return [
        { sessionUpdate: "tool_call", toolCallId: "tc-1", title: "todo_list: planning 1 task(s)" },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-1",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: result } }],
        },
      ].map((update) =>
        ignore({ sessionId: "s", update: update as EffectAcpSchema.SessionUpdate }),
      );
    };
    expect(ignored("todo_list result\n- **todos:** 1 item")).toEqual([true, true]);
    expect(ignored("todo_list failed: todos must be a list")).toEqual([true, false]);
  });
});

describe("readHermesCompressReply", () => {
  it("counts only a compression that removed messages, with its token estimate", () => {
    expect(
      [
        "Compressed: 31 → 6 messages\nApprox request size: ~24,310 → ~3,904 tokens",
        "Compressed with fallback: 31 → 9 messages\nApprox request size: ~24,310 → ~6,120 tokens\nSummary generation failed; Hermes used limited fallback context and removed 22 message(s).",
        "Context compressed.",
        "No changes from compression: 2 messages\nApprox request size: ~11,452 tokens (unchanged)\n",
        "Compression refused (summary would grow the conversation): 8 messages preserved",
        "Compression aborted: 8 messages preserved\nSummary generation failed; no messages were removed.",
      ].map(readHermesCompressReply),
    ).toEqual([
      { compacted: true, beforeTokenCount: 24310, afterTokenCount: 3904 },
      { compacted: true, beforeTokenCount: 24310, afterTokenCount: 6120 },
      { compacted: true },
      { compacted: false },
      { compacted: false },
      { compacted: false },
    ]);
  });
});

describe("hermesApprovalOptions", () => {
  const request = (kinds: ReadonlyArray<[string, string]>) =>
    ({
      sessionId: "s",
      toolCall: { toolCallId: "perm-check-1" },
      options: kinds.map(([optionId, kind]) => ({ optionId, kind, name: optionId })),
    }) as unknown as Parameters<typeof hermesApprovalOptions>[0];

  it("offers no session scope when Hermes only allows once", () => {
    expect(
      hermesApprovalOptions(
        request([
          ["allow_once", "allow_once"],
          ["deny", "reject_once"],
        ]),
      ).map((option) => option.decision),
    ).toEqual(["cancel", "decline", "accept"]);
  });

  it("offers the session scope when Hermes does", () => {
    expect(
      hermesApprovalOptions(
        request([
          ["allow_once", "allow_once"],
          ["allow_session", "allow_always"],
          ["allow_always", "allow_always"],
          ["deny", "reject_once"],
        ]),
      ).map((option) => option.decision),
    ).toEqual(["cancel", "decline", "acceptForSession", "accept"]);
  });

  it("never offers a permanent grant as the session scope", () => {
    expect(
      hermesApprovalOptions(
        request([
          ["allow_once", "allow_once"],
          ["allow_always", "allow_always"],
          ["deny", "reject_once"],
        ]),
      ).map((option) => option.decision),
    ).toEqual(["cancel", "decline", "accept"]);
  });
});

describe("normalizeHermesT3McpToolCall", () => {
  // Hermes's gateway starts a tool call with no status and a `<name>: <preview>` title.
  const started = (title: string) => {
    const event = parseSessionUpdateEvent({
      sessionId: "s",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-1",
        title,
        kind: "other",
        rawInput: { threadId: "thread-1" },
      },
    }).events[0];
    if (event?._tag !== "ToolCallUpdated") throw new Error("expected a tool call");
    return normalizeHermesT3McpToolCall(event.toolCall);
  };

  it("recognizes T3 tools under the gateway's per-session server names", () => {
    for (const title of [
      "mcp__editor_t3_code_1a2b3c4d__t3_thread_wait: thread-1",
      "mcp__editor_0123456789abcdef0123_0__t3_thread_wait",
    ]) {
      const toolCall = started(title);
      expect(extractMcpToolCallIdentity(toolCall)).toMatchObject({
        server: "t3-code",
        tool: "t3_thread_wait",
      });
      expect(toolCall.status).toBe("inProgress");
    }
  });

  it("leaves other editor servers and Hermes tools alone", () => {
    const github = started("mcp__editor_github_1a2b3c4d__list_issues");
    expect(extractMcpToolCallIdentity(github)).toMatchObject({ server: "editor_github_1a2b3c4d" });
    expect(github.status).toBe("pending");
    expect(started("read_file: src/app.ts").status).toBe("pending");
  });
});

describe("extractHermesClarifyForm", () => {
  type FormSchema = Extract<
    EffectAcpSchema.CreateElicitationRequest,
    { readonly mode: "form" }
  >["requestedSchema"];
  const clarify = (
    answer: NonNullable<FormSchema["properties"]>[string],
  ): EffectAcpSchema.CreateElicitationRequest => ({
    sessionId: "session-1",
    mode: "form",
    message: "Which schema style?",
    requestedSchema: { type: "object", properties: { answer }, required: ["answer"] },
  });

  it("offers Hermes's choices and accepts a typed answer outside them", () => {
    const form = extractHermesClarifyForm(
      clarify({ type: "string", enum: ["Strict schemas (Recommended)", "UI flexibility"] }),
    );
    expect(form?.questions).toEqual([
      {
        id: "answer",
        header: "Question 1",
        question: "Which schema style?",
        options: [
          {
            label: "Strict schemas (Recommended)",
            description: "Strict schemas (Recommended)",
            value: "Strict schemas (Recommended)",
          },
          { label: "UI flexibility", description: "UI flexibility", value: "UI flexibility" },
        ],
      },
    ]);
    expect(form?.respond({ answer: "Strict schemas" })).toEqual({
      action: "accept",
      content: { answer: "Strict schemas" },
    });
    expect(form?.respond({})).toEqual({ action: "cancel" });
  });

  it("leaves free-text and multi-select forms to the shared parser", () => {
    expect(extractHermesClarifyForm(clarify({ type: "string" }))).toBeUndefined();
    expect(
      extractHermesClarifyForm(
        clarify({ type: "array", items: { type: "string", enum: ["a", "b"] } }),
      ),
    ).toBeUndefined();
  });
});

describe("stripHermesProjectedReasoning", () => {
  type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];

  const makeHarness = () => {
    const received: Array<{ readonly kind: string; readonly text: string }> = [];
    let deliver: Parameters<Runtime["handleSessionUpdate"]>[0] = () => Effect.void;
    const runtime = stripHermesProjectedReasoning({
      prompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
      handleSessionUpdate: (handler: Parameters<Runtime["handleSessionUpdate"]>[0]) =>
        Effect.sync(() => {
          deliver = handler;
        }),
    } as unknown as Runtime);
    return {
      runtime,
      received,
      attach: () =>
        runtime.handleSessionUpdate((notification) =>
          Effect.sync(() => {
            const update = notification.update;
            if (
              (update.sessionUpdate === "agent_message_chunk" ||
                update.sessionUpdate === "agent_thought_chunk") &&
              update.content.type === "text"
            ) {
              received.push({ kind: update.sessionUpdate, text: update.content.text });
            }
          }),
        ),
      emit: (update: EffectAcpSchema.SessionNotification["update"], sessionId = "s") =>
        deliver({ sessionId, update }),
    };
  };

  it.effect(
    "moves code, blockquote, and subtext projected reasoning across locales into thought chunks",
    () =>
      Effect.gen(function* () {
        const cases = [
          {
            input:
              "💭 **Reasoning:**\n```\nline 1\n\\`\\`\\`\ncode\n\\`\\`\\`\n```\n\nFinal answer",
            reasoning: "line 1\n```\ncode\n```",
            response: "Final answer",
          },
          {
            input: "💭 **Raisonnement :**\n```\nweigh it\n```\n\nRéponse",
            reasoning: "weigh it",
            response: "Réponse",
          },
          {
            input: "> 💭 **Reasoning:**\n> step 1\n>\n> step 2\n\n> Quoted reply",
            reasoning: "step 1\n\nstep 2",
            response: "> Quoted reply",
          },
          {
            input: "-# 💭 推論\n-# first\n-#\n-# second\n\nAnswer",
            reasoning: "first\n\nsecond",
            response: "Answer",
          },
        ] as const;

        for (const testCase of cases) {
          const { runtime, received, attach, emit } = makeHarness();
          yield* attach();
          yield* runtime.prompt({ prompt: [{ type: "text", text: "hi" }] });
          yield* emit({
            sessionUpdate: "agent_message_chunk",
            messageId: "m1",
            content: { type: "text", text: testCase.input },
          });
          expect(received).toEqual([
            { kind: "agent_thought_chunk", text: testCase.reasoning },
            { kind: "agent_message_chunk", text: testCase.response },
          ]);
        }
      }),
  );

  it.effect("drops the projected reasoning block and duplicate reply after a streamed turn", () =>
    Effect.gen(function* () {
      const { runtime, received, attach, emit } = makeHarness();
      yield* attach();
      yield* runtime.prompt({ prompt: [{ type: "text", text: "mint pairing link" }] });
      yield* emit({
        sessionUpdate: "agent_thought_chunk",
        messageId: "m1",
        content: { type: "text", text: "Verified: pair 200" },
      });
      yield* emit({
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "Pairing link for triton:\n" },
      });
      yield* emit({
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "https://triton.example/pair" },
      });
      yield* emit({
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: {
          type: "text",
          text: "\n\n💭 **Reasoning:**\n```\nVerified: pair 200\n```\n\nPairing link for triton:\nhttps://triton.example/pair",
        },
      });

      expect(received).toEqual([
        { kind: "agent_thought_chunk", text: "Verified: pair 200" },
        { kind: "agent_message_chunk", text: "Pairing link for triton:\n" },
        { kind: "agent_message_chunk", text: "https://triton.example/pair" },
      ]);
    }),
  );

  it.effect("keeps an unseen trailing suffix while stripping the projected block", () =>
    Effect.gen(function* () {
      const { runtime, received, attach, emit } = makeHarness();
      yield* attach();
      yield* runtime.prompt({ prompt: [{ type: "text", text: "hi" }] });
      yield* emit({
        sessionUpdate: "agent_thought_chunk",
        messageId: "m1",
        content: { type: "text", text: "thinking" },
      });
      yield* emit({
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "Hello" },
      });
      yield* emit({
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: {
          type: "text",
          text: "\n\n💭 **Reasoning:**\n```\nthinking\n```\n\nHello\n\n⏱ 1.2s",
        },
      });

      expect(received).toEqual([
        { kind: "agent_thought_chunk", text: "thinking" },
        { kind: "agent_message_chunk", text: "Hello" },
        { kind: "agent_message_chunk", text: "\n\n⏱ 1.2s" },
      ]);
    }),
  );

  it.effect(
    "moves projected reasoning to thought chunks on unstreamed replies without prior thought",
    () =>
      Effect.gen(function* () {
        const { runtime, received, attach, emit } = makeHarness();
        yield* attach();
        yield* runtime.prompt({ prompt: [{ type: "text", text: "hi" }] });
        yield* emit({
          sessionUpdate: "agent_message_chunk",
          messageId: "m1",
          content: {
            type: "text",
            text: "💭 **Reasoning:**\n```\nweigh it\n```\n\nFinal answer",
          },
        });

        expect(received).toEqual([
          { kind: "agent_thought_chunk", text: "weigh it" },
          { kind: "agent_message_chunk", text: "Final answer" },
        ]);
      }),
  );

  it.effect(
    "deduplicates an interim reply repeated under a new messageId with projected reasoning",
    () =>
      Effect.gen(function* () {
        const { runtime, received, attach, emit } = makeHarness();
        yield* attach();
        yield* runtime.prompt({ prompt: [{ type: "text", text: "hi" }] });
        yield* emit({
          sessionUpdate: "agent_thought_chunk",
          messageId: "m1",
          content: { type: "text", text: "weigh it" },
        });
        yield* emit({
          sessionUpdate: "agent_message_chunk",
          messageId: "m1",
          content: { type: "text", text: "Final answer\n\n" },
        });
        yield* emit({
          sessionUpdate: "agent_message_chunk",
          messageId: "m2",
          content: {
            type: "text",
            text: "💭 **Reasoning:**\n```\nweigh it\n```\n\nFinal answer",
          },
        });

        expect(received).toEqual([
          { kind: "agent_thought_chunk", text: "weigh it" },
          { kind: "agent_message_chunk", text: "Final answer\n\n" },
        ]);
      }),
  );

  it.effect("strips the projected block after a replay gap while keeping the resumed text", () =>
    Effect.gen(function* () {
      const { runtime, received, attach, emit } = makeHarness();
      yield* attach();
      yield* runtime.prompt({ prompt: [{ type: "text", text: "hi" }] });
      yield* emit({
        sessionUpdate: "agent_thought_chunk",
        messageId: "m1",
        content: { type: "text", text: "weigh it" },
      });
      yield* emit({
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: { type: "text", text: "Partial" },
      });
      yield* emit({
        sessionUpdate: "agent_message_chunk",
        messageId: "m1",
        content: {
          type: "text",
          text: "\n[output resumed]\n💭 **Reasoning:**\n```\nweigh it\n```\n\nDifferent final reply",
        },
      });

      expect(received).toEqual([
        { kind: "agent_thought_chunk", text: "weigh it" },
        { kind: "agent_message_chunk", text: "Partial" },
        { kind: "agent_message_chunk", text: "\n[output resumed]\nDifferent final reply" },
      ]);
    }),
  );

  it.effect(
    "keeps a post-settle background wake reply even when it repeats an earlier turn's text",
    () =>
      Effect.gen(function* () {
        const received: Array<{ readonly kind: string; readonly text: string }> = [];
        let deliver: Parameters<Runtime["handleSessionUpdate"]>[0] = () => Effect.void;
        const emit = (update: EffectAcpSchema.SessionNotification["update"]) =>
          deliver({ sessionId: "s", update });
        const runtime = stripHermesProjectedReasoning({
          prompt: () =>
            emit({
              sessionUpdate: "agent_message_chunk",
              messageId: "m1",
              content: { type: "text", text: "Done." },
            }).pipe(Effect.as({ stopReason: "end_turn" as const })),
          handleSessionUpdate: (handler: Parameters<Runtime["handleSessionUpdate"]>[0]) =>
            Effect.sync(() => {
              deliver = handler;
            }),
        } as unknown as Runtime);
        yield* runtime.handleSessionUpdate((notification) =>
          Effect.sync(() => {
            const update = notification.update;
            if (
              (update.sessionUpdate === "agent_message_chunk" ||
                update.sessionUpdate === "agent_thought_chunk") &&
              update.content.type === "text"
            ) {
              received.push({ kind: update.sessionUpdate, text: update.content.text });
            }
          }),
        );
        yield* runtime.prompt({ prompt: [{ type: "text", text: "start job" }] });
        // Background wake turns arrive after prompt settled with the same reply text.
        yield* emit({
          sessionUpdate: "agent_message_chunk",
          messageId: "m2",
          content: {
            type: "text",
            text: "💭 **Reasoning:**\n```\njob finished\n```\n\nDone.",
          },
        });
        yield* emit({
          sessionUpdate: "agent_message_chunk",
          messageId: "m3",
          content: {
            type: "text",
            text: "💭 **Reasoning:**\n```\nsecond job finished\n```\n\nDone.",
          },
        });

        expect(received).toEqual([
          { kind: "agent_message_chunk", text: "Done." },
          { kind: "agent_thought_chunk", text: "job finished" },
          { kind: "agent_message_chunk", text: "Done." },
          { kind: "agent_thought_chunk", text: "second job finished" },
          { kind: "agent_message_chunk", text: "Done." },
        ]);
      }),
  );
});
