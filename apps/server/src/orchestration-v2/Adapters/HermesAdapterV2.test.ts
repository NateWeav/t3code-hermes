import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { HermesSettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { type FakeAcpRuntimeController, makeFakeAcpRuntime } from "@t3tools/provider-acp/testing";
import {
  discardLostHermesTurnsOnPrompt,
  hermesPromptFailure,
  hideHermesStopNotices,
  makeHermesAcpRuntime,
  readHermesLimitReply,
  resendHermesPromptsRefusedBusy,
} from "../../provider/acp/HermesAcpSupport.ts";
import delegationFixture from "../../provider/acp/fixtures/hermes-delegation.json" with { type: "json" };
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { McpCommandHost } from "@t3tools/provider-core/server/mcpSession";
import {
  ProviderAdapterRuntimePolicy,
  type ProviderAdapterEvent,
  type ProviderAdapterSessionRuntime,
  type ProviderAdapterTurnInput,
} from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderContinuationRequest } from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  HermesProviderCapabilitiesV2,
  hermesSpawnEnvironment,
  makeHermesAcpAdapterFlavor,
  makeHermesAdapterV2,
  type HermesAdapterV2Options,
} from "./HermesAdapterV2.ts";
import { makeProviderEventRoutingState, routeProviderEvent } from "../RunExecutionService.ts";

const testLayer = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer(),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
const windowsHost = HostProcess.Platform.defaultValue() === "win32";
const decodeHermesSettings = Schema.decodeSync(HermesSettings);
const hermesSettings = (binaryPath: string) => decodeHermesSettings({ binaryPath });
const decodeRequestLine = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      method: Schema.optional(Schema.String),
      params: Schema.optional(Schema.Unknown),
    }),
  ),
);
const instanceId = ProviderInstanceId.make("hermes-v2-test");

function runtimePolicy(runtimeMode: RuntimeMode, cwd = process.cwd()) {
  return ProviderAdapterRuntimePolicy.make({ runtimeMode, interactionMode: "default", cwd });
}

function turnInput(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly runtimePolicy: ProviderAdapterRuntimePolicy;
  readonly now: DateTime.Utc;
  readonly model: string;
  readonly options?: ReadonlyArray<ProviderOptionSelection>;
  readonly ordinal?: number;
}): ProviderAdapterTurnInput {
  const ordinal = input.ordinal ?? 1;
  const suffix = `${input.threadId}:${ordinal}`;
  const modelSelection = {
    instanceId,
    model: input.model,
    ...(input.options === undefined ? {} : { options: input.options }),
  };
  return {
    appThread: {
      createdBy: "user",
      creationSource: "web",
      id: input.threadId,
      projectId: ProjectId.make(`project:${input.threadId}`),
      title: "Hermes adapter test",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: input.runtimePolicy.runtimeMode,
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: input.providerThread.id,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: input.threadId },
      forkedFrom: null,
      createdAt: input.now,
      updatedAt: input.now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
    threadId: input.threadId,
    runId: RunId.make(`run:${suffix}`),
    runOrdinal: ordinal,
    providerTurnOrdinal: ordinal,
    attemptId: RunAttemptId.make(`attempt:${suffix}`),
    rootNodeId: NodeId.make(`node:${suffix}`),
    providerThread: input.providerThread,
    message: {
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make(`message:${suffix}`),
      text: "test prompt",
      attachments: [],
    },
    modelSelection,
    runtimePolicy: input.runtimePolicy,
  } as ProviderAdapterTurnInput;
}

/**
 * Runs one turn against the mock ACP agent behind a stand-in `hermes` binary,
 * so the real spawn path (`hermes acp`, environment) is exercised.
 */
/** A permission request the scripted prompt raises; the turn answers it with Allow once. */
type MockPermission = {
  readonly permission: Omit<EffectAcpSchema.RequestPermissionRequest, "sessionId">;
};
/** Runs while the prompt it is scripted into is open. */
type MockDuringPrompt = { readonly during: Effect.Effect<void> };
type ExtNotificationHandlers = Map<string, (params: unknown) => Effect.Effect<void>>;
/** Records the handlers a flavor registers, so a test can deliver that extension notification. */
const recordExtNotifications =
  (
    runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    handlers: ExtNotificationHandlers,
  ): AcpSessionRuntime.AcpSessionRuntime["Service"]["handleExtNotification"] =>
  (method, payload, handler) =>
    Effect.sync(() => {
      handlers.set(method, (params) =>
        Schema.decodeUnknownEffect(payload)(params).pipe(Effect.flatMap(handler), Effect.orDie),
      );
    }).pipe(Effect.andThen(runtime.handleExtNotification(method, payload, handler)));
/** A `_hermes/process` report, as the `acp-background-processes` patch sends it. */
type MockProcessReport = {
  readonly process: {
    readonly toolCallId: string;
    readonly processId: string;
    readonly command: string;
    readonly status: "running" | "exited";
    readonly exitCode?: number | null;
    readonly reason?: string;
  };
};

const runMockTurn = (input: {
  readonly name: string;
  readonly mockEnvironment: Record<string, string>;
  readonly runtimeMode?: RuntimeMode;
  readonly model?: string;
  readonly options?: ReadonlyArray<ProviderOptionSelection>;
  readonly continuationRequests?: HermesAdapterV2Options["continuationRequests"];
  /**
   * Session updates the prompt delivers instead of the mock's own reply, for
   * Hermes's ACP v1 shapes (`tool_call`) the v2 mock cannot send.
   */
  readonly promptUpdates?: ReadonlyArray<
    EffectAcpSchema.SessionUpdate | MockPermission | MockProcessReport
  >;
  /**
   * Updates of a gateway turn the first prompt's request carries ahead of the prompt's own turn,
   * stamped as the `acp-unprompted-turns` patch stamps them.
   */
  readonly unpromptedPromptUpdates?: ReadonlyArray<EffectAcpSchema.SessionUpdate>;
  /**
   * Session updates delivered after the first turn ends, with no prompt open: what the Hermes
   * gateway projects when it runs a turn of its own for a finished background job.
   */
  readonly idleUpdates?: ReadonlyArray<EffectAcpSchema.SessionUpdate | MockProcessReport>;
  /** Runs the buffered continuation the idle updates offered, through its quiet window. */
  readonly runContinuation?: boolean;
  /** Delivered after the continuation run ends. */
  readonly afterContinuationUpdates?: ReadonlyArray<MockProcessReport>;
  /** What Hermes reports once it is sent `_hermes/process_stop`. */
  readonly stopReports?: ReadonlyArray<MockProcessReport>;
  /** Hermes's answer to `_hermes/subagents_stop`; without `confirms` it does not know the method. */
  readonly subagentsStop?: {
    readonly confirms?: boolean;
    readonly updates: ReadonlyArray<EffectAcpSchema.SessionUpdate>;
  };
  /** Stops the first turn once its updates are in, and ends its prompt only when cancelled. */
  readonly stopFirstTurn?: boolean;
  /** Runs after the first turn ends, before `idleUpdates`: what a caller does between runs. */
  readonly afterTurn?: (input: {
    readonly session: ProviderAdapterSessionRuntime;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly events: ReadonlyArray<ProviderAdapterEvent>;
  }) => Effect.Effect<void, never, Scope.Scope>;
  /** Session updates a second, user-sent prompt delivers, run after `afterTurn`. */
  readonly followUpPromptUpdates?: ReadonlyArray<EffectAcpSchema.SessionUpdate | MockDuringPrompt>;
  /** As `unpromptedPromptUpdates`, for the second prompt. */
  readonly unpromptedFollowUpUpdates?: ReadonlyArray<EffectAcpSchema.SessionUpdate>;
}) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const mockAgentPath = yield* path.fromFileUrl(
      new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
    );
    const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-hermes-v2-" });
    const binaryPath = path.join(dir, "hermes");
    yield* fileSystem.writeFileString(
      binaryPath,
      `#!/bin/sh\nexec '${process.execPath}' '${mockAgentPath}' "$@"\n`,
    );
    yield* fileSystem.chmod(binaryPath, 0o755);
    const requestLogPath = path.join(dir, "requests.ndjson");
    const settings = hermesSettings(binaryPath);
    const environment = {
      ...process.env,
      // Point the reasoning write at the temp dir, never a real profile.
      HERMES_HOME: dir,
      T3_ACP_REQUEST_LOG_PATH: requestLogPath,
      T3_ACP_MODEL_IDS: "hermes-4:Hermes 4,openai/gpt-5:GPT-5",
      ...input.mockEnvironment,
    };
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const promptUpdates = [input.promptUpdates, input.followUpPromptUpdates];
    const unpromptedPromptUpdates = [
      input.unpromptedPromptUpdates,
      input.unpromptedFollowUpUpdates,
    ];
    const idleUpdates = input.idleUpdates;
    let sessionIdSeen: string | undefined;
    type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
    let deliver: Parameters<Runtime["handleSessionUpdate"]>[0] | undefined;
    let permit: Parameters<Runtime["handleRequestPermission"]>[0] | undefined;
    const extensions: ExtNotificationHandlers = new Map();
    const report = (sessionId: string, { process }: MockProcessReport) =>
      extensions.get("_hermes/process")!({ sessionId, ...process });
    const stops: Array<unknown> = [];
    const subagentStops: Array<unknown> = [];
    const updatesDelivered = yield* Deferred.make<void>();
    const cancelled = yield* Deferred.make<void>();
    const adapter = yield* makeHermesAdapterV2({
      instanceId,
      settings,
      environment,
      ...(input.promptUpdates === undefined &&
      input.unpromptedPromptUpdates === undefined &&
      idleUpdates === undefined
        ? {}
        : {
            makeRuntime: ({ runtimePolicy: _policy, ...runtimeInput }) =>
              makeHermesAcpRuntime({
                ...runtimeInput,
                hermesSettings: settings,
                environment,
                childProcessSpawner,
              }).pipe(
                Effect.map((runtime): Runtime => ({
                  ...runtime,
                  handleSessionUpdate: (handler) =>
                    Effect.sync(() => {
                      deliver = handler;
                    }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                  handleRequestPermission: (handler) =>
                    Effect.sync(() => {
                      permit = handler;
                    }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
                  handleExtNotification: recordExtNotifications(runtime, extensions),
                  notify: (method, payload) =>
                    method !== "_hermes/process_stop"
                      ? runtime.notify(method, payload)
                      : Effect.gen(function* () {
                          stops.push(payload);
                          for (const update of input.stopReports ?? []) {
                            yield* report(sessionIdSeen!, update);
                          }
                        }),
                  cancel: Deferred.succeed(cancelled, undefined).pipe(
                    Effect.andThen(runtime.cancel),
                  ),
                  request: (method, payload) =>
                    Effect.gen(function* () {
                      if (method !== "_hermes/subagents_stop") {
                        return yield* runtime.request(method, payload);
                      }
                      subagentStops.push(payload);
                      for (const update of input.subagentsStop?.updates ?? []) {
                        yield* deliver!({ sessionId: sessionIdSeen!, update });
                      }
                      if (input.subagentsStop?.confirms === undefined) {
                        return yield* new EffectAcpErrors.AcpRequestError({
                          code: -32601,
                          errorMessage: "Method not found",
                          method,
                        });
                      }
                      return { stopped: input.subagentsStop.confirms };
                    }),
                  prompt: () =>
                    Effect.gen(function* () {
                      const { sessionId } = yield* runtime.start();
                      sessionIdSeen = sessionId;
                      for (const update of unpromptedPromptUpdates.shift() ?? [])
                        yield* deliver!({
                          sessionId,
                          update,
                          _meta: { hermes: { unprompted: true } },
                        });
                      for (const [index, update] of (promptUpdates.shift() ?? []).entries()) {
                        if ("process" in update) {
                          yield* report(sessionId, update);
                          continue;
                        }
                        if ("during" in update) {
                          yield* update.during;
                          continue;
                        }
                        if (!("permission" in update)) {
                          yield* deliver!({ sessionId, update });
                          continue;
                        }
                        const requestId = `mock-permission-${index}`;
                        yield* permit!(
                          { sessionId, ...update.permission },
                          { requestId, method: "session/request_permission" },
                        );
                        // The transport acknowledges each response it writes; this harness writes none.
                        if (runtimeInput.onOutgoingResponse !== undefined) {
                          yield* runtimeInput.onOutgoingResponse(requestId);
                        }
                      }
                      if (input.stopFirstTurn === true) {
                        yield* Deferred.succeed(updatesDelivered, undefined);
                        yield* Deferred.await(cancelled);
                        return { stopReason: "cancelled" as const };
                      }
                      return { stopReason: "end_turn" as const };
                    }),
                })),
              ),
          }),
      childProcessSpawner,
      selfInvocation: yield* resolveSelfInvocation(),
      ...(input.continuationRequests === undefined
        ? {}
        : { continuationRequests: input.continuationRequests }),
    });
    const threadId = ThreadId.make(`hermes-v2-${input.name}`);
    const policy = runtimePolicy(input.runtimeMode ?? "approval-required");
    const modelSelection = {
      instanceId,
      model: input.model ?? "hermes-4",
      ...(input.options === undefined ? {} : { options: input.options }),
    };
    const session = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make(`hermes-v2-session-${input.name}`),
      modelSelection,
      runtimePolicy: policy,
    });
    const providerThread = yield* session.ensureThread({
      threadId,
      modelSelection,
      runtimePolicy: policy,
    });
    yield* session.startTurn(
      turnInput({
        threadId,
        providerThread,
        runtimePolicy: policy,
        now: yield* DateTime.now,
        model: modelSelection.model,
        ...(input.options === undefined ? {} : { options: input.options }),
      }),
    );
    const untilTerminal = session.events.pipe(
      Stream.tap((event) =>
        input.stopFirstTurn === true &&
        event.type === "provider_turn.updated" &&
        event.providerTurn.status === "running"
          ? Deferred.await(updatesDelivered).pipe(
              Effect.andThen(
                session.interruptTurn({
                  providerThread,
                  providerTurnId: event.providerTurn.id,
                  requestRuntimeRestart: true,
                }),
              ),
              Effect.orDie,
              Effect.forkScoped,
            )
          : Effect.void,
      ),
      Stream.tap((event) =>
        event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
          ? session
              .respondToRuntimeRequest({ requestId: event.runtimeRequest.id, decision: "accept" })
              .pipe(Effect.orDie, Effect.forkScoped)
          : Effect.void,
      ),
      Stream.takeUntil((event) => event.type === "turn.terminal"),
      Stream.runCollect,
    );
    const events: Array<ProviderAdapterEvent> = Array.from(yield* untilTerminal);
    if (input.afterTurn !== undefined) yield* input.afterTurn({ session, providerThread, events });
    let ordinal = 1;
    if (input.followUpPromptUpdates !== undefined) {
      ordinal += 1;
      yield* session.startTurn(
        turnInput({
          threadId,
          providerThread,
          runtimePolicy: policy,
          now: yield* DateTime.now,
          model: modelSelection.model,
          ordinal,
        }),
      );
      events.push(...(yield* untilTerminal));
    }
    for (const update of idleUpdates ?? []) {
      yield* "process" in update
        ? report(sessionIdSeen!, update)
        : deliver!({ sessionId: sessionIdSeen!, update });
    }
    if (input.runContinuation === true) {
      const continuation = turnInput({
        threadId,
        providerThread,
        runtimePolicy: policy,
        now: yield* DateTime.now,
        model: modelSelection.model,
        ordinal: ordinal + 1,
      });
      yield* session.startTurn({
        ...continuation,
        message: {
          ...continuation.message,
          createdBy: "agent",
          creationSource: "provider",
          text: "Background activity updated",
        },
      });
      yield* TestClock.adjust("3 seconds");
      events.push(...(yield* untilTerminal));
    }
    if (input.afterContinuationUpdates !== undefined) {
      const reported = yield* session.events.pipe(
        Stream.take(input.afterContinuationUpdates.length),
        Stream.runCollect,
        Effect.forkScoped,
      );
      for (const update of input.afterContinuationUpdates) yield* report(sessionIdSeen!, update);
      events.push(...(yield* Fiber.join(reported)));
    }
    const requests = (yield* fileSystem.readFileString(requestLogPath))
      .trim()
      .split("\n")
      .map((line) => decodeRequestLine(line));
    return { threadId, events, requests, stops, subagentStops, sessionId: sessionIdSeen };
  });

describe("HermesAdapterV2 flavor", () => {
  const flavor = makeHermesAcpAdapterFlavor({
    environment: {},
  } as unknown as Parameters<typeof makeHermesAcpAdapterFlavor>[0]);

  it("compacts with Hermes's own command and sends images whatever the handshake says", () => {
    assert.equal(flavor.compactionCommand, "/compress");
    assert.isTrue(flavor.supportsCompaction);
    assert.isTrue(flavor.supportsImagePrompts);
    assert.isTrue(HermesProviderCapabilitiesV2.subagents.supportsSubagents);
    assert.isTrue(HermesProviderCapabilitiesV2.sessions.supportsModelSwitchInSession);
    // Upstream offers `t3_background_wait` only to adapters that declare it.
    assert.isTrue(HermesProviderCapabilitiesV2.tools.supportsBackgroundWait);
    // Stock Hermes steers by interrupt and re-prompt; a patched one negotiates native steering.
    assert.isFalse(HermesProviderCapabilitiesV2.turns.supportsActiveSteering);
  });

  it("turns on Hermes YOLO only for full access that never asks, so subagents follow it", () => {
    assert.equal(hermesSpawnEnvironment({}, { runtimeMode: "full-access" }).HERMES_YOLO_MODE, "1");
    // A YOLO setting in T3's own environment must not reach a thread that asks.
    const inherited = { HERMES_YOLO_MODE: "1" };
    for (const mode of ["approval-required", "auto-accept-edits", "auto"] as const) {
      assert.notProperty(
        hermesSpawnEnvironment(inherited, { runtimeMode: mode }),
        "HERMES_YOLO_MODE",
      );
    }
    assert.isUndefined(
      hermesSpawnEnvironment({}, { runtimeMode: "full-access", interactionMode: "plan" })
        .HERMES_YOLO_MODE,
    );
    assert.isUndefined(
      hermesSpawnEnvironment({}, { runtimeMode: "full-access", approvalPolicy: "on-request" })
        .HERMES_YOLO_MODE,
    );
  });

  it("asks Hermes to approve every shell command", () => {
    assert.equal(flavor.clientCapabilitiesMeta?.command_approval, true);
  });

  it("runs a read-only command under a read-only sandbox only when Hermes shows all of it", () => {
    const readOnly = ProviderAdapterRuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: process.cwd(),
      approvalPolicy: "never",
      sandboxPolicy: { type: "readOnly" },
    });
    const disposition = (command: string, description = "shell command") =>
      flavor.permissionDisposition?.(readOnly, {
        sessionId: "s",
        options: [],
        toolCall: {
          toolCallId: "perm-check-1",
          kind: "execute",
          rawInput: { command, description },
        },
      });
    assert.equal(disposition("cat package.json"), "allow");
    assert.equal(disposition("cat package.json > copy.json"), "deny");
    // A risk Hermes found itself keeps the policy's answer.
    assert.equal(disposition("cat ~/.ssh/id_rsa", "access to SSH keys"), "deny");
    // Hermes masks secrets and escapes hidden characters in the copy it shows, so it may not be what runs.
    assert.equal(disposition("grep -r x . --token=***"), "deny");
    assert.equal(disposition("grep x Authorization: sk-abc...wxyz"), "deny");
    assert.equal(disposition("cat x [REDACTED PRIVATE KEY]"), "deny");
    assert.equal(disposition("cat x\\rrm -rf y"), "deny");
    assert.equal(disposition("cat \u00abredacted-secret\u00bb"), "deny");
  });
});

describe.skipIf(windowsHost)("HermesAdapterV2 against the mock agent", () => {
  it.effect("selects the requested model and streams the reply", () =>
    Effect.gen(function* () {
      const { events, requests } = yield* runMockTurn({
        name: "model",
        model: "openai/gpt-5",
        mockEnvironment: { T3_ACP_EMIT_USAGE_UPDATE: "48120/200000" },
      });
      // The v2 mock takes the model as a config option; real Hermes (ACP v1)
      // gets `session/set_model` through the same selection.
      const setModel = requests.find(
        (request) =>
          request.method === "session/set_config_option" &&
          (request.params as { readonly value?: unknown }).value === "openai/gpt-5",
      );
      assert.isDefined(setModel);
      const terminal = events.find((event) => event.type === "turn.terminal");
      assert.equal(terminal?.type === "turn.terminal" ? terminal.status : undefined, "completed");
      const replies = events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
          ? [event.turnItem.text]
          : [],
      );
      assert.include(replies.at(-1) ?? "", "hello from mock");
      const usage = events.flatMap((event) =>
        event.type === "provider_thread.updated" && event.providerThread.contextUsage
          ? [event.providerThread.contextUsage]
          : [],
      );
      assert.deepInclude(usage.at(-1) ?? {}, { usedTokens: 48_120, maxTokens: 200_000 });
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("sends the fast-mode choice as Hermes's session option once", () =>
    Effect.gen(function* () {
      const { events, requests } = yield* runMockTurn({
        name: "fast",
        model: "openai/gpt-5",
        options: [{ id: "fastMode", value: true }],
        mockEnvironment: {},
      });
      const fastMode = requests.filter(
        (request) =>
          request.method === "session/set_config_option" &&
          (request.params as { readonly configId?: unknown }).configId === "fast_mode",
      );
      // Session open and turn start both apply the selection; Hermes hears it once.
      assert.deepEqual(
        fastMode.map((request) => (request.params as { readonly value?: unknown }).value),
        ["on"],
      );
      const terminal = events.find((event) => event.type === "turn.terminal");
      assert.equal(terminal?.type === "turn.terminal" ? terminal.status : undefined, "completed");
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect(
    "gives Hermes T3's MCP server over HTTP, with the call limit, once it advertises HTTP",
    () =>
      Effect.gen(function* () {
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const endpoint = "http://127.0.0.1:43123/mcp";
        const commandHosts: Array<McpCommandHost> = [];
        const sessionMcpServers = Effect.fn("sessionMcpServers")(function* (
          name: string,
          mockEnvironment: Record<string, string>,
        ) {
          yield* mcpSessions.set({
            environmentId: EnvironmentId.make("environment-hermes-v2-mcp"),
            threadId: ThreadId.make(`hermes-v2-${name}`),
            providerSessionId: `mcp-session-${name}`,
            providerInstanceId: instanceId,
            endpoint,
            authorizationHeader: "Bearer thread-token",
            browserToolsAvailable: false,
            relayCommands: (session, host) =>
              Effect.sync(() => {
                commandHosts.push(host);
                return session;
              }),
          });
          const { requests } = yield* runMockTurn({ name, mockEnvironment });
          const created = requests.find((request) => request.method === "session/new")?.params;
          return typeof created === "object" && created !== null
            ? Reflect.get(created, "mcpServers")
            : undefined;
        });

        assert.deepEqual(yield* sessionMcpServers("mcp-http", { T3_ACP_MCP_HTTP: "1" }), [
          {
            type: "http",
            name: "t3-code",
            url: endpoint,
            headers: [
              { name: "Authorization", value: "Bearer thread-token" },
              { name: "t3-mcp-call-limit-ms", value: "300000" },
            ],
          },
        ]);
        // Command servers T3 starts in Hermes's place get the instance's environment, not T3's.
        assert.equal(commandHosts[0]?.environment.T3_ACP_MCP_HTTP, "1");
        // A Hermes that does not advertise HTTP keeps the stdio bridge.
        const [bridge] = (yield* sessionMcpServers("mcp-stdio", {})) as ReadonlyArray<{
          readonly args?: ReadonlyArray<string>;
        }>;
        assert.include(bridge?.args ?? [], "acp-mcp-bridge");
      }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("leaves Hermes's fast mode alone when the toggle was never touched", () =>
    Effect.gen(function* () {
      const { requests } = yield* runMockTurn({ name: "no-fast", mockEnvironment: {} });
      assert.isFalse(
        requests.some(
          (request) =>
            request.method === "session/set_config_option" &&
            (request.params as { readonly configId?: unknown }).configId === "fast_mode",
        ),
      );
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("projects each child of a delegate batch as a subagent, not a tool row", () =>
    Effect.gen(function* () {
      const batch = delegationFixture.cases.find((item) => item.name === "batch")!;
      const toolCallId = batch.start.toolCallId;
      const progress = (hermesDelegation: Record<string, unknown>) =>
        ({
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "in_progress",
          rawOutput: { hermesDelegation },
        }) as const;
      const { threadId, events } = yield* runMockTurn({
        name: "delegation",
        mockEnvironment: {},
        promptUpdates: [
          { ...batch.start, rawInput: batch.args } as EffectAcpSchema.SessionUpdate,
          progress({ event: "subagent.start", task_index: 0 }),
          progress({ event: "subagent.text", task_index: 0, text: "Inspecting the boundary." }),
          progress({ event: "subagent.thinking", task_index: 1, text: "(¬‿¬) analyzing..." }),
          progress({
            event: "subagent.complete",
            task_index: 0,
            status: "completed",
            summary: "Routing inspected.",
            input_tokens: 9_000,
            output_tokens: 3_400,
            duration_seconds: 1.5,
          }),
          { ...batch.complete, rawOutput: batch.result } as EffectAcpSchema.SessionUpdate,
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } },
        ],
      });
      const latest = new Map<string, OrchestrationV2Subagent>();
      for (const event of events) {
        if (event.type !== "subagent.updated") continue;
        latest.set(String(event.subagent.id), event.subagent);
      }
      assert.deepEqual(
        [...latest.values()].map(({ title, status, role, usage }) => [title, status, role, usage]),
        [
          [
            "Inspect routing",
            "completed",
            "orchestrator",
            { totalTokens: 12_400, inputTokens: 9_000, outputTokens: 3_400, durationMs: 1_500 },
          ],
          ["Run tests", "failed", "leaf", { durationMs: 2_000 }],
        ],
      );
      const delegateRows = events.filter(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.threadId === threadId &&
          event.turnItem.title?.startsWith("delegate"),
      );
      assert.lengthOf(delegateRows, 0);
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("nests a grandchild's row and thread under the child that launched it", () =>
    Effect.gen(function* () {
      const batch = delegationFixture.cases.find((item) => item.name === "batch")!;
      const toolCallId = batch.start.toolCallId;
      const progress = (hermesDelegation: Record<string, unknown>) =>
        ({
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "in_progress",
          rawOutput: { hermesDelegation },
        }) as const;
      const child = { task_index: 0, depth: 0, subagent_id: "sa-0" };
      const grandchild = {
        task_index: 0,
        depth: 1,
        subagent_id: "sa-0-0",
        parent_id: "sa-0",
        goal: "Reply with exactly: Hello",
      };
      const { threadId, events } = yield* runMockTurn({
        name: "nested-delegation",
        mockEnvironment: {},
        promptUpdates: [
          { ...batch.start, rawInput: batch.args } as EffectAcpSchema.SessionUpdate,
          progress({ ...child, event: "subagent.start" }),
          progress({ ...grandchild, event: "subagent.spawn_requested" }),
          progress({
            ...grandchild,
            event: "subagent.complete",
            status: "completed",
            summary: "Hello",
          }),
          progress({ ...child, event: "subagent.complete", status: "completed", summary: "Hello" }),
          { ...batch.complete, rawOutput: batch.result } as EffectAcpSchema.SessionUpdate,
        ],
      });
      const latest = new Map<string, OrchestrationV2Subagent>();
      for (const event of events) {
        if (event.type === "subagent.updated")
          latest.set(String(event.subagent.id), event.subagent);
      }
      const parent = [...latest.values()].find((subagent) => subagent.title === "Inspect routing");
      const nested = [...latest.values()].find(
        (subagent) => subagent.title === "Reply with exactly: Hello",
      );
      assert.isDefined(parent);
      assert.isDefined(nested);
      assert.equal(nested.threadId, parent.childThreadId);
      assert.isNull(nested.runId);
      assert.equal(nested.status, "completed");
      assert.equal(nested.result, "Hello");
      const nestedThread = events.find(
        (event) =>
          event.type === "app_thread.created" && event.appThread.id === nested.childThreadId,
      );
      if (nestedThread?.type !== "app_thread.created") throw new Error("no nested thread");
      assert.deepEqual(nestedThread.appThread.lineage, {
        parentThreadId: parent.childThreadId,
        relationshipToParent: "subagent",
        rootThreadId: threadId,
      });
      const rows = events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "subagent"
          ? [[event.turnItem.threadId, event.turnItem.title] as const]
          : [],
      );
      assert.isTrue(
        rows.some(([thread, title]) => thread === parent.childThreadId && title === nested.title),
      );
      assert.isFalse(rows.some(([thread, title]) => thread === threadId && title === nested.title));
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  // Hermes asks on the parent's session for a subagent running inside the parent's turn, and names it.
  it.effect.each([
    { asker: "child", subagentId: "sa-0" },
    { asker: "grandchild", subagentId: "sa-0-0" },
  ] as const)("hangs a $asker's approval off its subagent row in the parent's thread", (row) =>
    Effect.gen(function* () {
      const batch = delegationFixture.cases.find((item) => item.name === "batch")!;
      const toolCallId = batch.start.toolCallId;
      const progress = (hermesDelegation: Record<string, unknown>) =>
        ({
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "in_progress",
          rawOutput: { hermesDelegation },
        }) as const;
      const child = { task_index: 0, depth: 0, subagent_id: "sa-0" };
      const grandchild = {
        task_index: 0,
        depth: 1,
        subagent_id: "sa-0-0",
        parent_id: "sa-0",
        goal: "Run rm -rf build",
      };
      const { threadId, events } = yield* runMockTurn({
        name: `subagent-approval-${row.asker}`,
        mockEnvironment: {},
        promptUpdates: [
          { ...batch.start, rawInput: batch.args } as EffectAcpSchema.SessionUpdate,
          progress({ ...child, event: "subagent.start" }),
          progress({ ...grandchild, event: "subagent.spawn_requested" }),
          {
            permission: {
              toolCall: {
                toolCallId: "perm-check-1",
                title: "recursive delete: rm -rf build",
                kind: "execute",
                status: "pending",
                rawInput: { command: "rm -rf build", description: "recursive delete" },
              },
              options: [
                { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
                { optionId: "deny", name: "Deny", kind: "reject_once" },
              ],
              _meta: { hermes: { subagent: { subagentId: row.subagentId, toolCallId } } },
            },
          },
          progress({
            ...grandchild,
            event: "subagent.complete",
            status: "completed",
            summary: "ok",
          }),
          progress({ ...child, event: "subagent.complete", status: "completed", summary: "ok" }),
          { ...batch.complete, rawOutput: batch.result } as EffectAcpSchema.SessionUpdate,
        ],
      });
      const launched = events.find(
        (event) => event.type === "subagent.updated" && event.subagent.title === "Inspect routing",
      );
      if (launched?.type !== "subagent.updated") throw new Error("no top-level subagent");
      const approval = events.findLast(
        (event) => event.type === "node.updated" && event.node.kind === "approval_request",
      );
      if (approval?.type !== "node.updated") throw new Error("no approval node");
      assert.equal(approval.node.threadId, threadId);
      assert.equal(approval.node.parentNodeId, launched.subagent.id);
      const items = events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "approval_request"
          ? [event.turnItem.threadId]
          : [],
      );
      assert.deepEqual([...new Set(items)], [threadId]);
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("shows Hermes's T3 tool calls as T3's, with the ids its summary dropped", () =>
    Effect.gen(function* () {
      // Hermes's gateway reports the call under a per-session server name, starts it with no
      // status, and completes it with a truncated markdown summary instead of the result.
      const args = { task: "Review the diff", mode: "wait" };
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      yield* mcpSessions.recordToolResult(
        ThreadId.make("hermes-v2-t3-tool"),
        "delegate_task",
        { mode: "wait", task: "Review the diff" },
        { taskId: "node:t3-tool-task", threadId: "thread:t3-tool-child" },
      );
      const title = "mcp__editor_t3_code_1a2b3c4d__delegate_task";
      const { events } = yield* runMockTurn({
        name: "t3-tool",
        mockEnvironment: {},
        promptUpdates: [
          {
            sessionUpdate: "tool_call",
            toolCallId: "tc-t3",
            title: `${title}: Review the diff`,
            kind: "other",
            rawInput: args,
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-t3",
            kind: "other",
            status: "completed",
            content: [
              {
                type: "content",
                content: { type: "text", text: `${title} result\n- **result:** {"taskId":"no` },
              },
            ],
          },
        ],
      });
      const rows = events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
          ? [event.turnItem]
          : [],
      );
      assert.deepEqual(
        [rows.at(0), rows.at(-1)].map((row) => [row?.toolName, row?.status]),
        [
          ["t3-code.delegate_task", "running"],
          ["t3-code.delegate_task", "completed"],
        ],
      );
      assert.deepEqual(rows.at(-1)?.output, {
        taskId: "node:t3-tool-task",
        threadId: "thread:t3-tool-child",
      });
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("shows the compactions `acp-compaction-updates` reports in the timeline", () =>
    Effect.gen(function* () {
      const compaction = (id: string, end: "completed" | "failed") => [
        {
          sessionUpdate: "tool_call" as const,
          toolCallId: `acp-compaction:${id}`,
          title: "Compacting context",
          kind: "think" as const,
          status: "in_progress" as const,
        },
        {
          sessionUpdate: "tool_call_update" as const,
          toolCallId: `acp-compaction:${id}`,
          status: end,
        },
      ];
      const { events } = yield* runMockTurn({
        name: "auto-compaction",
        mockEnvironment: {},
        promptUpdates: [...compaction("kept", "failed"), ...compaction("done", "completed")],
      });
      const rows = new Map(
        events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "compaction"
            ? [[event.turnItem.id, event.turnItem.status] as const]
            : [],
        ),
      );
      assert.deepEqual([...rows.values()], ["failed", "completed"]);
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  const wakeReply: ReadonlyArray<EffectAcpSchema.SessionUpdate> = [
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "The merge landed." } },
  ];
  it.effect.each([
    { when: "after the prompt settled", idleUpdates: wakeReply },
    // The gateway runs a wake queued ahead of the prompt inside the prompt's request.
    { when: "ahead of a queued prompt's own turn", unpromptedPromptUpdates: wakeReply },
  ])("offers a wake run for a turn the Hermes gateway runs $when", (wake) =>
    Effect.gen(function* () {
      const offers = yield* Queue.unbounded<ProviderContinuationRequest>();
      const { events } = yield* runMockTurn({
        name: "idle-gateway-turn",
        mockEnvironment: {},
        promptUpdates: [
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Queued." } },
        ],
        ...wake,
        continuationRequests: {
          offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
        },
        runContinuation: true,
      });
      // A flavor without post-settle continuation drops these frames: the agent works, the thread stays blank.
      assert.equal(yield* Queue.size(offers), 1);
      const promptTerminalIndex = events.findIndex((event) => event.type === "turn.terminal");
      const replies = (from: number, to?: number) => [
        ...new Map(
          events
            .slice(from, to)
            .flatMap((event) =>
              event.type === "message.updated" && event.message.role === "assistant"
                ? [[event.message.id, event.message.text.trim()] as const]
                : [],
            ),
        ).values(),
      ];
      assert.deepEqual(replies(0, promptTerminalIndex), ["Queued."]);
      assert.deepEqual(replies(promptTerminalIndex + 1), ["The merge landed."]);
      const wakeTerminal = events.at(-1);
      assert.equal(wakeTerminal?.type === "turn.terminal" && wakeTerminal.status, "completed");
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  // Each call is its own background unit; the second child is still working at the wake.
  const delegation = (key: string, goal: string) => {
    const toolCallId = `toolu_delegate_${key}`;
    const child = {
      goal,
      subagent_id: `sa-0-${key}`,
      child_session_id: `20261105_231056_${key}`,
      task_index: 0,
      task_count: 1,
      depth: 0,
      delegation_id: `deleg_${key}`,
    };
    const progress = (hermesDelegation: Record<string, unknown>) =>
      ({
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "in_progress",
        rawOutput: { hermesDelegation: { ...child, ...hermesDelegation } },
      }) as const;
    const dispatched = { status: "dispatched", mode: "background", count: 1, goals: [goal] };
    const launch: ReadonlyArray<EffectAcpSchema.SessionUpdate> = [
      {
        sessionUpdate: "tool_call",
        toolCallId,
        title: `delegate_task: 1 tasks: ${goal}`,
        kind: "execute",
        rawInput: { action: "spawn", tasks: [{ goal }] },
        content: [
          {
            type: "content",
            content: { type: "text", text: `Delegating 1 tasks\n\n1. ${goal}` },
          },
        ],
      },
      progress({ event: "subagent.start", text: goal }),
      {
        sessionUpdate: "tool_call_update",
        toolCallId,
        kind: "execute",
        status: "completed",
        rawOutput: dispatched,
        content: [{ type: "content", content: { type: "text", text: JSON.stringify(dispatched) } }],
      },
    ];
    return { launch, progress };
  };
  const helloGoal = "Reply with exactly: Hello";
  const hello = delegation("after", helloGoal);
  const working = delegation("working", "Run sleep 60, then reply with exactly: Later");
  const helloEnds = hello.progress({
    event: "subagent.complete",
    status: "completed",
    summary: "Hello",
  });
  const launched: ReadonlyArray<EffectAcpSchema.SessionUpdate> = [
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Both launched." } },
  ];
  const helloWake: ReadonlyArray<EffectAcpSchema.SessionUpdate> = [
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } },
  ];
  it.effect.each([
    {
      when: "after the parent's prompt settled",
      promptUpdates: [...hello.launch, ...working.launch, ...launched],
      // Then the gateway hands its result back in a turn of its own.
      idleUpdates: [helloEnds, ...helloWake],
    },
    {
      when: "while a prompt was open, its wake ahead of the next prompt",
      promptUpdates: [...hello.launch, ...working.launch, helloEnds, ...launched],
      followUpPromptUpdates: [
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Noted." } },
      ],
      unpromptedFollowUpUpdates: helloWake,
    },
  ] satisfies ReadonlyArray<
    { readonly when: string } & Partial<Parameters<typeof runMockTurn>[0]>
  >)(
    "writes a delegated child's answer into its thread and names it on the wake when it ends $when",
    ({ when: _when, ...updates }) =>
      Effect.gen(function* () {
        const offers = yield* Queue.unbounded<ProviderContinuationRequest>();
        const { events } = yield* runMockTurn({
          name: "delegate-wake",
          mockEnvironment: {},
          ...updates,
          continuationRequests: {
            offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
          },
          // The wake's run ends on its quiet window, though the other child still works.
          runContinuation: true,
        });
        const subagents = new Map(
          events.flatMap((event) =>
            event.type === "subagent.updated" ? [[event.subagent.prompt, event.subagent]] : [],
          ),
        );
        const subagent = subagents.get(helloGoal);
        if (subagent === undefined) throw new Error("no subagent was projected");
        assert.equal(subagent.status, "completed");
        assert.equal(subagent.result, "Hello");
        assert.equal(
          subagents.get("Run sleep 60, then reply with exactly: Later")?.status,
          "running",
        );
        // The gateway turn that hands the result back names the child that woke it.
        assert.deepEqual((yield* Queue.take(offers)).notification, {
          source: { kind: "subagent", childThreadId: subagent.childThreadId! },
          outcome: "completed",
          summary: `Subagent "${helloGoal}" finished`,
        });
        const childReplies = events.flatMap((event) =>
          event.type === "message.updated" &&
          event.message.threadId === subagent.childThreadId &&
          event.message.role === "assistant"
            ? [event.message.text]
            : [],
        );
        assert.deepEqual(childReplies, ["Hello"]);
      }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("streams a running command's output to that command's own row", () =>
    Effect.gen(function* () {
      const toolCallId = "tc-live-output";
      const { events } = yield* runMockTurn({
        name: "live-command-output",
        mockEnvironment: {},
        promptUpdates: [
          {
            sessionUpdate: "tool_call",
            toolCallId,
            title: "terminal: make",
            kind: "execute",
            status: "in_progress",
            rawInput: { command: "make" },
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId,
            _meta: { terminal_output: { terminal_id: toolCallId, data: "building\n" } },
          },
          { sessionUpdate: "tool_call_update", toolCallId, status: "completed" },
        ],
      });
      const row = events.find(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
      );
      if (row?.type !== "turn_item.updated") throw new Error("no command row");
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === "command_output.delta" ? [[event.itemId, event.chunk]] : [],
        ),
        [[row.turnItem.id, "building\n"]],
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("nests a grandchild a background child launches after the turn settled", () =>
    Effect.gen(function* () {
      const toolCallId = "toolu_delegate_nested_after_turn";
      const goal = "Spawn one subagent that replies Hello";
      const child = {
        goal,
        subagent_id: "sa-0-nested",
        task_index: 0,
        task_count: 1,
        depth: 0,
      };
      const grandchild = {
        goal: "Reply with exactly: Hello",
        subagent_id: "sa-0-grand",
        parent_id: "sa-0-nested",
        task_index: 0,
        task_count: 1,
        depth: 1,
      };
      const progress = (hermesDelegation: Record<string, unknown>) =>
        ({
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "in_progress",
          rawOutput: { hermesDelegation },
        }) as const;
      const dispatched = { status: "dispatched", mode: "background", count: 1, goals: [goal] };
      const offers = yield* Queue.unbounded<ProviderContinuationRequest>();
      const { events, threadId } = yield* runMockTurn({
        name: "delegate-nested-after-turn",
        mockEnvironment: {},
        promptUpdates: [
          {
            sessionUpdate: "tool_call",
            toolCallId,
            title: `delegate_task: 1 tasks: ${goal}`,
            kind: "execute",
            rawInput: { action: "spawn", tasks: [{ goal, role: "orchestrator" }] },
            content: [
              {
                type: "content",
                content: { type: "text", text: `Delegating 1 tasks\n\n1. ${goal}` },
              },
            ],
          },
          progress({ ...child, event: "subagent.start" }),
          {
            sessionUpdate: "tool_call_update",
            toolCallId,
            kind: "execute",
            status: "completed",
            rawOutput: dispatched,
            content: [
              { type: "content", content: { type: "text", text: JSON.stringify(dispatched) } },
            ],
          },
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "It is running in the background." },
          },
        ],
        idleUpdates: [
          progress({ ...grandchild, event: "subagent.spawn_requested" }),
          progress({
            ...grandchild,
            event: "subagent.complete",
            status: "completed",
            summary: "Hello",
          }),
          progress({ ...child, event: "subagent.complete", status: "completed", summary: "Hello" }),
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } },
        ],
        continuationRequests: {
          offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
        },
        runContinuation: true,
      });
      const latest = new Map<string, OrchestrationV2Subagent>();
      for (const event of events) {
        if (event.type === "subagent.updated")
          latest.set(String(event.subagent.id), event.subagent);
      }
      const parent = [...latest.values()].find((subagent) => subagent.title === goal);
      const nested = [...latest.values()].find((subagent) => subagent.title === grandchild.goal);
      assert.isDefined(parent);
      assert.isDefined(nested);
      assert.equal(nested.threadId, parent.childThreadId);
      assert.equal(nested.status, "completed");
      assert.equal(parent.status, "completed");
      const nestedRow = events.findLast(
        (event) => event.type === "turn_item.updated" && event.turnItem.nodeId === nested.id,
      );
      if (nestedRow?.type !== "turn_item.updated") throw new Error("no nested row");
      assert.equal(nestedRow.turnItem.threadId, parent.childThreadId);
      assert.equal(nestedRow.turnItem.status, "completed");
      const nestedReplies = events.flatMap((event) =>
        event.type === "message.updated" &&
        event.message.threadId === nested.childThreadId &&
        event.message.role === "assistant"
          ? [event.message.text]
          : [],
      );
      assert.deepEqual(nestedReplies, ["Hello"]);
      // Hermes never names the run on a nested thread, so routing takes it in while its launcher works.
      const rootTurn = events.find((event) => event.type === "provider_turn.updated");
      if (rootTurn?.type !== "provider_turn.updated") throw new Error("no root turn");
      const identity = {
        threadId,
        runId: RunId.make(`run:${threadId}:1`),
        attemptId: RunAttemptId.make(`attempt:${threadId}:1`),
        providerThreadId: rootTurn.providerTurn.providerThreadId,
      };
      const routed = events.reduce(
        (state, event) => routeProviderEvent(event, identity, state)[1],
        makeProviderEventRoutingState({ identity, providerTurnId: rootTurn.providerTurn.id }),
      );
      assert.isTrue(routed.rootTurnEnded);
      assert.isTrue(routed.ownedThreadIds.has(nested.childThreadId!));
      // The grandchild shows while it runs, not only once the gateway's follow-up turn starts.
      const firstNested = events.findIndex(
        (event) => event.type === "subagent.updated" && event.subagent.id === nested.id,
      );
      const followUp = events.findIndex(
        (event, index) =>
          index > firstNested &&
          event.type === "provider_turn.updated" &&
          event.providerTurn.status === "running",
      );
      assert.isAbove(firstNested, 0);
      assert.isAbove(followUp, firstNested);
      // The gateway wakes the agent for its own child; the grandchild reported to that child.
      assert.deepEqual((yield* Queue.take(offers)).notification, {
        source: { kind: "subagent", childThreadId: parent.childThreadId! },
        outcome: "completed",
        summary: `Subagent "${goal}" finished`,
      });
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("reopens a finished child that a later run continues, in its own thread", () =>
    Effect.gen(function* () {
      const goal = "Reply with exactly: A_FIRST";
      const followUp = "Reply with exactly: A_SECOND";
      const child = {
        goal,
        subagent_id: "sa-0-a",
        child_session_id: "20261106_101500_a",
        task_index: 0,
        task_count: 1,
        depth: 0,
      };
      const progress = (toolCallId: string, hermesDelegation: Record<string, unknown>) =>
        ({
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "in_progress",
          rawOutput: { hermesDelegation: { ...child, ...hermesDelegation } },
        }) as const;
      const call = (
        toolCallId: string,
        rawInput: Record<string, unknown>,
      ): ReadonlyArray<EffectAcpSchema.SessionUpdate> => {
        const dispatched = { status: "dispatched", mode: "background", subagent_ids: ["sa-0-a"] };
        return [
          {
            sessionUpdate: "tool_call",
            toolCallId,
            title: "delegate_task",
            kind: "execute",
            rawInput,
          },
          progress(toolCallId, { event: "subagent.spawn_requested", model: "claude-haiku-4-5" }),
          {
            sessionUpdate: "tool_call_update",
            toolCallId,
            kind: "execute",
            status: "completed",
            rawOutput: dispatched,
          },
          // The background worker begins.
          progress(toolCallId, { event: "subagent.start" }),
        ];
      };
      const offers = yield* Queue.unbounded<ProviderContinuationRequest>();
      const { threadId, events } = yield* runMockTurn({
        name: "delegate-continue",
        mockEnvironment: {},
        promptUpdates: [
          ...call("toolu_spawn", { tasks: [{ goal, model: "claude-haiku-4-5" }] }),
          progress("toolu_spawn", {
            event: "subagent.complete",
            status: "completed",
            summary: "A_FIRST",
          }),
        ],
        // A later run sends the finished child a follow-up; it answers after that run settled.
        followUpPromptUpdates: [
          ...call("toolu_continue", {
            action: "continue",
            subagent_id: "sa-0-a",
            message: followUp,
          }),
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "RESUMED" } },
        ],
        idleUpdates: [
          progress("toolu_continue", {
            event: "subagent.complete",
            status: "completed",
            summary: "A_SECOND",
          }),
          // The gateway's own turn hands the new answer back.
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "A_RESUME_REPORTED" },
          },
        ],
        continuationRequests: {
          offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
        },
        runContinuation: true,
      });
      const updates = events.flatMap((event) =>
        event.type === "subagent.updated" ? [event.subagent] : [],
      );
      assert.deepEqual(new Set(updates.map((subagent) => subagent.id)).size, 1);
      const statuses = updates.map((subagent) => subagent.status);
      const firstCompleted = statuses.indexOf("completed");
      assert.isAtLeast(firstCompleted, 0);
      assert.isAbove(statuses.lastIndexOf("running"), firstCompleted);
      const subagent = updates.at(-1)!;
      assert.equal(subagent.status, "completed");
      assert.equal(subagent.result, "A_SECOND");
      assert.equal(subagent.model, "claude-haiku-4-5");
      assert.equal(
        subagent.runId,
        RunId.make(`run:${threadId}:2`),
        "the subagent moves to the run that continued it",
      );
      assert.deepEqual((yield* Queue.take(offers)).notification, {
        source: { kind: "subagent", childThreadId: subagent.childThreadId! },
        outcome: "completed",
        summary: `Subagent "${goal}" finished`,
      });
      const childMessages = new Map(
        events.flatMap((event) =>
          event.type === "message.updated" && event.message.threadId === subagent.childThreadId
            ? [[event.message.id, `${event.message.role}:${event.message.text}`]]
            : [],
        ),
      );
      assert.deepEqual(
        [...childMessages.values()],
        [`user:${goal}`, "assistant:A_FIRST", `user:${followUp}`, "assistant:A_SECOND"],
      );
      const childThread = events.find(
        (event) =>
          event.type === "app_thread.created" && event.appThread.id === subagent.childThreadId,
      );
      assert.equal(
        childThread?.type === "app_thread.created" && childThread.appThread.modelSelection.model,
        "claude-haiku-4-5",
      );
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("nests a grandchild a background child launches after the turn settled", () =>
    Effect.gen(function* () {
      const toolCallId = "toolu_delegate_nested_after_turn";
      const goal = "Spawn one subagent that replies Hello";
      const child = {
        goal,
        subagent_id: "sa-0-nested",
        task_index: 0,
        task_count: 1,
        depth: 0,
      };
      const grandchild = {
        goal: "Reply with exactly: Hello",
        subagent_id: "sa-0-grand",
        parent_id: "sa-0-nested",
        task_index: 0,
        task_count: 1,
        depth: 1,
      };
      const progress = (hermesDelegation: Record<string, unknown>) =>
        ({
          sessionUpdate: "tool_call_update",
          toolCallId,
          status: "in_progress",
          rawOutput: { hermesDelegation },
        }) as const;
      const dispatched = { status: "dispatched", mode: "background", count: 1, goals: [goal] };
      const offers = yield* Queue.unbounded<ProviderContinuationRequest>();
      const { events } = yield* runMockTurn({
        name: "delegate-nested-after-turn",
        mockEnvironment: {},
        promptUpdates: [
          {
            sessionUpdate: "tool_call",
            toolCallId,
            title: `delegate_task: 1 tasks: ${goal}`,
            kind: "execute",
            rawInput: { action: "spawn", tasks: [{ goal, role: "orchestrator" }] },
            content: [
              {
                type: "content",
                content: { type: "text", text: `Delegating 1 tasks\n\n1. ${goal}` },
              },
            ],
          },
          progress({ ...child, event: "subagent.start" }),
          {
            sessionUpdate: "tool_call_update",
            toolCallId,
            kind: "execute",
            status: "completed",
            rawOutput: dispatched,
            content: [
              { type: "content", content: { type: "text", text: JSON.stringify(dispatched) } },
            ],
          },
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "It is running in the background." },
          },
        ],
        idleUpdates: [
          progress({ ...grandchild, event: "subagent.spawn_requested" }),
          progress({
            ...grandchild,
            event: "subagent.complete",
            status: "completed",
            summary: "Hello",
          }),
          progress({ ...child, event: "subagent.complete", status: "completed", summary: "Hello" }),
          { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } },
        ],
        continuationRequests: {
          offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
        },
        runContinuation: true,
      });
      const latest = new Map<string, OrchestrationV2Subagent>();
      for (const event of events) {
        if (event.type === "subagent.updated")
          latest.set(String(event.subagent.id), event.subagent);
      }
      const parent = [...latest.values()].find((subagent) => subagent.title === goal);
      const nested = [...latest.values()].find((subagent) => subagent.title === grandchild.goal);
      assert.isDefined(parent);
      assert.isDefined(nested);
      assert.equal(nested.threadId, parent.childThreadId);
      assert.equal(nested.status, "completed");
      assert.equal(parent.status, "completed");
      const nestedRow = events.findLast(
        (event) => event.type === "turn_item.updated" && event.turnItem.nodeId === nested.id,
      );
      if (nestedRow?.type !== "turn_item.updated") throw new Error("no nested row");
      assert.equal(nestedRow.turnItem.threadId, parent.childThreadId);
      assert.equal(nestedRow.turnItem.status, "completed");
      const nestedReplies = events.flatMap((event) =>
        event.type === "message.updated" &&
        event.message.threadId === nested.childThreadId &&
        event.message.role === "assistant"
          ? [event.message.text]
          : [],
      );
      assert.deepEqual(nestedReplies, ["Hello"]);
      // The grandchild shows while it runs, not only once the gateway's follow-up turn starts.
      const firstNested = events.findIndex(
        (event) => event.type === "subagent.updated" && event.subagent.id === nested.id,
      );
      const followUp = events.findIndex(
        (event, index) =>
          index > firstNested &&
          event.type === "provider_turn.updated" &&
          event.providerTurn.status === "running",
      );
      assert.isAbove(firstNested, 0);
      assert.isAbove(followUp, firstNested);
      // The grandchild's end goes back to the child; only the child's end wakes the agent.
      assert.deepEqual((yield* Queue.take(offers)).notification, {
        source: { kind: "subagent", childThreadId: parent.childThreadId! },
        outcome: "completed",
        summary: `Subagent "${goal}" finished`,
      });
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect(
    "lists the commands that will wake Hermes and holds the marked ones until they end",
    () =>
      Effect.gen(function* () {
        let matched: ReadonlyArray<string> = [];
        const { events } = yield* runMockTurn({
          name: "background-wait-exit",
          mockEnvironment: {},
          promptUpdates: [
            ...hermesBackgroundStart({
              toolCallId: "tc-tests",
              processId: TESTS_PROC,
              notify: true,
            }),
            // No completion wake is armed, so nothing could release a hold on it.
            ...hermesBackgroundStart({ toolCallId: "tc-dev", processId: DEV_PROC, notify: false }),
          ],
          afterTurn: ({ session, providerThread }) =>
            Effect.gen(function* () {
              ({ matched } = yield* session.awaitBackgroundTasks!({
                providerThread,
                taskIds: [TESTS_PROC, DEV_PROC],
                awaited: true,
              }));
            }).pipe(Effect.orDie),
          followUpPromptUpdates: [
            {
              sessionUpdate: "tool_call",
              toolCallId: "tc-wait",
              title: "process_manage: wait aaaa1111",
              kind: "other",
              // Hermes takes any unique prefix, and its `wait` result omits the id.
              rawInput: { action: "wait", session_id: "aaaa1111" },
            },
            {
              sessionUpdate: "tool_call_update",
              toolCallId: "tc-wait",
              kind: "other",
              status: "completed",
              content: [
                {
                  type: "content",
                  content: {
                    type: "text",
                    text: "process_manage result\n- **status:** exited\n- **exit_code:** 0",
                  },
                },
              ],
            },
          ],
        });
        assert.deepEqual(matched, [TESTS_PROC]);
        const rosters = providerThreadRosters(events);
        const listed = rosters.find((roster) => roster.length > 0);
        assert.deepEqual(listed, [
          { taskId: TESTS_PROC, kind: "command", description: "pnpm test" },
        ]);
        assert.isFalse(backgroundWorkHoldsCompletion(listed ?? []));
        const held = rosters.find((roster) => roster.some((task) => task.awaited === true));
        assert.deepEqual(held, [
          { taskId: TESTS_PROC, kind: "command", awaited: true, description: "pnpm test" },
        ]);
        assert.isTrue(backgroundWorkHoldsCompletion(held ?? []));
        assert.deepEqual(rosters.at(-1), []);
      }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("keeps the root thread subscribed while a command that will wake Hermes runs", () =>
    Effect.gen(function* () {
      let pending: boolean | undefined;
      yield* runMockTurn({
        name: "background-root-probe",
        mockEnvironment: {},
        promptUpdates: hermesBackgroundStart({
          toolCallId: "tc-tests",
          processId: TESTS_PROC,
          notify: true,
        }),
        afterTurn: ({ session, providerThread }) =>
          Effect.gen(function* () {
            pending = yield* session.hasPendingBackgroundWorkForThread!(providerThread);
          }),
      });
      assert.isTrue(pending);
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  // Hermes's wake names no process: it releases every listed one, and names a lone one.
  it.effect.each([
    {
      name: "one",
      processIds: [TESTS_PROC],
      notification: {
        source: { kind: "command", commandCount: 1 },
        outcome: "unknown",
        summary: 'Command "pnpm test" finished',
      },
    },
    { name: "two", processIds: [TESTS_PROC, DEV_PROC], notification: undefined },
  ] as const)("releases $name listed command(s) when Hermes wakes the agent", (row) =>
    Effect.gen(function* () {
      const offers = yield* Queue.unbounded<ProviderContinuationRequest>();
      const { events } = yield* runMockTurn({
        name: `background-wake-${row.name}`,
        mockEnvironment: {},
        promptUpdates: row.processIds.flatMap((processId) =>
          hermesBackgroundStart({ toolCallId: `tc-${processId}`, processId, notify: true }),
        ),
        idleUpdates: [
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Tests passed." },
          },
        ],
        continuationRequests: {
          offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
        },
        runContinuation: true,
      });
      assert.deepEqual((yield* Queue.take(offers)).notification, row.notification);
      const firstTerminal = events.findIndex((event) => event.type === "turn.terminal");
      assert.lengthOf(
        providerThreadRosters(events.slice(0, firstTerminal)).at(-1) ?? [],
        row.processIds.length,
      );
      const afterRoot = events
        .slice(firstTerminal + 1)
        .flatMap((event) =>
          event.type === "provider_thread.updated" ? [event.providerThread] : [],
        );
      // The release lands between runs, on a thread the root run settled idle.
      assert.equal(afterRoot[0]?.status, "idle");
      assert.deepEqual(
        afterRoot.map((providerThread) => providerThread.pendingBackgroundTasks ?? []),
        afterRoot.map(() => []),
      );
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  // Patched Hermes re-reads its processes as the wake starts, so the exit is reported first.
  it.effect.each([
    { exitCode: 0, outcome: "completed", summary: 'Command "pnpm test" finished (exit 0)' },
    { exitCode: 3, outcome: "failed", summary: 'Command "pnpm test" failed (exit 3)' },
  ] as const)("names the command whose reported exit $exitCode woke Hermes", (row) =>
    Effect.gen(function* () {
      const offers = yield* Queue.unbounded<ProviderContinuationRequest>();
      const tests = { toolCallId: "tc-tests", processId: TESTS_PROC, command: "pnpm test" };
      const lint = { toolCallId: "tc-lint", processId: DEV_PROC, command: "pnpm lint" };
      const { events } = yield* runMockTurn({
        name: `background-exit-${row.exitCode}`,
        mockEnvironment: {},
        promptUpdates: [tests, lint].flatMap((process) => [
          ...hermesBackgroundStart({ ...process, notify: true }),
          { process: { ...process, status: "running" as const } },
        ]),
        idleUpdates: [
          { process: { ...tests, status: "exited", exitCode: row.exitCode, reason: "exited" } },
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "The tests are done." },
          },
        ],
        continuationRequests: {
          offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
        },
        runContinuation: true,
      });
      assert.deepEqual((yield* Queue.take(offers)).notification, {
        source: { kind: "command", commandCount: 1 },
        outcome: row.outcome,
        summary: row.summary,
      });
      const wake = events.findLastIndex(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      assert.deepEqual(
        providerThreadRosters(events.slice(0, wake))
          .at(-1)
          ?.map((task) => task.taskId),
        [TESTS_PROC, DEV_PROC],
      );
      assert.deepEqual(providerThreadRosters(events).at(-1), [
        { taskId: DEV_PROC, kind: "command", description: "pnpm lint" },
      ]);
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  // Another command's wake can join a queued run, and then none of its own would clear it.
  it.effect.each([
    { name: "keeps it listed until the wake that carries it starts", queuedFirst: false },
    { name: "clears it at once when another wake is already queued", queuedFirst: true },
  ] as const)("a second command's exit $name", (row) =>
    Effect.gen(function* () {
      const offers = yield* Queue.unbounded<ProviderContinuationRequest>();
      const tests = { toolCallId: "tc-tests", processId: TESTS_PROC, command: "pnpm test" };
      const lint = { toolCallId: "tc-lint", processId: DEV_PROC, command: "pnpm lint" };
      const lintExit = {
        process: { ...lint, status: "exited", exitCode: 0, reason: "exited" },
      } as const;
      const { events } = yield* runMockTurn({
        name: `background-second-exit-${row.queuedFirst}`,
        mockEnvironment: {},
        promptUpdates: [tests, lint].flatMap((process) => [
          ...hermesBackgroundStart({ ...process, notify: true }),
          { process: { ...process, status: "running" as const } },
        ]),
        idleUpdates: [
          { process: { ...tests, status: "exited", exitCode: 0, reason: "exited" } },
          ...(row.queuedFirst ? [] : [lintExit]),
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "The tests are done." },
          },
          ...(row.queuedFirst ? [lintExit] : []),
        ],
        continuationRequests: {
          offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
        },
        runContinuation: true,
      });
      assert.equal(
        (yield* Queue.take(offers)).notification?.summary,
        row.queuedFirst
          ? 'Command "pnpm test" finished (exit 0)'
          : 'Command "pnpm test" (exit 0) and command "pnpm lint" (exit 0) finished',
      );
      const wake = events.findLastIndex(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      );
      const listed = (from: number, to?: number) =>
        providerThreadRosters(events.slice(from, to)).map((roster) =>
          roster.map((task) => task.taskId),
        );
      assert.deepEqual(
        listed(0, wake).at(-1),
        row.queuedFirst ? [TESTS_PROC] : [TESTS_PROC, DEV_PROC],
      );
      assert.isTrue(listed(wake).every((taskIds) => taskIds.length === 0));
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect.each([
    { name: "Hermes stays silent past the quiet limit", stop: false },
    { name: "Stop", stop: true },
  ] as const)("releases an exited command whose wake never came on $name", (row) =>
    Effect.gen(function* () {
      const tests = { toolCallId: "tc-tests", processId: TESTS_PROC, command: "pnpm test" };
      const pending: Array<boolean> = [];
      const { stops } = yield* runMockTurn({
        name: `background-exit-unwoken-${row.stop}`,
        mockEnvironment: {},
        continuationRequests: { offer: () => Effect.void },
        promptUpdates: [
          ...hermesBackgroundStart({ ...tests, notify: true }),
          { process: { ...tests, status: "running" } },
          { process: { ...tests, status: "exited", exitCode: 0, reason: "exited" } },
        ],
        afterTurn: ({ session, providerThread, events }) =>
          Effect.gen(function* () {
            const listed = session.hasPendingBackgroundWork!;
            pending.push(yield* listed);
            if (row.stop) {
              const turn = events.findLast((event) => event.type === "provider_turn.updated");
              assert(turn?.type === "provider_turn.updated");
              yield* TestClock.adjust("1 second");
              yield* session.interruptTurn({
                providerThread,
                providerTurnId: turn.providerTurn.id,
                requestRuntimeRestart: true,
              });
            } else {
              yield* TestClock.adjust("119 seconds");
              pending.push(yield* listed);
              yield* TestClock.adjust("1 second");
            }
            pending.push(yield* listed);
          }).pipe(Effect.orDie),
      });
      assert.deepEqual(pending, row.stop ? [true, false] : [true, true, false]);
      // It already ended, so Stop has nothing to ask Hermes to kill.
      assert.deepEqual(stops, []);
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  // They run in the Hermes gateway, which neither the turn's cancel nor its viewer's exit reaches.
  it.effect.each([
    { name: "reads as stopped once Hermes confirms it", confirms: true, status: "interrupted" },
    {
      name: "reads as stopped once Hermes confirms it, with the turn still running",
      confirms: true,
      running: true,
      status: "interrupted",
    },
    { name: "never reads as stopped while Hermes says one runs", confirms: false, status: "idle" },
    { name: "never reads as stopped without the patch", status: "idle" },
  ] as const)("a background subagent $name on Stop", (row) =>
    Effect.gen(function* () {
      const dispatched = delegationFixture.cases.find((item) => item.name === "dispatched")!;
      const settled = yield* Deferred.make<OrchestrationV2Subagent>();
      const running = "running" in row;
      const { events, subagentStops, sessionId } = yield* runMockTurn({
        name: `subagent-stop-${row.name.replaceAll(" ", "-")}`,
        mockEnvironment: {},
        // As the driver wires it: without a sink nothing outlives the turn.
        continuationRequests: { offer: () => Effect.void },
        promptUpdates: [
          { ...dispatched.start, rawInput: dispatched.args } as EffectAcpSchema.SessionUpdate,
          { ...dispatched.complete, rawOutput: dispatched.result } as EffectAcpSchema.SessionUpdate,
        ],
        stopFirstTurn: running,
        subagentsStop: {
          ...("confirms" in row ? { confirms: row.confirms } : {}),
          // Hermes sends each child's end ahead of its answer.
          updates: !("confirms" in row && row.confirms)
            ? []
            : [
                {
                  sessionUpdate: "tool_call_update",
                  toolCallId: dispatched.start.toolCallId,
                  status: "in_progress",
                  rawOutput: {
                    hermesDelegation: {
                      event: "subagent.complete",
                      subagent_id: "sa-0-test1234",
                      task_index: 0,
                      status: "interrupted",
                    },
                  },
                },
              ],
        },
        afterTurn: ({ session, providerThread, events }) =>
          Effect.gen(function* () {
            if (running) return;
            const turn = events.findLast((event) => event.type === "provider_turn.updated");
            assert(turn?.type === "provider_turn.updated");
            // The turn goes on settling past its terminal event.
            yield* TestClock.adjust("1 second");
            yield* session.interruptTurn({
              providerThread,
              providerTurnId: turn.providerTurn.id,
              requestRuntimeRestart: true,
            });
            const ended = yield* session.events.pipe(
              Stream.filter((event) => event.type === "subagent.updated"),
              Stream.runHead,
            );
            assert(Option.isSome(ended));
            yield* Deferred.succeed(settled, ended.value.subagent);
          }).pipe(Effect.orDie),
      });
      const last = events.findLast((event) => event.type === "subagent.updated");
      assert(last?.type === "subagent.updated");
      const subagent = running ? last.subagent : yield* Deferred.await(settled);
      assert.deepEqual(subagentStops, [{ sessionId }]);
      assert.equal(subagent.status, row.status);
      assert.equal(
        subagent.result?.includes("may still be running") === true,
        row.status === "idle",
      );
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("keeps a running command listed when a background subagent wakes Hermes", () =>
    Effect.gen(function* () {
      const dispatched = delegationFixture.cases.find((item) => item.name === "dispatched")!;
      const offers = yield* Queue.unbounded<ProviderContinuationRequest>();
      const { events } = yield* runMockTurn({
        name: "background-wake-subagent",
        mockEnvironment: {},
        promptUpdates: [
          ...hermesBackgroundStart({ toolCallId: "tc-tests", processId: TESTS_PROC, notify: true }),
          { ...dispatched.start, rawInput: dispatched.args } as EffectAcpSchema.SessionUpdate,
          { ...dispatched.complete, rawOutput: dispatched.result } as EffectAcpSchema.SessionUpdate,
        ],
        idleUpdates: [
          {
            sessionUpdate: "tool_call_update",
            toolCallId: dispatched.start.toolCallId,
            status: "in_progress",
            rawOutput: {
              hermesDelegation: {
                event: "subagent.complete",
                subagent_id: "sa-0-test1234",
                delegation_id: "deleg_test1234",
                task_index: 0,
                status: "completed",
                summary: "Parser reviewed.",
              },
            },
          },
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "The review is in." },
          },
        ],
        continuationRequests: {
          offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
        },
        runContinuation: true,
      });
      assert.notEqual((yield* Queue.take(offers)).notification?.source.kind, "command");
      assert.deepEqual(providerThreadRosters(events).at(-1), [
        { taskId: TESTS_PROC, kind: "command", description: "pnpm test" },
      ]);
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("a Stop for an earlier turn leaves the running turn's processes alone", () =>
    Effect.gen(function* () {
      const dev = { toolCallId: "tc-dev", processId: DEV_PROC, command: "pnpm dev" };
      let stopFirstTurn: Effect.Effect<void> = Effect.void;
      const { stops } = yield* runMockTurn({
        name: "background-stale-stop",
        mockEnvironment: {},
        promptUpdates: [
          ...hermesBackgroundStart({ ...dev, notify: true }),
          { process: { ...dev, status: "running" } },
        ],
        stopReports: [{ process: { ...dev, status: "exited", reason: "killed" } }],
        afterTurn: ({ session, providerThread, events }) =>
          Effect.sync(() => {
            const turn = events.findLast((event) => event.type === "provider_turn.updated");
            assert(turn?.type === "provider_turn.updated");
            stopFirstTurn = session
              .interruptTurn({
                providerThread,
                providerTurnId: turn.providerTurn.id,
                requestRuntimeRestart: true,
              })
              .pipe(Effect.orDie);
          }),
        followUpPromptUpdates: [{ during: Effect.suspend(() => stopFirstTurn) }],
      });
      assert.deepEqual(stops, []);
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("lists every process Hermes reports until Hermes reports its exit", () =>
    Effect.gen(function* () {
      const offers = yield* Queue.unbounded<ProviderContinuationRequest>();
      const tests = { toolCallId: "tc-tests", processId: TESTS_PROC, command: "pnpm test" };
      const dev = { toolCallId: "tc-dev", processId: DEV_PROC, command: "pnpm dev" };
      let matched: ReadonlyArray<string> = [];
      const { events } = yield* runMockTurn({
        name: "background-process-reports",
        mockEnvironment: {},
        promptUpdates: [
          ...hermesBackgroundStart({ ...tests, notify: true }),
          { process: { ...tests, status: "running" } },
          ...hermesBackgroundStart({ ...dev, notify: false }),
          { process: { ...dev, status: "running" } },
          // A result that says the agent let go of it is not its exit.
          {
            sessionUpdate: "tool_call",
            toolCallId: "tc-handoff",
            title: "process_manage: handoff",
            kind: "other",
            rawInput: { action: "handoff", session_id: DEV_PROC },
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-handoff",
            kind: "other",
            status: "completed",
            content: [
              {
                type: "content",
                content: { type: "text", text: "process_manage result\n- **status:** handed_off" },
              },
            ],
          },
        ],
        afterTurn: ({ session, providerThread }) =>
          Effect.gen(function* () {
            ({ matched } = yield* session.awaitBackgroundTasks!({
              providerThread,
              taskIds: [TESTS_PROC, DEV_PROC],
              awaited: true,
            }));
          }).pipe(Effect.orDie),
        idleUpdates: [
          {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Tests passed." },
          },
        ],
        continuationRequests: {
          offer: (request) => Queue.offer(offers, request).pipe(Effect.asVoid),
        },
        runContinuation: true,
        afterContinuationUpdates: [
          { process: { ...tests, status: "exited", exitCode: 0, reason: "exited" } },
          { process: { ...dev, status: "exited", reason: "lost" } },
        ],
      });
      // Nothing wakes Hermes when the dev server ends, so its thread cannot hold on it.
      assert.deepEqual(matched, [TESTS_PROC]);
      // The dev server arms no wake, so the wake can only be the test run's.
      assert.deepEqual((yield* Queue.take(offers)).notification, {
        source: { kind: "command", commandCount: 1 },
        outcome: "unknown",
        summary: 'Command "pnpm test" finished',
      });
      const listedTests = {
        taskId: TESTS_PROC,
        kind: "command",
        description: "pnpm test",
      } as const;
      const listedDev = { taskId: DEV_PROC, kind: "command", description: "pnpm dev" } as const;
      const rosters = providerThreadRosters(events);
      // The wake releases neither: only a report says which process ended.
      assert.deepEqual(rosters.slice(-3), [
        [{ ...listedTests, awaited: true }, listedDev],
        [listedDev],
        [],
      ]);
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  // Stop reaches the adapter after the turn ended too: it alone knows what still runs.
  it.effect.each([
    { name: "ends them once Hermes reports each exit", reported: true, exits: true },
    // The turn being stopped can start another while Hermes stops these; it is not waited on.
    {
      name: "does not wait on one Hermes reports meanwhile",
      reported: true,
      exits: true,
      late: true,
    },
    { name: "is not confirmed until Hermes reports each exit", reported: true, exits: false },
    // Stock Hermes: the wire stays as it was.
    { name: "sends a Hermes that reported none nothing", reported: false, exits: false },
  ] as const)("Stop on a thread with background processes $name", (row) =>
    Effect.gen(function* () {
      const dev = { toolCallId: "tc-dev", processId: DEV_PROC, command: "pnpm dev" };
      const stop = yield* Deferred.make<Exit.Exit<void, unknown>>();
      const listed = yield* Deferred.make<boolean>();
      const { stops, sessionId } = yield* runMockTurn({
        name: `background-stop-${row.name.replaceAll(" ", "-")}`,
        mockEnvironment: {},
        promptUpdates: [
          ...hermesBackgroundStart({ ...dev, notify: true }),
          ...(row.reported ? [{ process: { ...dev, status: "running" } } as const] : []),
        ],
        ...(row.reported && row.exits
          ? {
              stopReports: [
                ...("late" in row
                  ? [
                      {
                        process: {
                          toolCallId: "tc-late",
                          processId: TESTS_PROC,
                          command: "pnpm test",
                          status: "running",
                        },
                      } as const,
                    ]
                  : []),
                { process: { ...dev, status: "exited", reason: "killed" } },
              ],
            }
          : {}),
        afterTurn: ({ session, providerThread, events }) =>
          Effect.gen(function* () {
            const turn = events.findLast((event) => event.type === "provider_turn.updated");
            assert(turn?.type === "provider_turn.updated");
            const stopping = yield* session
              .interruptTurn({
                providerThread,
                providerTurnId: turn.providerTurn.id,
                requestRuntimeRestart: true,
              })
              .pipe(Effect.exit, Effect.forkScoped);
            yield* TestClock.adjust("10 seconds");
            yield* Deferred.succeed(stop, yield* Fiber.join(stopping));
            yield* Deferred.succeed(
              listed,
              yield* session.hasPendingBackgroundWorkForThread!(providerThread),
            );
          }),
      });
      const result = yield* Deferred.await(stop);
      assert.deepEqual(stops, row.reported ? [{ sessionId }] : []);
      if (row.reported) {
        assert.equal(Exit.isSuccess(result), row.exits);
        // A process Hermes has not reported ended stays listed.
        assert.equal(yield* Deferred.await(listed), !row.exits || "late" in row);
      }
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );
});

const TESTS_PROC = "proc_aaaa11112222";
const DEV_PROC = "proc_bbbb33334444";

/** A `terminal` background start as Hermes's gateway projects it to ACP viewers. */
const hermesBackgroundStart = (input: {
  readonly toolCallId: string;
  readonly processId: string;
  readonly notify: boolean;
}): ReadonlyArray<EffectAcpSchema.SessionUpdate> => {
  const command = input.notify ? "pnpm test" : "pnpm dev";
  const fields = [
    "- **output:** Background process started",
    `- **session_id:** ${input.processId}`,
    "- **pid:** 42",
    "- **exit_code:** 0",
    ...(input.notify ? ["- **notify_on_complete:** True"] : []),
  ];
  return [
    {
      sessionUpdate: "tool_call",
      toolCallId: input.toolCallId,
      title: `terminal: ${command}`,
      kind: "execute",
      content: [{ type: "content", content: { type: "text", text: `$ ${command}` } }],
    },
    {
      sessionUpdate: "tool_call_update",
      toolCallId: input.toolCallId,
      kind: "execute",
      status: "completed",
      content: [
        {
          type: "content",
          content: { type: "text", text: ["terminal result", ...fields].join("\n") },
        },
      ],
    },
  ];
};

const providerThreadRosters = (events: ReadonlyArray<ProviderAdapterEvent>) =>
  events.flatMap((event) =>
    event.type === "provider_thread.updated"
      ? [event.providerThread.pendingBackgroundTasks ?? []]
      : [],
  );

const hermesPromptError = (details: string) =>
  new EffectAcpErrors.AcpRequestError({
    code: -32603,
    errorMessage: "Internal error",
    data: { details },
  });
const GATEWAY_DISCONNECTED =
  "Gateway disconnected; turn outcome is unknown. Resume the printed session ID to check whether it completed or was interrupted; do not resend the work.";
const lostTurnRefusal = (state: string) =>
  `unknown_execution: do not resend accepted input; a turn in this session was lost when the gateway restarted and its outcome is unknown (${state}). Send \`/discard lost-1\` here (or \`hermes sessions discard s\` in a terminal), then continue.`;
const promptText = (payload: { readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock> }) =>
  payload.prompt.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");

/**
 * One running turn against the mock agent, whose handshake and `_hermes/steer` answer are
 * Hermes's: `steered` undefined is stock Hermes (no `_meta.hermes.steer`). The prompt runs
 * until `settle` completes.
 */
const openSteeringTurn = (steered: boolean | undefined) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const mockAgentPath = yield* path.fromFileUrl(
      new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
    );
    const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-hermes-v2-steer-" });
    const binaryPath = path.join(dir, "hermes");
    yield* fileSystem.writeFileString(
      binaryPath,
      `#!/bin/sh\nexec '${process.execPath}' '${mockAgentPath}' "$@"\n`,
    );
    yield* fileSystem.chmod(binaryPath, 0o755);
    const skill = path.join(dir, "skills", "deploy");
    yield* fileSystem.makeDirectory(skill, { recursive: true });
    yield* fileSystem.writeFileString(path.join(skill, "SKILL.md"), "---\nname: deploy\n---\n");
    const settings = hermesSettings(binaryPath);
    const environment = { ...process.env, HERMES_HOME: dir, T3_ACP_MODEL_IDS: "hermes-4:Hermes 4" };
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const steers: Array<unknown> = [];
    const settle = yield* Deferred.make<void>();
    type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
    const adapter = yield* makeHermesAdapterV2({
      instanceId,
      settings,
      environment,
      childProcessSpawner,
      selfInvocation: yield* resolveSelfInvocation(),
      makeRuntime: ({ runtimePolicy: _policy, ...runtimeInput }) =>
        makeHermesAcpRuntime({
          ...runtimeInput,
          hermesSettings: settings,
          environment,
          childProcessSpawner,
        }).pipe(
          Effect.map((runtime): Runtime => ({
            ...runtime,
            start: () =>
              runtime.start().pipe(
                Effect.map((started) =>
                  steered === undefined
                    ? started
                    : {
                        ...started,
                        initializeResult: {
                          ...started.initializeResult,
                          agentCapabilities: {
                            ...started.initializeResult.agentCapabilities,
                            _meta: { hermes: { steer: true } },
                          },
                        },
                      },
                ),
              ),
            request: (method, payload) =>
              method === "_hermes/steer"
                ? Effect.sync(() => steers.push(payload)).pipe(Effect.as({ steered }))
                : runtime.request(method, payload),
            prompt: (request) =>
              Deferred.await(settle).pipe(Effect.andThen(runtime.prompt(request))),
          })),
        ),
    });
    const threadId = ThreadId.make("hermes-v2-steer");
    const policy = runtimePolicy("approval-required");
    const modelSelection = { instanceId, model: "hermes-4" };
    const session = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make("hermes-v2-session-steer"),
      modelSelection,
      runtimePolicy: policy,
    });
    const providerThread = yield* session.ensureThread({
      threadId,
      modelSelection,
      runtimePolicy: policy,
    });
    const turn = turnInput({
      threadId,
      providerThread,
      runtimePolicy: policy,
      now: yield* DateTime.now,
      model: modelSelection.model,
    });
    const running = yield* session.events.pipe(
      Stream.filter(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "running",
      ),
      Stream.take(1),
      Stream.runHead,
      Effect.forkScoped,
    );
    yield* session.startTurn(turn);
    const started = yield* Fiber.join(running);
    if (started._tag === "None" || started.value.type !== "provider_turn.updated") {
      return yield* Effect.die("the turn never started");
    }
    const steer = session.steerTurn({
      threadId,
      runId: turn.runId,
      providerThread,
      providerTurnId: started.value.providerTurn.id,
      message: {
        ...turn.message,
        messageId: MessageId.make("message:steer"),
        text: "also $deploy",
      },
    });
    return { session, steer, steers, settle };
  });

describe.skipIf(windowsHost)("Hermes active steering", () => {
  it.effect("steers the running turn natively once Hermes says it reads every steer it took", () =>
    Effect.gen(function* () {
      const { session, steer, steers, settle } = yield* openSteeringTurn(true);
      assert.isTrue(session.providerSession.capabilities.turns.supportsActiveSteering);
      assert.isFalse(session.providerSession.capabilities.turns.activeSteeringAcceptsAttachments);
      // Accepted while the prompt still runs: there is no delivery report to wait for.
      yield* steer;
      assert.deepEqual(steers, [
        {
          sessionId: "mock-session-1",
          text: 'also $deploy\n\n[The user invoked a skill in this message. Before doing anything else, call skill_view(name="deploy"), then follow the loaded instructions.]',
        },
      ]);
      yield* Deferred.succeed(settle, undefined);
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("fails a steer Hermes refused once the turn settles, so it becomes the next turn", () =>
    Effect.gen(function* () {
      const { steer, settle } = yield* openSteeringTurn(false);
      const refused = yield* Effect.forkScoped(Effect.exit(steer));
      yield* Deferred.succeed(settle, undefined);
      const exit = yield* Fiber.join(refused);
      assert.isTrue(Exit.isFailure(exit));
      assert.include(JSON.stringify(exit), "refused the steering message as it ended");
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("keeps restart steering against a Hermes without the steering patch", () =>
    Effect.gen(function* () {
      const { session, steer, steers, settle } = yield* openSteeringTurn(undefined);
      assert.isFalse(session.providerSession.capabilities.turns.supportsActiveSteering);
      assert.isTrue(session.providerSession.capabilities.turns.supportsSteeringByInterruptRestart);
      const exit = yield* Effect.exit(steer);
      assert.isTrue(Exit.isFailure(exit));
      assert.include(JSON.stringify(exit), "ProviderAdapterSteerRunUnsupportedError");
      assert.deepEqual(steers, []);
      yield* Deferred.succeed(settle, undefined);
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );
});

describe("Hermes prompts blocked by a lost gateway turn", () => {
  type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
  const fakeRuntime = (prompt: Runtime["prompt"]) =>
    discardLostHermesTurnsOnPrompt({
      prompt: ((payload, options) =>
        Effect.suspend(() => prompt(payload, options))) satisfies Runtime["prompt"],
      cancel: Effect.void,
      handleSessionUpdate: () => Effect.void,
    } as unknown as Runtime);

  it.effect("discards the lost turn and resends a prompt Hermes did not submit", () =>
    Effect.gen(function* () {
      const sent: Array<string> = [];
      const runtime = fakeRuntime((payload) => {
        const text = promptText(payload);
        sent.push(text);
        return sent.length === 1
          ? Effect.fail(hermesPromptError(lostTurnRefusal("nothing was submitted")))
          : Effect.succeed({ stopReason: "end_turn" as const });
      });
      const result = yield* runtime.prompt({ prompt: [{ type: "text", text: "continue" }] });
      assert.equal(result.stopReason, "end_turn");
      assert.deepEqual(sent, ["continue", "/discard lost-1", "continue"]);
    }),
  );

  it.effect.each([
    { during: "the refused prompt", at: 1, sent: ["continue"] },
    { during: "the discard", at: 2, sent: ["continue", "/discard lost-1"] },
  ])("sends nothing more after a Stop during $during", (row) =>
    Effect.gen(function* () {
      const sent: Array<string> = [];
      const runtime: Runtime = fakeRuntime((payload) => {
        sent.push(promptText(payload));
        const refused = sent.length === 1;
        return (sent.length === row.at ? runtime.cancel : Effect.void).pipe(
          Effect.andThen(
            refused
              ? Effect.fail(hermesPromptError(lostTurnRefusal("nothing was submitted")))
              : Effect.succeed({ stopReason: "end_turn" as const }),
          ),
        );
      });
      const result = yield* runtime.prompt({ prompt: [{ type: "text", text: "continue" }] });
      assert.equal(result.stopReason, "cancelled");
      assert.deepEqual(sent, row.sent);
    }),
  );

  it.effect("releases input Hermes queued behind the lost turn instead of failing it", () =>
    Effect.gen(function* () {
      const sent: Array<string> = [];
      const shown: Array<string> = [];
      let deliver: Parameters<Runtime["handleSessionUpdate"]>[0] = () => Effect.void;
      const runtime = discardLostHermesTurnsOnPrompt({
        prompt: ((payload) =>
          Effect.suspend(() => {
            sent.push(promptText(payload));
            if (sent.length > 1) return Effect.succeed({ stopReason: "end_turn" as const });
            // A stale `hermes acp` reconnects inside the prompt and announces the lost turn.
            const notice = lostTurnRefusal("nothing was submitted").replace(
              "unknown_execution: ",
              "",
            );
            return deliver({
              sessionId: "s",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: notice },
              },
            }).pipe(
              Effect.andThen(
                Effect.fail(hermesPromptError(lostTurnRefusal("your input is accepted and kept"))),
              ),
            );
          })) satisfies Runtime["prompt"],
        handleSessionUpdate: (handler: Parameters<Runtime["handleSessionUpdate"]>[0]) =>
          Effect.sync(() => {
            deliver = handler;
          }),
      } as unknown as Runtime);
      yield* runtime.handleSessionUpdate((notification) =>
        Effect.sync(() => {
          if (notification.update.sessionUpdate === "agent_message_chunk") shown.push("text");
        }),
      );
      const result = yield* runtime.prompt({ prompt: [{ type: "text", text: "continue" }] });
      // Discarding the lost turn runs the queued input; resending it would run it twice.
      assert.equal(result.stopReason, "end_turn");
      assert.deepEqual(sent, ["continue", "/discard lost-1"]);
      assert.deepEqual(shown, []);
    }),
  );

  it.effect("fails a prompt whose own running turn was lost", () =>
    Effect.gen(function* () {
      const sent: Array<string> = [];
      let deliver: Parameters<Runtime["handleSessionUpdate"]>[0] = () => Effect.void;
      const runtime = discardLostHermesTurnsOnPrompt({
        prompt: ((payload) =>
          Effect.suspend(() => {
            sent.push(promptText(payload));
            return deliver({
              sessionId: "s",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Working on it" },
              },
            }).pipe(
              Effect.andThen(
                Effect.fail(hermesPromptError(lostTurnRefusal("your input is accepted and kept"))),
              ),
            );
          })) satisfies Runtime["prompt"],
        handleSessionUpdate: (handler: Parameters<Runtime["handleSessionUpdate"]>[0]) =>
          Effect.sync(() => {
            deliver = handler;
          }),
      } as unknown as Runtime);
      yield* runtime.handleSessionUpdate(() => Effect.void);
      const exit = yield* Effect.exit(
        runtime.prompt({ prompt: [{ type: "text", text: "continue" }] }),
      );
      assert.isTrue(exit._tag === "Failure");
      assert.deepEqual(sent, ["continue"]);
    }),
  );

  const turnFailure = (failure: Record<string, unknown>) =>
    makeHermesAcpAdapterFlavor({ environment: {} } as unknown as Parameters<
      typeof makeHermesAcpAdapterFlavor
    >[0]).promptFailure?.(
      new EffectAcpErrors.AcpRequestError({
        code: -32603,
        errorMessage: "Internal error",
        data: { details: "admitted_turn_failed", hermes: { failure } },
      }),
    );

  it("reports why Hermes says a turn failed", () => {
    const resetsAt = "2100-01-01T00:00:00.000Z";
    const limited = turnFailure({ kind: "rate_limit", httpStatus: 429, resetsAt });
    assert.equal(limited?.class, "usage_limit");
    assert.equal(limited?.resetAt, resetsAt);
    assert.equal(limited?.code, "api_error_429");
    const classes: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
      [{ kind: "rate_limit", httpStatus: 429 }, "usage_limit"],
      [{ kind: "usage_window", httpStatus: 402, resetsAt }, "usage_limit"],
      [{ kind: "billing", httpStatus: 429, resetsAt }, "provider_error"],
      [{ kind: "upstream_rate_limit", httpStatus: 429 }, "provider_error"],
      [{ kind: "auth", httpStatus: 401 }, "permission_error"],
      [{ kind: "timeout" }, "transport_error"],
      [{ kind: "context_overflow", httpStatus: 400 }, "provider_error"],
      [{ kind: "model_not_found", httpStatus: 404 }, "provider_error"],
    ];
    for (const [failure, expected] of classes) {
      const mapped = turnFailure(failure);
      assert.equal(mapped?.class, expected, String(failure.kind));
      assert.equal(
        mapped?.resetAt ?? null,
        expected === "usage_limit" ? (failure.resetsAt ?? null) : null,
        String(failure.kind),
      );
      if (expected !== "usage_limit") assert.equal(mapped?.code, failure.kind);
      assert.notInclude(mapped?.message ?? "", "_");
    }
  });

  it.effect("reads a usage limit from a failed reply only when it names one", () =>
    Effect.gen(function* () {
      const failWith = (reply: string) => {
        let deliver: Parameters<Runtime["handleSessionUpdate"]>[0] = () => Effect.void;
        const runtime = readHermesLimitReply({
          prompt: () =>
            deliver({
              sessionId: "s",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: reply },
              },
            }).pipe(Effect.andThen(Effect.fail(hermesPromptError("admitted_turn_failed")))),
          handleSessionUpdate: (handler: Parameters<Runtime["handleSessionUpdate"]>[0]) =>
            Effect.sync(() => {
              deliver = handler;
            }),
        } as unknown as Runtime);
        return runtime
          .handleSessionUpdate(() => Effect.void)
          .pipe(
            Effect.andThen(runtime.prompt({ prompt: [{ type: "text", text: "go" }] })),
            Effect.flip,
            Effect.map(hermesPromptFailure),
          );
      };
      const spent = yield* failWith(
        "OpenRouter rate-limited every one of 3 attempts — its usage limit resets in 2h. Send /retry after that, or switch models with /model. To avoid this in future, add a backup provider with `hermes fallback add`.\n\nProvider said: HTTP 429: Rate limit exceeded\n\nLimit resets at 12:00 (in 2h 00m).",
      );
      assert.equal(spent.class, "usage_limit");
      assert.isUndefined(spent.resetAt);
      const proxySpent = yield* failWith(
        "custom reported it was overloaded on all 3 attempts — it looks temporarily unavailable. Wait a minute and send /retry.\n\nProvider said: HTTP 503: auth_unavailable: no auth available (providers=codex; blocked: quota cooldown (4); last upstream error: usage_limit_reached)",
      );
      assert.equal(proxySpent.class, "usage_limit");
      assert.isUndefined(proxySpent.resetAt);
      for (const ambiguous of [
        "custom reported it was overloaded on all 3 attempts — it looks temporarily unavailable. Wait a minute and send /retry.\n\nProvider said: HTTP 503: auth_unavailable: no auth available (providers=codex; blocked: quota cooldown (4))",
        "OpenRouter rate-limited every one of 3 attempts — it looks temporarily unavailable. Wait a minute and send /retry, or switch models with /model.\n\nProvider said: HTTP 429: slow down",
        "The docs say its usage limit resets in 2h.",
        "Billing or credits exhausted: HTTP 429: You exceeded your current quota\n\nLimit resets at 12:00 (in 2h 00m).",
      ]) {
        const failure = yield* failWith(ambiguous);
        assert.equal(failure.class, "provider_error", ambiguous);
        assert.notInclude(failure.message, "admitted_turn_failed");
      }
    }),
  );
});

describe("Hermes stop notices", () => {
  type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];

  it.effect("hides Hermes's stop notices after a Stop, never the agent's own text", () =>
    Effect.gen(function* () {
      const shown: Array<string> = [];
      let deliver: Parameters<Runtime["handleSessionUpdate"]>[0] = () => Effect.void;
      const runtime = hideHermesStopNotices({
        prompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
        cancel: Effect.void,
        handleSessionUpdate: (handler: Parameters<Runtime["handleSessionUpdate"]>[0]) =>
          Effect.sync(() => {
            deliver = handler;
          }),
      } as unknown as Runtime);
      yield* runtime.handleSessionUpdate((notification) =>
        Effect.sync(() => {
          const update = notification.update;
          if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
            shown.push(update.content.text);
          }
        }),
      );
      const say = (text: string) =>
        deliver({
          sessionId: "s",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
        });
      const notStarted = "Stopped before this turn started. Your message was not processed.";
      yield* runtime.prompt({ prompt: [{ type: "text", text: "quote it" }] });
      yield* say(notStarted);
      yield* runtime.cancel;
      yield* say(notStarted);
      yield* say("\n\nOperation interrupted: handling API error (RateLimitError: slow down).");
      yield* runtime.prompt({ prompt: [{ type: "text", text: "again" }] });
      yield* say("Operation interrupted: the agent's own words");
      assert.deepEqual(shown, [notStarted, "Operation interrupted: the agent's own words"]);
    }),
  );
});

describe("Hermes prompts refused while the gateway finishes its own turn", () => {
  type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
  const busyRuntime = (refuse: (sent: ReadonlyArray<string>) => Effect.Effect<boolean>) => {
    const sent: Array<string> = [];
    const runtime: Runtime = resendHermesPromptsRefusedBusy(
      {
        prompt: ((payload) =>
          Effect.suspend(() => {
            sent.push(promptText(payload));
            return refuse(sent).pipe(
              Effect.flatMap((busy) =>
                busy
                  ? Effect.fail(hermesPromptError("session_busy"))
                  : Effect.succeed({ stopReason: "end_turn" as const }),
              ),
            );
          })) satisfies Runtime["prompt"],
        cancel: Effect.void,
      } as unknown as Runtime,
      "0 millis",
    );
    return { runtime, sent };
  };
  const compress = { prompt: [{ type: "text" as const, text: "/compress" }] };

  it.effect("resends a command Hermes refused until its own turn ends, however long it runs", () =>
    Effect.gen(function* () {
      const refusals = 100;
      const { runtime, sent } = busyRuntime((sent) => Effect.succeed(sent.length <= refusals));
      const result = yield* runtime.prompt(compress);
      assert.equal(result.stopReason, "end_turn");
      assert.deepEqual(
        sent,
        Array.from({ length: refusals + 1 }, () => "/compress"),
      );
    }),
  );

  it.effect("does not resend a refused command after the turn is stopped", () =>
    Effect.gen(function* () {
      let stop: Effect.Effect<void> = Effect.void;
      const { runtime, sent } = busyRuntime(() => stop.pipe(Effect.as(true)));
      stop = runtime.cancel.pipe(Effect.orDie);
      const exit = yield* Effect.exit(runtime.prompt(compress));
      assert.isTrue(exit._tag === "Failure");
      assert.deepEqual(sent, ["/compress"]);
    }),
  );
});

describe.skipIf(windowsHost)("HermesAdapterV2 across a Hermes gateway restart", () => {
  it.effect(
    "explains the lost turn, then starts a fresh agent that clears it for the next message",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-hermes-restart-" });
        const binaryPath = path.join(dir, "hermes");
        yield* fileSystem.writeFileString(
          binaryPath,
          `#!/bin/sh\nexec '${process.execPath}' '${mockAgentPath}' "$@"\n`,
        );
        yield* fileSystem.chmod(binaryPath, 0o755);
        const settings = hermesSettings(binaryPath);
        const environment = { ...process.env, HERMES_HOME: dir };
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
        // Every `hermes acp` process the adapter starts, and the prompts each was sent.
        const spawned: Array<Array<string>> = [];
        let sessionId: string | undefined;
        const adapter = yield* makeHermesAdapterV2({
          instanceId,
          settings,
          environment,
          childProcessSpawner,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: ({ runtimePolicy: _policy, ...runtimeInput }) =>
            makeHermesAcpRuntime({
              ...runtimeInput,
              hermesSettings: settings,
              environment,
              childProcessSpawner,
            }).pipe(
              Effect.map((runtime): Runtime => {
                const prompts: Array<string> = [];
                const processIndex = spawned.push(prompts) - 1;
                const extensions: ExtNotificationHandlers = new Map();
                let deliver: Parameters<Runtime["handleSessionUpdate"]>[0] | undefined;
                const say = (text: string) =>
                  deliver!({
                    sessionId: sessionId!,
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text },
                    },
                  });
                return {
                  ...runtime,
                  handleSessionUpdate: (handler) =>
                    Effect.sync(() => {
                      deliver = handler;
                    }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                  handleExtNotification: recordExtNotifications(runtime, extensions),
                  prompt: (payload) =>
                    Effect.gen(function* () {
                      sessionId ??= (yield* runtime.start()).sessionId;
                      const text = promptText(payload);
                      prompts.push(text);
                      // The first process was attached when the gateway restarted mid-turn.
                      if (processIndex === 0) {
                        yield* extensions.get("_hermes/process")!({
                          sessionId,
                          toolCallId: "tc-dev",
                          processId: DEV_PROC,
                          command: "pnpm dev",
                          status: "running",
                        });
                        return yield* hermesPromptError(GATEWAY_DISCONNECTED);
                      }
                      if (text === "/discard lost-1") {
                        yield* say("Discarded the lost turn. Queued messages can continue.\n");
                        return { stopReason: "end_turn" as const };
                      }
                      if (!prompts.includes("/discard lost-1")) {
                        return yield* hermesPromptError(lostTurnRefusal("nothing was submitted"));
                      }
                      yield* say("Picking up where we left off.");
                      return { stopReason: "end_turn" as const };
                    }),
                };
              }),
            ),
        });
        const threadId = ThreadId.make("hermes-v2-gateway-restart");
        const policy = runtimePolicy("approval-required");
        const modelSelection = { instanceId, model: "hermes-4" };
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("hermes-v2-session-gateway-restart"),
          modelSelection,
          runtimePolicy: policy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: policy,
        });
        const runTurn = (ordinal: number) =>
          Effect.gen(function* () {
            yield* session.startTurn(
              turnInput({
                threadId,
                providerThread,
                runtimePolicy: policy,
                now: yield* DateTime.now,
                model: modelSelection.model,
                ordinal,
              }),
            );
            return Array.from(
              yield* session.events.pipe(
                Stream.takeUntil((event) => event.type === "turn.terminal"),
                Stream.runCollect,
              ),
            );
          });

        const lostTurn = yield* runTurn(1);
        const lost = lostTurn.at(-1);
        assert.equal(lost?.type === "turn.terminal" && lost.status, "failed");
        assert.deepEqual(providerThreadRosters(lostTurn).at(-1), [
          { taskId: DEV_PROC, kind: "command", description: "pnpm dev" },
        ]);
        assert.include(
          lost?.type === "turn.terminal" ? (lost.failure?.message ?? "") : "",
          "Hermes gateway restarted",
        );

        const next = yield* runTurn(2);
        const terminal = next.at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
        // A fresh process reads the lost turn on load, so nothing is queued behind it unseen.
        assert.equal(spawned.length, 2);
        // It never reports the exit of a process the first one reported running.
        assert.deepEqual(providerThreadRosters(next)[0], []);
        assert.deepEqual(
          spawned[1]!.map((text) => (text.includes("test prompt") ? "test prompt" : text)),
          ["test prompt", "/discard lost-1", "test prompt"],
        );
        const replies = next.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
            ? [event.turnItem.text]
            : [],
        );
        assert.include(replies.at(-1) ?? "", "Picking up where we left off.");
        assert.notInclude(replies.join("\n"), "Discarded the lost turn");
      }).pipe(Effect.provide(testLayer), Effect.scoped),
  );
});

describe("Hermes rollback", () => {
  it.effect("rewinds Hermes's own session by the user turns it kept after the target", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-hermes-rollback-" });
      const binaryPath = path.join(dir, "hermes");
      yield* fileSystem.writeFileString(
        binaryPath,
        `#!/bin/sh\nexec '${process.execPath}' '${mockAgentPath}' "$@"\n`,
      );
      yield* fileSystem.chmod(binaryPath, 0o755);
      const settings = hermesSettings(binaryPath);
      const environment = { ...process.env, HERMES_HOME: dir };
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const spawned: Array<Array<string>> = [];
      let sessionId: string | undefined;
      const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
      const adapter = yield* makeHermesAdapterV2({
        instanceId,
        settings,
        environment,
        childProcessSpawner,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: ({ runtimePolicy: _policy, ...runtimeInput }) =>
          makeHermesAcpRuntime({
            ...runtimeInput,
            hermesSettings: settings,
            environment,
            childProcessSpawner,
          }).pipe(
            Effect.map((runtime): Runtime => {
              const prompts: Array<string> = [];
              spawned.push(prompts);
              let deliver: Parameters<Runtime["handleSessionUpdate"]>[0] | undefined;
              const say = (text: string) =>
                deliver!({
                  sessionId: sessionId!,
                  update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
                });
              return {
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    deliver = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (payload) =>
                  Effect.gen(function* () {
                    sessionId ??= (yield* runtime.start()).sessionId;
                    const text = promptText(payload);
                    prompts.push(text);
                    // The gateway answers its own commands without admitting a turn.
                    if (text === "/undo 1") {
                      yield* say("Undid 1 turn (2 message(s)).\nRemoved message: test prompt\n");
                      return { stopReason: "end_turn" as const };
                    }
                    if (text.startsWith("/title")) {
                      yield* say("Session title set: renamed\n");
                      return { stopReason: "end_turn" as const };
                    }
                    yield* say("Done.");
                    return { stopReason: "end_turn" as const, usage };
                  }),
              };
            }),
          ),
      });
      const threadId = ThreadId.make("hermes-v2-rollback");
      const policy = runtimePolicy("approval-required");
      const modelSelection = { instanceId, model: "hermes-4" };
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("hermes-v2-session-rollback"),
        modelSelection,
        runtimePolicy: policy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: policy,
      });
      const runTurn = (ordinal: number, text = "test prompt") =>
        Effect.gen(function* () {
          const input = turnInput({
            threadId,
            providerThread,
            runtimePolicy: policy,
            now: yield* DateTime.now,
            model: modelSelection.model,
            ordinal,
          });
          yield* session.startTurn({ ...input, message: { ...input.message, text } });
          return Array.from(
            yield* session.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
            ),
          );
        });
      const events = [
        ...(yield* runTurn(1)),
        ...(yield* runTurn(2, "/title renamed")),
        ...(yield* runTurn(3)),
      ];
      const providerTurns = [
        ...new Map(
          events.flatMap((event) =>
            event.type === "provider_turn.updated"
              ? [[event.providerTurn.id, event.providerTurn] as const]
              : [],
          ),
        ).values(),
      ];
      const [first] = providerTurns;
      assert.isDefined(first);
      const recorded = events.findLast(
        (event) => event.type === "provider_thread.updated",
      )?.providerThread;
      assert.isDefined(recorded?.nativeMetadata?.deliveredInstructions);

      const rolledBack = yield* session.rollbackThread({
        providerThread: recorded ?? providerThread,
        providerThreadTurns: providerTurns,
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("checkpoint-hermes-rollback"),
          appRunOrdinal: 1,
          providerTurn: first,
        },
      });
      assert.deepEqual(rolledBack.providerThread.nativeThreadRef, providerThread.nativeThreadRef);
      // The undone turns may have carried T3's instructions, so a reopened session must resend them.
      assert.isUndefined(rolledBack.providerThread.nativeMetadata?.deliveredInstructions);
      const after = yield* runTurn(4);

      // `/title` kept no user turn in Hermes, so only turn 3 is undone, in the same process.
      assert.equal(spawned.length, 1);
      const prompts = spawned[0]!;
      assert.equal(prompts.at(-2), "/undo 1");
      assert.include(prompts.at(-1) ?? "", "<t3_code_instructions>");
      const texts = after.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "assistant_message"
          ? [event.turnItem.text]
          : [],
      );
      assert.notInclude(texts.join("\n"), "Undid");

      // Rolling back past only a gateway-answered turn sends no `/undo`.
      const lastProviderTurn = (turnEvents: ReadonlyArray<(typeof events)[number]>) =>
        turnEvents.findLast((event) => event.type === "provider_turn.updated")?.providerTurn;
      const kept = lastProviderTurn(after);
      const titled = lastProviderTurn(yield* runTurn(5, "/title again"));
      assert.isDefined(kept);
      assert.isDefined(titled);
      // Hermes's prompt usage is its session's running totals, never one turn's.
      assert.equal(kept?.turnTokenUsage?.usageStatus, "unavailable");
      yield* session.rollbackThread({
        providerThread,
        providerThreadTurns: [first, kept, titled],
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("checkpoint-hermes-rollback-title"),
          appRunOrdinal: 4,
          providerTurn: kept,
        },
      });
      assert.equal(prompts.at(-1), "/title again");
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("replaces the session when Hermes does not confirm the undo", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-hermes-undo-" });
      const threadId = ThreadId.make("hermes-v2-unconfirmed-undo");
      const policy = runtimePolicy("approval-required");
      const modelSelection = { instanceId, model: "hermes-4" };
      const sessionId = "hermes-session";
      const prompts: Array<string> = [];
      const adapter = yield* makeHermesAdapterV2({
        instanceId,
        settings: hermesSettings("hermes"),
        environment: { HERMES_HOME: home },
        childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (runtimeInput) =>
          makeFakeAcpRuntime({
            sessionId,
            onPrompt: (payload, _options, controller) =>
              Effect.gen(function* () {
                const text = promptText(payload);
                prompts.push(text);
                if (text.startsWith("/undo")) {
                  yield* controller.emitSessionUpdate(
                    {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "No user message to undo." },
                    },
                    sessionId,
                  );
                  return { stopReason: "end_turn" as const };
                }
                return {
                  stopReason: "end_turn" as const,
                  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
                };
              }),
          }).pipe(Effect.map((fake) => fake.attach(runtimeInput))),
      });
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("hermes-v2-session-unconfirmed-undo"),
        modelSelection,
        runtimePolicy: policy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: policy,
      });
      const runTurn = (ordinal: number) =>
        Effect.gen(function* () {
          yield* session.startTurn(
            turnInput({
              threadId,
              providerThread,
              runtimePolicy: policy,
              now: yield* DateTime.now,
              model: modelSelection.model,
              ordinal,
            }),
          );
          const events = yield* session.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          );
          return Array.from(events).findLast((event) => event.type === "provider_turn.updated")
            ?.providerTurn;
        });
      const kept = yield* runTurn(1);
      const undone = yield* runTurn(2);
      assert.isDefined(kept);
      assert.isDefined(undone);

      const rolledBack = yield* session.rollbackThread({
        providerThread,
        providerThreadTurns: [kept, undone],
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("checkpoint-hermes-unconfirmed-undo"),
          appRunOrdinal: 1,
          providerTurn: kept,
        },
      });
      assert.equal(prompts.at(-1), "/undo 1");
      // No native session left, so the next turn opens one and gets the kept turns as a handoff.
      assert.isNull(rolledBack.providerThread.nativeThreadRef);
      assert.equal(rolledBack.providerThread.status, "not_loaded");
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );
});

describe("Hermes reopened sessions", () => {
  it.effect("resend T3's instructions only when the replayed context lost them", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-hermes-reopen-" });
      const threadId = ThreadId.make("hermes-v2-reopen");
      const policy = runtimePolicy("full-access");
      const modelSelection = { instanceId, model: "hermes-4" };
      const sessionId = "hermes-session";
      /** One process: opens the session, runs a turn, and returns what Hermes was sent. */
      const runProcess = (
        ordinal: number,
        reopened?: {
          readonly providerThread: OrchestrationV2ProviderThread;
          readonly replay: ReadonlyArray<EffectAcpSchema.SessionUpdate>;
        },
      ) =>
        Effect.gen(function* () {
          let sent = "";
          const adapter = yield* makeHermesAdapterV2({
            instanceId,
            settings: hermesSettings("hermes"),
            environment: { HERMES_HOME: home },
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            selfInvocation: yield* resolveSelfInvocation(),
            makeRuntime: (runtimeInput) =>
              makeFakeAcpRuntime({
                sessionId,
                onStart: (controller) =>
                  Effect.forEach(reopened?.replay ?? [], (update) =>
                    controller.emitSessionUpdate(update, sessionId),
                  ).pipe(
                    Effect.as({
                      sessionId,
                      initializeResult: {
                        protocolVersion: 1,
                        agentCapabilities: { loadSession: true },
                      },
                      sessionSetupResult: {},
                      modelConfigId: undefined,
                    }),
                  ),
                onPrompt: (payload) =>
                  Effect.sync(() => {
                    // Hermes stores a prompt's text blocks as one message, joined by newlines.
                    sent = payload.prompt
                      .flatMap((block) => (block.type === "text" ? [block.text] : []))
                      .join("\n");
                    return { stopReason: "end_turn" as const };
                  }),
              }).pipe(Effect.map((fake) => fake.attach(runtimeInput))),
          });
          const session = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make(`hermes-v2-session-reopen-${ordinal}`),
            modelSelection,
            runtimePolicy: policy,
            ...(reopened === undefined ? {} : { initialNativeThreadId: sessionId }),
          });
          const providerThread =
            reopened === undefined
              ? yield* session.ensureThread({ threadId, modelSelection, runtimePolicy: policy })
              : yield* session.resumeThread({
                  providerThread: reopened.providerThread,
                  modelSelection,
                  runtimePolicy: policy,
                });
          yield* session.startTurn(
            turnInput({
              threadId,
              providerThread,
              runtimePolicy: policy,
              now: yield* DateTime.now,
              model: modelSelection.model,
              ordinal,
            }),
          );
          const events = Array.from(
            yield* session.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
            ),
          );
          const settled = events.findLast(
            (event) => event.type === "provider_thread.updated",
          )?.providerThread;
          return { sent, providerThread: settled ?? providerThread };
        }).pipe(Effect.scoped);
      const replayed = (
        text: string,
        meta?: { readonly [key: string]: Schema.Json },
      ): EffectAcpSchema.SessionUpdate => ({
        sessionUpdate: "user_message_chunk",
        content: { type: "text", text },
        ...(meta === undefined ? {} : { _meta: { hermes: meta } }),
      });

      const first = yield* runProcess(1);
      assert.include(first.sent, "<t3_code_instructions>");
      assert.include(first.sent, "<runtime_info>");
      const { providerThread } = first;

      const kept = yield* runProcess(2, { providerThread, replay: [replayed(first.sent)] });
      assert.equal(kept.sent, "test prompt");
      // The record survives a turn that carried nothing, so the next reopen can use it too.
      const keptAgain = yield* runProcess(3, {
        providerThread: kept.providerThread,
        replay: [replayed(first.sent), replayed(kept.sent)],
      });
      assert.equal(keptAgain.sent, "test prompt");

      // Hermes compressed the first turn away, or shows it only as an ask its model no longer sees.
      for (const replay of [
        [replayed("[CONTEXT COMPACTION] Summary of earlier turns", { compactionSummary: true })],
        [replayed(first.sent, { contentRefused: true })],
      ]) {
        const lost = yield* runProcess(4, { providerThread, replay });
        assert.include(lost.sent, "<t3_code_instructions>");
        assert.include(lost.sent, "<runtime_info>");
      }
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );
});

describe("Hermes permission modes", () => {
  const causeText = (error: unknown): string =>
    error instanceof Error ? `${error.message}\n${causeText(error.cause)}` : String(error);
  type FakeSession = { yolo: boolean; mode: string };

  /**
   * A Hermes whose sessions outlive its processes, as the shared gateway keeps them: each keeps the
   * bypass it was created with, unless `reopenFollowsLaunch` (the `acp-launch-yolo-resume` patch).
   */
  const makeHermes = Effect.fn("makeHermes")(function* (options: {
    readonly reopenFollowsLaunch?: boolean;
    /** T3 cannot tell whether this Hermes has the patch. */
    readonly patchUnknown?: boolean;
    readonly sessions?: Map<string, FakeSession>;
    readonly instanceId?: ProviderInstanceId;
    /** Runs once Hermes set the bypass of a session it reopens, before it replies. */
    readonly onReopened?: Effect.Effect<void>;
    readonly commandApproval?: boolean;
    readonly refusesMode?: (mode: string) => boolean;
    readonly asksOnPrompt?: boolean;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-hermes-modes-" });
    const sessions = options.sessions ?? new Map<string, FakeSession>();
    const prompted: Array<{ readonly session: string } & FakeSession> = [];
    const refused = new EffectAcpErrors.AcpRequestError({ code: -32603, errorMessage: "refused" });
    const configOptions = (mode: string): ReadonlyArray<EffectAcpSchema.SessionConfigOption> => [
      {
        id: "edit_approval_policy",
        name: "Edits",
        category: "mode",
        type: "select",
        currentValue: mode,
        options: ["ask", "workspace_session", "session"].map((value) => ({ value, name: value })),
      },
    ];
    const adapter = yield* makeHermesAdapterV2({
      instanceId: options.instanceId ?? instanceId,
      settings: hermesSettings("hermes"),
      environment: { HERMES_HOME: home },
      childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
      selfInvocation: yield* resolveSelfInvocation(),
      reopenFollowsLaunch: Effect.succeed(
        options.patchUnknown === true ? undefined : options.reopenFollowsLaunch === true,
      ),
      makeRuntime: (runtimeInput) => {
        const yolo =
          hermesSpawnEnvironment({}, runtimeInput.runtimePolicy).HERMES_YOLO_MODE === "1";
        const open = (id: string | undefined, controller: FakeAcpRuntimeController) =>
          Effect.gen(function* () {
            const sessionId = id ?? `hermes-${sessions.size + 1}`;
            const session = sessions.get(sessionId) ?? { yolo, mode: "ask" };
            if (options.reopenFollowsLaunch === true) session.yolo = yolo;
            sessions.set(sessionId, session);
            if (id !== undefined) yield* options.onReopened ?? Effect.void;
            yield* controller.emitConfigOptions(configOptions(session.mode));
            return {
              sessionId,
              initializeResult: {
                protocolVersion: 1,
                agentCapabilities: {
                  loadSession: true,
                  _meta: { command_approval: options.commandApproval === true },
                },
              },
              sessionSetupResult: {},
              modelConfigId: undefined,
            };
          });
        return makeFakeAcpRuntime({
          onStart: (controller) => open(runtimeInput.resumeSessionId, controller),
          onNewSession: (_activation, controller) => open(undefined, controller),
          onLoadSession: (sessionId, _activation, controller) => open(sessionId, controller),
          onSetMode: (mode, controller) =>
            Effect.gen(function* () {
              if (options.refusesMode?.(mode) === true) return yield* refused;
              sessions.get(controller.sessionId)!.mode = mode;
              yield* controller.emitConfigOptions(configOptions(mode));
              return {};
            }),
          onSetConfigOption: (configId, value, controller) =>
            Effect.gen(function* () {
              if (configId === "edit_approval_policy") {
                sessions.get(controller.sessionId)!.mode = String(value);
                yield* controller.emitConfigOptions(configOptions(String(value)));
              }
              return { configOptions: [] };
            }),
          onPrompt: (_payload, _promptOptions, controller) =>
            Effect.gen(function* () {
              const session = controller.sessionId;
              prompted.push({ session, ...sessions.get(session)! });
              if (options.asksOnPrompt === true) {
                yield* controller.requestPermission({
                  sessionId: session,
                  options: [
                    { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
                    { optionId: "allow_session", kind: "allow_always", name: "Allow for session" },
                    { optionId: "deny", kind: "reject_once", name: "Deny" },
                  ],
                  toolCall: { toolCallId: "perm-check-1", kind: "execute" },
                });
                yield* controller.emitSessionUpdate({
                  sessionUpdate: "session_info_update",
                  title: "Renamed",
                });
              }
              return { stopReason: "end_turn" as const };
            }),
        }).pipe(Effect.map((fake) => fake.attach(runtimeInput)));
      },
    });
    return { adapter, prompted };
  });

  /** Opens the thread's session and returns a turn runner that loads it as the server does. */
  const openThread = Effect.fn("openThread")(function* (
    adapter: Effect.Success<ReturnType<typeof makeHermes>>["adapter"],
    name: string,
    policy: ProviderAdapterRuntimePolicy,
    options?: { readonly reopened?: OrchestrationV2ProviderThread },
  ) {
    const threadId = ThreadId.make(`hermes-v2-${name}`);
    // Hermes's own mode sent as a model option must never win over the thread's mode.
    const modeOptions = [{ id: "edit_approval_policy", value: "session" }];
    const modelSelection = { instanceId, model: "hermes-4", options: modeOptions };
    const nativeId = options?.reopened?.nativeThreadRef?.nativeId;
    const session = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make(`hermes-v2-session-${name}`),
      modelSelection,
      runtimePolicy: policy,
      ...(nativeId == null ? {} : { initialNativeThreadId: nativeId }),
    });
    let ordinal = 0;
    let providerThread =
      options?.reopened ??
      (yield* session.ensureThread({ threadId, modelSelection, runtimePolicy: policy }));
    return Effect.fn("runTurn")(function* (
      runtimePolicy: ProviderAdapterRuntimePolicy,
      text = "test prompt",
    ) {
      ordinal += 1;
      const existing = providerThread;
      providerThread = yield* session
        .resumeThread({ providerThread: existing, modelSelection, runtimePolicy })
        .pipe(
          Effect.catchTags({
            ProviderAdapterResumeThreadError: () =>
              session.ensureThread({
                threadId,
                modelSelection,
                runtimePolicy,
                existingProviderThread: { ...existing, nativeThreadRef: null },
                forceNewNativeThread: true,
              }),
          }),
        );
      const turn = turnInput({
        threadId,
        providerThread,
        runtimePolicy,
        now: yield* DateTime.now,
        model: modelSelection.model,
        options: modeOptions,
        ordinal,
      });
      yield* session.startTurn({ ...turn, message: { ...turn.message, text } });
      const events = Array.from(
        yield* session.events.pipe(
          Stream.tap((event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending"
              ? session
                  .respondToRuntimeRequest({
                    requestId: event.runtimeRequest.id,
                    decision: "acceptForSession",
                  })
                  .pipe(Effect.orDie, Effect.forkScoped)
              : Effect.void,
          ),
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      providerThread =
        events.findLast((event) => event.type === "provider_thread.updated")?.providerThread ??
        providerThread;
      const notices = events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
          ? [event.turnItem.title]
          : [],
      );
      return { providerThread, notices };
    });
  });

  const full = runtimePolicy("full-access");
  const plan = ProviderAdapterRuntimePolicy.make({ ...full, interactionMode: "plan" });
  const supervised = runtimePolicy("approval-required");

  it.effect.each([
    { start: "cold", patchUnknown: false, afterSupervisedReopen: "hermes-1" },
    { start: "warm", patchUnknown: false, afterSupervisedReopen: "hermes-1" },
    { start: "cold", patchUnknown: true, afterSupervisedReopen: "hermes-4" },
  ])(
    "distrusts a session whose Full access reopen was cut off ($start, patch unknown: $patchUnknown)",
    ({ start, patchUnknown, afterSupervisedReopen }) =>
      Effect.gen(function* () {
        const sessions = new Map<string, FakeSession>();
        const bypassed = yield* Deferred.make<void>();
        let cutOff = false;
        const patched = yield* makeHermes({
          sessions,
          patchUnknown,
          reopenFollowsLaunch: true,
          onReopened: Effect.suspend(() =>
            cutOff
              ? Deferred.succeed(bypassed, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void,
          ),
        });
        const run = yield* openThread(patched.adapter, "cut-off", supervised);
        const { providerThread: reopened } = yield* run(supervised);
        assert.isFalse(reopened.nativeMetadata?.approvalBypass);

        cutOff = true;
        const reopening = yield* (
          start === "warm"
            ? run(full).pipe(Effect.asVoid)
            : openThread(patched.adapter, "cut-off", full, { reopened }).pipe(Effect.asVoid)
        ).pipe(Effect.scoped, Effect.forkScoped);
        yield* Deferred.await(bypassed);
        yield* Fiber.interrupt(reopening);
        cutOff = false;
        assert.isTrue(sessions.get("hermes-1")?.yolo);

        // The patch is gone, and the thread's saved record still says the session asks.
        const stock = yield* makeHermes({ sessions });
        const resume = yield* openThread(stock.adapter, "cut-off", supervised, { reopened });
        yield* resume(supervised);
        assert.deepEqual(stock.prompted, [{ session: "hermes-2", yolo: false, mode: "ask" }]);

        // Reopening it in Supervised with the patch clears the bypass, when T3 can tell it did.
        const repaired = yield* openThread(patched.adapter, "cut-off", supervised, { reopened });
        yield* repaired(supervised);
        const again = yield* openThread(stock.adapter, "cut-off", supervised, { reopened });
        yield* again(supervised);
        assert.deepEqual(stock.prompted.at(-1), {
          session: afterSupervisedReopen,
          yolo: false,
          mode: "ask",
        });
      }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("Plan takes the bypass off a Full access thread and leaving Plan restores it", () =>
    Effect.gen(function* () {
      const { adapter, prompted } = yield* makeHermes({
        reopenFollowsLaunch: true,
        commandApproval: true,
      });
      const runTurn = yield* openThread(adapter, "plan", full);
      for (const policy of [full, plan, full]) yield* runTurn(policy);
      assert.deepEqual(prompted, [
        { session: "hermes-1", yolo: true, mode: "session" },
        { session: "hermes-1", yolo: false, mode: "ask" },
        { session: "hermes-1", yolo: true, mode: "session" },
      ]);
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("never prompts a session that keeps its bypass in a mode that asks", () =>
    Effect.gen(function* () {
      const { adapter, prompted } = yield* makeHermes({});
      const runTurn = yield* openThread(adapter, "stray", full);
      yield* runTurn(full);
      const { notices } = yield* runTurn(plan);
      assert.deepEqual(notices, ["Hermes can run commands without asking in this mode"]);
      const { providerThread } = yield* runTurn(full);
      assert.deepEqual(
        prompted.map(({ session, yolo }) => ({ session, yolo })),
        [
          { session: "hermes-1", yolo: true },
          { session: "hermes-2", yolo: false },
          { session: "hermes-2", yolo: false },
        ],
      );

      // A new process has only the thread's record of the session to go by.
      const first = yield* openThread(adapter, "stray-full", full);
      const bypassed = yield* first(full);
      const unrecorded = { ...bypassed.providerThread, nativeMetadata: null };
      prompted.length = 0;
      for (const [index, reopened] of [bypassed.providerThread, unrecorded].entries()) {
        const reopen = yield* openThread(adapter, `stray-${index}`, supervised, { reopened });
        yield* reopen(supervised);
      }
      const asking = yield* openThread(adapter, "stray-asking", supervised, {
        reopened: providerThread,
      });
      // Recorded as asking, so it is kept, and its notice is not shown again.
      assert.deepEqual((yield* asking(supervised)).notices, []);
      assert.deepEqual(
        prompted.map(({ session, yolo }) => ({ session, yolo })),
        [
          { session: "hermes-4", yolo: false },
          { session: "hermes-5", yolo: false },
          { session: "hermes-2", yolo: false },
        ],
      );
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("leaves what the user or Hermes allowed for a session out of Plan", () =>
    Effect.gen(function* () {
      const hermes = {
        sessions: new Map<string, FakeSession>(),
        reopenFollowsLaunch: true,
        commandApproval: true,
        asksOnPrompt: true,
      };
      const { adapter, prompted } = yield* makeHermes(hermes);
      const runTurn = yield* openThread(adapter, "grants", supervised);
      const { providerThread } = yield* runTurn(supervised);
      const supervisedPlan = ProviderAdapterRuntimePolicy.make({
        ...supervised,
        interactionMode: "plan",
      });
      // Reopened in new processes: once with the record of the grant, once from before T3 kept one.
      const unrecorded = { ...providerThread, nativeMetadata: null };
      for (const [index, reopened] of [providerThread, unrecorded].entries()) {
        const reopen = yield* openThread(adapter, `grants-${index}`, supervisedPlan, { reopened });
        yield* reopen(supervisedPlan);
      }
      // A crash right after the grant leaves the record without it, also for an instance that
      // shares the home and takes the thread over.
      const unsaved = {
        ...providerThread,
        nativeMetadata: { ...providerThread.nativeMetadata, approvalGrants: false },
      };
      const other = yield* makeHermes({ ...hermes, instanceId: ProviderInstanceId.make("other") });
      const takeOver = yield* openThread(other.adapter, "grants-other", supervisedPlan, {
        reopened: unsaved,
      });
      yield* takeOver(supervisedPlan);
      assert.deepEqual(
        other.prompted.map(({ session }) => session),
        ["hermes-4"],
      );
      const failure = yield* Effect.flip(runTurn(supervised, "\u0085/yolo on"));
      assert.include(causeText(failure), "Use this thread's permission mode instead");
      // Hermes no longer asks about a granted command, so Plan starts where nothing is granted.
      assert.deepEqual(
        prompted.map(({ session }) => session),
        ["hermes-1", "hermes-2", "hermes-3"],
      );
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );

  it.effect("sends no prompt until Hermes takes a mode that asks more", () =>
    Effect.gen(function* () {
      let refuse = true;
      const { adapter, prompted } = yield* makeHermes({
        commandApproval: true,
        refusesMode: (mode) => refuse && mode === "ask",
      });
      const auto = runtimePolicy("auto");
      const runTurn = yield* openThread(adapter, "tighten", auto);
      yield* runTurn(auto);
      const autoPlan = ProviderAdapterRuntimePolicy.make({ ...auto, interactionMode: "plan" });
      const failure = yield* Effect.flip(runTurn(autoPlan));
      assert.include(causeText(failure), "your message was not sent");
      assert.equal(prompted.length, 1);
      refuse = false;
      yield* runTurn(autoPlan);
      assert.deepEqual(prompted.at(-1), { session: "hermes-1", yolo: false, mode: "ask" });
    }).pipe(Effect.provide(testLayer), Effect.scoped),
  );
});
