/**
 * Hermes Agent over ACP stdio (`hermes acp`) as a flavor of the shared ACP adapter. Differs by:
 * reasoning effort in `config.yaml`, delegations as one `delegate_task` call, and background
 * processes read from the agent's own tool results and, when patched, its process reports.
 */
import type { OrchestrationV2ProviderCapabilities } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
} from "@t3tools/contracts/providerPolicy";
import type { HermesSettings } from "@t3tools/contracts/settings";
import { AgentScope, AgentScopeThreadId } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation, type SelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import {
  HERMES_FAST_MODE_CONFIG_ID,
  resolveHermesFastModeSelection,
} from "../../hermes/hermesFastMode.ts";
import { applyHermesReasoningSelection } from "../../hermes/hermesReasoningOptions.ts";
import {
  hasHermesSkillMention,
  invokeHermesSkills,
  readHermesComposerSkills,
} from "../../hermes/hermesComposerSkills.ts";
import { canonicalHermesHome } from "../../hermes/hermesCronState.ts";
import { hermesChangedSince, hermesReopenFollowsLaunch } from "../../hermes/hermesPatches.ts";
import type { HermesReasoningLevel } from "../../hermes/hermesReasoning.ts";
import { makeAcpNativeLoggerFactory } from "@t3tools/provider-acp/server/nativeLogging";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { ACP_SESSION_MODE_OPTION_ID } from "@t3tools/provider-acp/server/sessionConfig";
import {
  applyHermesAcpModelSelection,
  currentHermesModelIdFromSessionSetup,
  hermesApprovalOptions,
  discardLostHermesTurnsOnPrompt,
  extractHermesAwaitableBackgroundTasks,
  extractHermesClarifyForm,
  hermesApprovalPosture,
  hermesFollowsApprovalPosture,
  hermesPermissionDisposition,
  hermesPermissionNotice,
  type HermesPermissionPolicy,
  HERMES_MODE_CONFIG_ID,
  hermesPromptFailure,
  hermesRefusedMessage,
  hermesSessionModeChange,
  hermesSteering,
  hideHermesStopNotices,
  isHermesGatewayTurnLoss,
  isHermesRefusedAsk,
  isHermesUnpromptedTurnUpdate,
  makeHermesAcpRuntime,
  makeHermesClarifyCallFilter,
  makeHermesEditApprovalCards,
  normalizeHermesT3McpToolCall,
  normalizeHermesTerminalResult,
  readHermesCompressReply,
  readHermesLimitReply,
  registerHermesProcessReports,
  resendHermesPromptsRefusedBusy,
  resolveHermesAcpBaseModelId,
  stopHermesReportedProcesses,
  stopHermesSubagents,
  stripHermesProjectedReasoning,
} from "../../provider/acp/HermesAcpSupport.ts";
import { ACP_MCP_CALL_LIMIT_MS, MCP_CALL_LIMIT_HEADER } from "../../mcp/AcpMcpStdioBridge.ts";
import {
  HERMES_SUBAGENT_STOP_UNCONFIRMED,
  makeHermesDelegation,
} from "../../provider/acp/HermesDelegation.ts";
import {
  makeHermesTodoCallFilter,
  normalizeHermesToolCard,
} from "../../provider/acp/HermesToolCards.ts";
import * as HermesSpareRuntime from "../../provider/acp/HermesSpareRuntime.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";
import {
  AcpPermissionsNotAppliedError,
  AcpProviderCapabilities,
  makeAcpAdapter,
  type AcpAdapterFlavor,
  type AcpAdapterRuntimeInput,
} from "@t3tools/provider-acp/server/adapter";

const HERMES_PROVIDER = ProviderDriverKind.make("hermes");

export const HermesProviderCapabilitiesV2 = {
  ...AcpProviderCapabilities,
  sessions: {
    ...AcpProviderCapabilities.sessions,
    supportsModelSwitchInSession: true,
  },
  subagents: {
    ...AcpProviderCapabilities.subagents,
    supportsSubagents: true,
    emitsSubagentLifecycle: true,
  },
  streaming: {
    ...AcpProviderCapabilities.streaming,
    // With the `acp-terminal-output` patch; stock Hermes sends a command's output whole when it ends.
    streamsToolOutput: true,
  },
  approvals: {
    ...AcpProviderCapabilities.approvals,
    approvalsCanOriginateFromSubagents: true,
  },
  tools: {
    ...AcpProviderCapabilities.tools,
    supportsMcpTools: true,
    supportsBackgroundWait: true,
  },
  checkpointing: {
    ...AcpProviderCapabilities.checkpointing,
    // `rewindSession` (`/undo N`) truncates the native session, so the next turn resumes it.
    providerCanRollbackConversation: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

export interface HermesAdapterV2Options {
  readonly instanceId: Parameters<typeof makeAcpAdapter>[0]["instanceId"];
  readonly settings: HermesSettings;
  readonly environment: NodeJS.ProcessEnv;
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly selfInvocation: SelfInvocation;
  readonly nativeLogging?: Parameters<typeof makeAcpAdapter>[0]["nativeLogging"];
  readonly continuationRequests?: Parameters<typeof makeAcpAdapter>[0]["continuationRequests"];
  /** Replaces the `hermes acp` spawn; tests point it at the mock agent. */
  readonly makeRuntime?: AcpAdapterFlavor["makeRuntime"];
  readonly assertComplete?: AcpAdapterFlavor["assertComplete"];
  readonly testHooks?: Parameters<typeof makeAcpAdapter>[0]["testHooks"];
  /** Replaces reading the Hermes checkout for the `acp-launch-yolo-resume` patch. */
  readonly reopenFollowsLaunch?: Effect.Effect<boolean | undefined>;
  /** Keep a `hermes acp` booted for the next session to adopt while someone is there to open one. */
  readonly spareDemand?: Stream.Stream<HermesSpareRuntime.HermesSpareDemand>;
}

const hermesLaunchesYolo = (policy: HermesPermissionPolicy) =>
  policy.runtimeMode === "full-access" && hermesApprovalPosture(policy) === "dontAsk";

/**
 * Full access turns on YOLO, which subagents need for dangerous commands, unless the policy still
 * asks; any other launch drops one T3 inherited. Thread MCP credentials go in `session/new`, never
 * here: Hermes's shared gateway inherits the rest of the environment of the viewer that started it.
 */
export function hermesSpawnEnvironment(
  environment: NodeJS.ProcessEnv,
  runtimePolicy: HermesPermissionPolicy,
): NodeJS.ProcessEnv {
  const { HERMES_YOLO_MODE: _inherited, ...rest } = environment;
  return hermesLaunchesYolo(runtimePolicy) ? { ...rest, HERMES_YOLO_MODE: "1" } : rest;
}

/**
 * With the `acp-editor-delegation` patch, the model waits for its subagents inside the turn unless
 * it backgrounds them, and subagents can launch subagents up to three levels deep, as Claude's and
 * Codex's can. Stock Hermes ignores it: delegations detach, and children cannot delegate.
 */
const HERMES_DELEGATION_META = { hermes: { delegation: { foreground: true, maxSpawnDepth: 3 } } };

/** The services the Hermes flavor writes reasoning config with. */
interface HermesFlavorServices {
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}

/** When each `hermes acp` started, which tells whether it runs a patch applied since. */
const launchTimes = new WeakMap<AcpSessionRuntime.AcpSessionRuntime["Service"], number>();

function hermesRuntimeLauncher(options: HermesAdapterV2Options): AcpAdapterFlavor["makeRuntime"] {
  return (
    options.makeRuntime ??
    Effect.fn("HermesAdapterV2.launchRuntime")(function* ({
      runtimePolicy,
      processEnvironment: _processEnvironment,
      ...runtimeInput
    }) {
      const launchedAt = yield* Clock.currentTimeMillis;
      const runtime = yield* makeHermesAcpRuntime({
        ...runtimeInput,
        hermesSettings: options.settings,
        environment: hermesSpawnEnvironment(options.environment, runtimePolicy),
        childProcessSpawner: options.childProcessSpawner,
      });
      launchTimes.set(runtime, launchedAt);
      return runtime;
    })
  );
}

const hermesChangeCheck =
  (options: HermesAdapterV2Options & HermesFlavorServices) => (launchedAt: number) =>
    hermesChangedSince({
      binaryPath: options.settings.binaryPath,
      environment: options.environment,
      launchedAt,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, options.fileSystem),
      Effect.provideService(Path.Path, options.path),
    );

/** What a spare launches with; the adopting session binds its own before the first request. */
function hermesSpareRuntimeInput(bypass: boolean): AcpAdapterRuntimeInput {
  return {
    cwd: process.cwd(),
    runtimePolicy: {
      runtimeMode: bypass ? "full-access" : "approval-required",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      cwd: null,
    },
    mcpServers: [],
    clientCapabilities: undefined,
    clientInfo: { name: "t3-code", version: "0.0.0" },
    protocolLogging: { logIncoming: false, logOutgoing: false },
    onTermination: () => Effect.void,
  };
}

export function makeHermesAcpAdapterFlavor(
  options: HermesAdapterV2Options &
    HermesFlavorServices & {
      readonly home: string;
      readonly spares?: HermesSpareRuntime.HermesSpareRuntimes;
    },
): AcpAdapterFlavor {
  // Hermes reads reasoning effort from one `config.yaml` per profile, so
  // concurrent sessions serialize the write and the rebuild that reads it.
  const reasoningConfigPermit = Semaphore.makeUnsafe(1);
  // Per live process: whether a setting still has to be sent again, and the reasoning level its
  // agent was last built with.
  const unappliedSettings = new WeakSet<AcpSessionRuntime.AcpSessionRuntime["Service"]>();
  const builtReasoningLevels = new WeakMap<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    HermesReasoningLevel | null
  >();
  const sentFastModes = new WeakMap<AcpSessionRuntime.AcpSessionRuntime["Service"], boolean>();
  const editApprovalCards = makeHermesEditApprovalCards();
  const ignoreClarifyCall = makeHermesClarifyCallFilter();
  const ignoreTodoCall = makeHermesTodoCallFilter();
  const launchRuntime = hermesRuntimeLauncher(options);
  const changedSince = hermesChangeCheck(options);
  const adoptOrLaunchRuntime = Effect.fn("HermesAdapterV2.makeRuntime")(function* (
    input: AcpAdapterRuntimeInput,
  ) {
    const {
      runtimePolicy,
      processEnvironment: _processEnvironment,
      protocolLogging,
      ...binding
    } = input;
    // A spare's protocol logging was fixed when it spawned.
    const spare =
      options.spares === undefined ||
      protocolLogging.logIncoming === true ||
      protocolLogging.logOutgoing === true
        ? undefined
        : yield* options.spares.adopt({
            bypass: hermesLaunchesYolo(runtimePolicy),
            // Plan is a detour: the next session most likely follows the thread's own mode.
            nextBypass: hermesLaunchesYolo({ runtimeMode: runtimePolicy.runtimeMode }),
            binding,
          });
    return spare ?? (yield* launchRuntime(input));
  });

  const delegation = makeHermesDelegation();
  return {
    driver: HERMES_PROVIDER,
    runtimeHarness: "Hermes",
    capabilities: HermesProviderCapabilitiesV2,
    rewriteUserText: (text, { inlineContextLength, runtimePolicy }) =>
      hasHermesSkillMention(text)
        ? readHermesComposerSkills({
            environment: options.environment,
            cwd: runtimePolicy.cwd,
          }).pipe(Effect.map((skills) => invokeHermesSkills(text, skills, inlineContextLength)))
        : Effect.succeed(text),
    // Hermes takes image blocks whatever its handshake advertises.
    supportsImagePrompts: true,
    // Hermes with `acp-terminal-output` streams a running command's output as `_meta.terminal_output`,
    // and with `acp-command-approval` a session that asks before edits asks before every shell command.
    clientCapabilitiesMeta: {
      ...HERMES_DELEGATION_META,
      terminal_output: true,
      command_approval: true,
    },
    // With the `acp-http-mcp` patch Hermes takes T3's MCP server over HTTP, sparing a bridge process
    // per session open and per first turn. Its HTTP client, like the bridge, ends a call at 300 s.
    mcpOverHttp: true,
    mcpHttpHeaders: [{ name: MCP_CALL_LIMIT_HEADER, value: String(ACP_MCP_CALL_LIMIT_MS) }],
    supportsCompaction: true,
    compactionCommand: "/compress",
    // Hermes compresses on its own near the context limit and sends no compaction update for it. Its
    // `session/load` replays only what the model still sees, plus refused asks kept for display.
    replayedMessageInContext: (notification) => !isHermesRefusedAsk(notification),
    // The gateway's `/undo N` (`session.mutate rewind`) drops the session's last N user turns. It
    // answers its own slash commands, and a Stop before admission, with no usage: no user turn.
    rewindSession: {
      command: (userTurns) => `/undo ${userTurns}`,
      confirmed: (reply, userTurns) => reply.startsWith(`Undid ${userTurns} turn`),
      promptAddedUserTurn: (response) => response.usage != null,
    },
    // Hermes's prompt usage is the session's counters so far; per-turn figures would sum them again.
    promptUsageIsSessionTotal: true,
    readCompactionReply: readHermesCompressReply,
    // Hermes has no plan mode of its own, so Plan mode's plan arrives as a reply block.
    proposedPlanBlocks: true,
    // The Hermes gateway runs a turn of its own when a background job finishes (`notify: true`) and
    // projects it to ACP viewers as session updates, with no `session/prompt` open. Without this
    // those frames were dropped, so the agent woke and worked while its thread showed nothing.
    enablePostSettleContinuation: true,
    isUnpromptedTurnUpdate: isHermesUnpromptedTurnUpdate,
    approvalOptions: hermesApprovalOptions,
    onPermissionRequest: editApprovalCards.onPermissionRequest,
    // A read-only sandbox lets through a command that only reads, as Codex's sandbox does.
    permissionDisposition: hermesPermissionDisposition,
    permissionNotice: hermesPermissionNotice,
    approvalBypass: {
      launchedFor: hermesLaunchesYolo,
      sessionStore: options.home,
      followsLaunch: (runtime) =>
        options.reopenFollowsLaunch ??
        hermesReopenFollowsLaunch({
          binaryPath: options.settings.binaryPath,
          environment: options.environment,
          launchedAt: launchTimes.get(runtime) ?? 0,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, options.fileSystem),
          Effect.provideService(Path.Path, options.path),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            options.childProcessSpawner,
          ),
        ),
    },
    policySetsSessionMode: true,
    ownedModelOptionIds: [HERMES_MODE_CONFIG_ID, ACP_SESSION_MODE_OPTION_ID],
    refusedMessage: hermesRefusedMessage,
    // A reopened session boots Python and replays its history; Claude and Codex wait as long.
    viewedIdlePolicy: () => ({ timeoutMs: 8 * 60 * 1000, invalidated: Effect.never }),
    programReplaced: (runtime) => {
      const launchedAt = launchTimes.get(runtime);
      return launchedAt === undefined ? Effect.succeed(false) : changedSince(launchedAt);
    },
    hasUnappliedSettings: (runtime) => unappliedSettings.has(runtime),
    // The clarify question shows as its user-input request and the todo list as its plan, not also
    // as tool calls. Their filters track calls by id, so they run first.
    ignoreSessionUpdate: (notification) =>
      ignoreClarifyCall(notification) ||
      ignoreTodoCall(notification) ||
      editApprovalCards.ignoreSessionUpdate(notification),
    promptFailure: hermesPromptFailure,
    restartRuntimeAfterPromptFailure: isHermesGatewayTurnLoss,
    makeRuntime: Effect.fn("HermesAdapterV2.makeSessionRuntime")(function* (input) {
      const launched = yield* adoptOrLaunchRuntime(input);
      const runtime = hideHermesStopNotices(
        stripHermesProjectedReasoning(
          resendHermesPromptsRefusedBusy(
            discardLostHermesTurnsOnPrompt(readHermesLimitReply(launched)),
          ),
        ),
      );
      const launchedAt = launchTimes.get(launched);
      if (launchedAt !== undefined) launchTimes.set(runtime, launchedAt);
      return runtime;
    }),
    /**
     * Hermes builds its agent from `config.yaml`, so the level is written first and an unchanged
     * model is re-sent when only the level moved. The session's mode follows T3's policy; T3's
     * permission policy still answers every request. A mode that asks more has to apply before
     * anything runs; one that asks less, or fast mode, is sent again next turn when it fails.
     */
    applyModelSelection: Effect.fn("HermesAdapterV2.applyModelSelection")(function* ({
      runtime,
      startResult,
      modelSelection,
      runtimePolicy,
    }) {
      unappliedSettings.delete(runtime);
      const posture = hermesFollowsApprovalPosture(startResult.initializeResult)
        ? hermesApprovalPosture(runtimePolicy)
        : "ask";
      const readModeChange = Effect.gen(function* () {
        return hermesSessionModeChange({
          posture,
          configOptions: yield* runtime.getConfigOptions,
          modeState: yield* runtime.getModeState,
        });
      });
      const modeChange = yield* readModeChange;
      if (modeChange?.tightens === true) {
        const refused = (cause?: unknown) =>
          new AcpPermissionsNotAppliedError({
            detail:
              "Hermes did not switch to the mode this thread is in, so your message was not sent: Hermes could have acted without asking. Send it again, or start a new thread if this keeps happening.",
            cause,
          });
        yield* runtime.setMode(modeChange.modeId).pipe(Effect.mapError(refused));
        if ((yield* readModeChange)?.tightens === true) return yield* refused();
      } else if (modeChange !== undefined) {
        yield* runtime.setMode(modeChange.modeId).pipe(
          Effect.catchCause((cause) => {
            unappliedSettings.add(runtime);
            return Effect.logWarning("Hermes session mode selection failed.", {
              cause,
              modeId: modeChange.modeId,
            });
          }),
        );
      }
      const model = yield* reasoningConfigPermit.withPermit(
        Effect.gen(function* () {
          const level = yield* applyHermesReasoningSelection({
            model: modelSelection.model,
            selections: modelSelection.options,
            environment: options.environment,
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, options.fileSystem),
            Effect.provideService(Path.Path, options.path),
          );
          const rebuild = level !== undefined && builtReasoningLevels.get(runtime) !== level;
          // Hermes speaks ACP v1 (`session/set_model`); an agent on v2 takes
          // the model as a config option instead.
          const modelOption =
            startResult.initializeResult.protocolVersion === 1
              ? undefined
              : (yield* runtime.getConfigOptions).find((option) => option.category === "model");
          const model = yield* applyHermesAcpModelSelection({
            runtime:
              modelOption === undefined
                ? runtime
                : { setSessionModel: (id) => runtime.setModel(id).pipe(Effect.as({})) },
            currentModelId:
              typeof modelOption?.currentValue === "string"
                ? modelOption.currentValue
                : currentHermesModelIdFromSessionSetup(startResult.sessionSetupResult),
            requestedModelId: resolveHermesAcpBaseModelId(modelSelection.model),
            ...(rebuild ? { forceReapply: true } : {}),
            mapError: (cause) => cause,
          });
          if (level !== undefined) builtReasoningLevels.set(runtime, level);
          return model;
        }),
      );
      const fastMode = resolveHermesFastModeSelection(modelSelection);
      if (fastMode !== undefined && sentFastModes.get(runtime) !== fastMode) {
        yield* runtime.setConfigOption(HERMES_FAST_MODE_CONFIG_ID, fastMode ? "on" : "off").pipe(
          Effect.andThen(Effect.sync(() => sentFastModes.set(runtime, fastMode))),
          Effect.catchCause((cause) => {
            unappliedSettings.add(runtime);
            return Effect.logWarning("Hermes fast mode selection failed.", { cause, fastMode });
          }),
        );
      }
      return model;
    }),
    normalizeToolCall: (toolCall, sessionId) =>
      editApprovalCards.normalizeToolCall(
        normalizeHermesToolCard(
          normalizeHermesTerminalResult(normalizeHermesT3McpToolCall(toolCall)),
        ),
        sessionId,
      ),
    extractSubagentUpdates: delegation.extractSubagentUpdates,
    permissionSubagentNativeTaskId: delegation.permissionSubagentNativeTaskId,
    detachedSubagents: {
      isDetached: delegation.isDetached,
      stop: stopHermesSubagents,
      unconfirmedResult: HERMES_SUBAGENT_STOP_UNCONFIRMED,
    },
    extractAwaitableBackgroundTasks: extractHermesAwaitableBackgroundTasks,
    registerExtensions: registerHermesProcessReports,
    stopReportedBackgroundTasks: stopHermesReportedProcesses,
    extractElicitationForm: extractHermesClarifyForm,
    // Patched Hermes steers the running turn; stock Hermes steers by restarting it.
    steering: hermesSteering,
    ...(options.assertComplete === undefined ? {} : { assertComplete: options.assertComplete }),
  };
}

export const makeHermesAdapterV2 = Effect.fn("makeHermesAdapterV2")(function* (
  options: HermesAdapterV2Options,
) {
  const services: HermesFlavorServices = {
    fileSystem: yield* FileSystem.FileSystem,
    path: yield* Path.Path,
  };
  const launchRuntime = hermesRuntimeLauncher(options);
  const agentScope = yield* AgentScope;
  const spares =
    options.spareDemand !== undefined
      ? yield* HermesSpareRuntime.make({
          launch: (bypass) =>
            launchRuntime(hermesSpareRuntimeInput(bypass)).pipe(
              Effect.provideService(
                ChildProcessSpawner.ChildProcessSpawner,
                options.childProcessSpawner,
              ),
              Effect.provideService(AgentScope, agentScope),
              // Replenishing forks from an adopting session; its thread must not own the spare.
              Effect.provideService(AgentScopeThreadId, undefined),
            ),
          initialBypass: hermesLaunchesYolo({ runtimeMode: DEFAULT_RUNTIME_MODE }),
          demand: options.spareDemand,
          changedSince: hermesChangeCheck({ ...options, ...services }),
        })
      : undefined;
  return yield* makeAcpAdapter({
    instanceId: options.instanceId,
    flavor: makeHermesAcpAdapterFlavor({
      ...options,
      ...services,
      home: yield* canonicalHermesHome(options.environment),
      ...(spares === undefined ? {} : { spares }),
    }),
    selfInvocation: options.selfInvocation,
    environment: options.environment,
    ...(options.nativeLogging === undefined ? {} : { nativeLogging: options.nativeLogging }),
    ...(options.continuationRequests === undefined
      ? {}
      : { continuationRequests: options.continuationRequests }),
    ...(options.testHooks === undefined ? {} : { testHooks: options.testHooks }),
  });
});

/** Provider probes wait for the server to be ready for clients, and so does the first spare. */
const hermesSpareDemand = Effect.gen(function* () {
  const host = yield* ProviderHost.ProviderHost;
  const policy = yield* BackgroundPolicy.BackgroundPolicy;
  const readDemand = Effect.map(policy.snapshot, (current): HermesSpareRuntime.HermesSpareDemand =>
    current.shouldRunOpportunisticWork
      ? "foreground"
      : current.leases.length > 0
        ? "connected"
        : "none",
  );
  return Stream.fromEffectDrain(host.awaitServerReady ?? Effect.void).pipe(
    Stream.concat(Stream.mapEffect(policy.clientActivity, () => readDemand)),
  );
});

export type HermesAdapterV2DriverEnv =
  | BackgroundPolicy.BackgroundPolicy
  | ChildProcessSpawner.ChildProcessSpawner
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers
  | ProviderHost.ProviderHost;

export const HermesAdapterV2Driver: ProviderAdapterDriver<
  HermesSettings,
  HermesAdapterV2DriverEnv
> = {
  create: Effect.fn("HermesAdapterV2Driver.create")(
    function* (input: ProviderAdapterDriverCreateInput<HermesSettings>) {
      const hostEnvironment = yield* HostProcess.Environment;
      const providerEventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const makeNativeLogger = yield* makeAcpNativeLoggerFactory();
      return yield* makeHermesAdapterV2({
        instanceId: input.instanceId,
        settings: { ...input.config, enabled: input.enabled },
        environment: yield* withVendorCliInstallPath(
          yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
        ),
        childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
        selfInvocation: yield* resolveSelfInvocation(),
        ...(input.enabled ? { spareDemand: yield* hermesSpareDemand } : {}),
        continuationRequests: yield* ProviderContinuationRequests.ProviderContinuationRequests,
        nativeLogging: (threadId) =>
          makeNativeLogger({
            nativeEventLogger: providerEventLoggers.native,
            provider: HERMES_PROVIDER,
            threadId,
          }),
      });
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderAdapterDriverCreateError({
              driver: HERMES_PROVIDER,
              instanceId: input.instanceId,
              detail: "Failed to create Hermes ACP adapter.",
              cause,
            }),
        ),
      ),
  ),
};
