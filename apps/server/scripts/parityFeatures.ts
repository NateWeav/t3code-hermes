// oxlint-disable effecttsgo/node-builtin-import -- Script support that swaps the process's environment for an empty sandbox.
/**
 * Reads the product-feature facts the provider-parity eval compares, off the real objects: every
 * built-in driver is created in an empty sandbox home with no provider CLIs and no network, and
 * asked what it offers. Nothing here lists which provider has what.
 */
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { AgentSessionSource } from "@t3tools/contracts/agentSessions";
import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  ProviderInstanceId,
  type ProviderInstanceConfigMap,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as CursorAccountReader from "@t3tools/provider-cursor/server/CursorAccountReader";
import * as CursorUsageAccounts from "@t3tools/provider-cursor/server/CursorUsageAccounts";
import * as MuseUsageHome from "@t3tools/provider-muse/server/MuseUsageHome";
import * as OpenCodeRuntime from "@t3tools/provider-opencode/server/OpenCodeRuntime";
import * as OpenCodeServerLedger from "@t3tools/provider-opencode/server/OpenCodeServerLedger";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerSecretStore from "../src/auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../src/background/BackgroundPolicy.ts";
import * as ServerConfig from "../src/config.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as AgentMcpServers from "../src/mcp/AgentMcpServers.ts";
import * as CommandPolicy from "../src/orchestration-v2/CommandPolicy.ts";
import * as SqlitePersistence from "../src/persistence/Sqlite.ts";
import * as PortScanner from "../src/preview/PortScanner.ts";
import * as AntigravityInstallation from "../src/provider/AntigravityInstallation.ts";
import { HERMES_FALLBACK_MODEL_ID } from "../src/provider/acp/HermesAcpSupport.ts";
import { BUILT_IN_DRIVERS, BUILT_IN_USAGE_DRIVERS } from "../src/provider/builtInDrivers.ts";
import * as CodexInstallation from "../src/provider/CodexInstallation.ts";
import * as CodexManagedTokenBroker from "../src/provider/CodexManagedTokenBroker.ts";
import * as AntigravityUsage from "../src/provider/Drivers/AntigravityUsage.ts";
import * as ModelManifest from "../src/provider/ModelManifest.ts";
import * as ProviderHostLive from "../src/provider/ProviderHostLive.ts";
import * as ProviderInstallationGate from "../src/provider/ProviderInstallationGate.ts";
import * as ProviderOrchestrationAdapterInfrastructure from "../src/provider/ProviderOrchestrationAdapterInfrastructure.ts";
import * as ResetCreditCoordinator from "../src/provider/resetCreditCoordinator.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as CodexUsageHistory from "../src/usage/CodexUsageHistory.ts";

export interface ProviderFacts {
  readonly driver: string;
  readonly displayName: string;
  /** `installed` was true in a sandbox that holds no CLI: T3 ships what this provider runs on. */
  readonly bundled: boolean;
  /** The snapshot flags clients gate UI on; absent means the provider does not say. */
  readonly snapshot: Pick<
    ServerProvider,
    "setup" | "supportsConversationRollback" | "supportsTextGeneration"
  >;
  /** The server's own rollback check, given the adapter's capabilities. */
  readonly allowsRollback: boolean;
  readonly hasAuthController: boolean;
  /** Scans a workspace for skills, or lists the ones in its own home. */
  readonly listsSkills: boolean;
  readonly investigatesCheckout: boolean;
  /** A session someone is looking at outlives the default idle timeout. */
  readonly keepsViewedSessions: boolean;
  readonly importsSessions: boolean;
  readonly discoversMcpServers: boolean;
  readonly classifiesUsageLimits: boolean;
  readonly readsUsageHistory: boolean;
  /** Null without a usage reader. */
  readonly respectsUsagePermission: boolean | null;
  /** Null when the probe failed before it could tell; `textGenerationNote` says why. */
  readonly generatesText: boolean | null;
  readonly textGenerationReadsOptions: boolean | null;
  readonly textGenerationNote: string | null;
}

/** Drivers that launch a configured ACP executable, so the mock agent can stand in for them. */
const MOCK_AGENT_CONFIG: Readonly<Record<string, (command: string) => object>> = {
  // The v2 mock has no session/set_model. Ask Hermes to keep the profile's model.
  hermes: (command) => ({ binaryPath: command, customModels: [HERMES_FALLBACK_MODEL_ID] }),
  antigravity: (command) => ({ binaryPath: command }),
  acpRegistry: (command) => ({ source: "local", commandPath: command }),
};

/** Empties this process's environment, so nothing below can find the developer's homes or CLIs. */
function enterSandbox(): { readonly home: string; readonly mockAgent: string } {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-parity-features-"));
  process.on("exit", () => NodeFS.rmSync(home, { recursive: true, force: true }));
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, { HOME: home, USERPROFILE: home, TMPDIR: home, PATH: home });
  globalThis.fetch = () => Promise.reject(new Error("The parity sandbox has no network."));

  // Antigravity only launches its CLI by name. Off PATH, so nothing mistakes it for an install.
  const mockAgent = NodePath.join(home, "mock/agy");
  NodeFS.mkdirSync(NodePath.dirname(mockAgent));
  const script = NodePath.join(import.meta.dirname, "acp-mock-agent.ts");
  NodeFS.writeFileSync(mockAgent, `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`);
  NodeFS.chmodSync(mockAgent, 0o755);
  // Hermes keeps skills in its home rather than in the workspace.
  const skill = NodePath.join(home, ".hermes/skills/probe/SKILL.md");
  NodeFS.mkdirSync(NodePath.dirname(skill), { recursive: true });
  NodeFS.writeFileSync(skill, "---\nname: probe\ndescription: Probe skill\n---\nProbe.\n");
  return { home, mockAgent };
}

const layerSandbox = (sandbox: { readonly home: string; readonly mockAgent: string }) => {
  /**
   * Only the mock agent may start, and the inline Node check Antigravity runs before it. Every
   * provider CLI reads as not installed, and Cursor's worker, a Node script file, stays off.
   */
  const layerSpawner = Layer.effect(
    ChildProcessSpawner.ChildProcessSpawner,
    Effect.map(ChildProcessSpawner.ChildProcessSpawner, (spawner) =>
      ChildProcessSpawner.make((command) =>
        command._tag === "StandardCommand" &&
        (command.command === sandbox.mockAgent ||
          (command.command === process.execPath && command.args[0] === "-e"))
          ? spawner.spawn(command)
          : Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "ChildProcess",
                method: "spawn",
              }),
            ),
      ),
    ),
  );
  const layerPlatform = layerSpawner.pipe(
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  const layerCore = Layer.mergeAll(
    AntigravityInstallation.AntigravityInstallation.layer,
    CodexInstallation.CodexInstallation.layer,
    OpenCodeRuntime.layer.pipe(Layer.provide(OpenCodeServerLedger.layerTest)),
  ).pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(ServerConfig.ServerConfig.layerTest(sandbox.home, sandbox.home)),
    Layer.provideMerge(
      Layer.mergeAll(
        CommandPolicy.layer,
        McpProviderSessions.layer,
        ModelManifest.layerTest,
        PortScanner.layerTest,
        ProviderInstallationGate.layer,
        ProviderLatestVersions.layer,
        ResetCreditCoordinator.layerTest,
        ServerSettings.layerTest({ enableProviderUpdateChecks: false }),
        SqlitePersistence.layerMemory,
        Layer.mock(BackgroundPolicy.BackgroundPolicy)({
          shouldRunScopeWork: () => Effect.succeed(false),
        }),
        // Hermes offers its terminal sign-in only where the server can open a terminal.
        Layer.mock(PtyAdapter.PtyAdapter)({}),
        Layer.succeed(HttpClient.HttpClient)(
          HttpClient.make(() => Effect.die("The parity sandbox has no network.")),
        ),
        Layer.succeed(ProviderEventLoggers.ProviderEventLoggers)(
          ProviderEventLoggers.NoOpProviderEventLoggers,
        ),
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity)({
          getEnvironmentId: Effect.succeed(
            EnvironmentId.make("00000000-0000-4000-8000-000000000001"),
          ),
        }),
      ),
    ),
    Layer.provideMerge(layerPlatform),
  );
  return Layer.mergeAll(
    ProviderOrchestrationAdapterInfrastructure.layer,
    AcpRegistrySupport.layerFromHost,
    AntigravityUsage.layer,
    CodexManagedTokenBroker.layer,
    CodexUsageHistory.layer,
    CursorUsageAccounts.layer.pipe(Layer.provide(CursorAccountReader.layer)),
    MuseUsageHome.layer,
  ).pipe(
    Layer.provideMerge(ProviderHostLive.layer),
    Layer.provideMerge(layerCore),
    // Failed CLI probes are the point here, and stdout is the inventory's.
    Layer.provideMerge(Logger.layer([])),
  );
};

const RUNTIME_IMPORT =
  /(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:[^"';]*?\sfrom\s*)?"([^"]+)"|\bimport\(\s*"([^"]+)"\s*\)/gu;
const runtimeImports = (text: string) =>
  [...text.matchAll(RUNTIME_IMPORT)].map((match) => match[1] ?? match[2]!);

/**
 * Each driver's own source: the modules its driver file reaches by relative import. Code shared
 * between providers lives in packages, so what is found here belongs to this one. It answers the
 * two questions no declared object does.
 */
async function readOwnSources(): Promise<ReadonlyMap<string, string>> {
  const registry = NodePath.join(import.meta.dirname, "../src/provider/builtInDrivers.ts");
  const resolve = NodeModule.createRequire(registry).resolve;
  const sources = new Map<string, string>();
  for (const specifier of runtimeImports(NodeFS.readFileSync(registry, "utf8"))) {
    const entry = resolve(specifier);
    const module: Record<string, unknown> = await import(NodeURL.pathToFileURL(entry).href);
    const driver = BUILT_IN_DRIVERS.find((candidate) => Object.values(module).includes(candidate));
    if (driver === undefined) continue;
    const seen = new Map<string, string>();
    const queue = [entry];
    for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
      if (seen.has(file) || !file.endsWith(".ts")) continue;
      const text = NodeFS.readFileSync(file, "utf8");
      seen.set(file, text);
      for (const imported of runtimeImports(text)) {
        if (imported.startsWith("."))
          queue.push(NodePath.resolve(NodePath.dirname(file), imported));
      }
    }
    sources.set(driver.driverKind, [...seen.values()].join("\n"));
  }
  return sources;
}

/** Sets the class on a failure, rather than comparing against one. */
const SETS_USAGE_LIMIT_CLASS = /(?<![=!]==\s*)"usage_limit"/u;
/** ACP and Pi adapters set the timeout on the session runtime instead of the adapter. */
const SETS_IDLE_TIMEOUT = /\bidleTimeoutMs:/u;
/** The session says whether it can resume, whatever the adapter declares; ACP agents advertise it. */
const NEGOTIATES_RESUME = /\bcanResumeAfterRestart:|"@t3tools\/provider-acp\/server\/adapter"/u;

/** Asks for a thread title and watches whether anything looks at the selection's options. */
const probeTextGeneration = Effect.fn("parityFeatures.probeTextGeneration")(function* (
  instance: ProviderInstance,
  model: string,
  cwd: string,
) {
  let read = false;
  const options = new Proxy(
    [
      { id: "effort", value: "high" },
      { id: "reasoningEffort", value: "high" },
    ],
    {
      get: (target, key, receiver) => {
        read = true;
        return Reflect.get(target, key, receiver);
      },
    },
  );
  const modelSelection: ModelSelection = {
    instanceId: instance.instanceId,
    model,
    options,
  };
  const result = yield* instance.textGeneration
    .generateThreadTitle({ cwd, message: "Fix the login redirect loop", modelSelection })
    .pipe(Effect.timeout("2 minutes"), Effect.result);
  if (read) return { generatesText: true, readsOptions: true, note: null };
  if (Result.isSuccess(result)) return { generatesText: true, readsOptions: false, note: null };
  const error = result.failure;
  const note = "detail" in error ? error.detail : error.message;
  return note.includes("does not provide application text generation")
    ? { generatesText: false, readsOptions: null, note }
    : { generatesText: null, readsOptions: null, note };
});

const readFacts = Effect.fn("parityFeatures.readFacts")(function* (
  sandbox: { readonly home: string; readonly mockAgent: string },
  sources: ReadonlyMap<string, string>,
) {
  const policy = yield* CommandPolicy.CommandPolicyV2;
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
  const everyDriver: ProviderInstanceConfigMap = Object.fromEntries(
    BUILT_IN_DRIVERS.map(({ driverKind }) => [driverKind, { driver: driverKind, enabled: true }]),
  );
  const mcpDrivers = new Set<string>(
    (yield* AgentMcpServers.configFiles(everyDriver)).map((file) => file.driver),
  );
  const importable = new Set<string>(AgentSessionSource.literals);

  return yield* Effect.forEach(BUILT_IN_DRIVERS, (driver) =>
    Effect.gen(function* () {
      const kind = driver.driverKind;
      const source = sources.get(kind);
      if (source === undefined) throw new Error(`No source found for the ${kind} driver.`);
      const create = (config: object, environment: Readonly<Record<string, string>>) =>
        driver.create({
          instanceId: ProviderInstanceId.make(kind),
          displayName: undefined,
          enabled: true,
          environment: Object.entries(environment).map(([name, value]) => ({
            name,
            value,
            sensitive: false,
          })),
          usageAccess: Effect.succeed(false),
          config: { ...driver.defaultConfig(), ...config },
        });

      const instance = yield* create({}, {});
      const snapshot = yield* instance.snapshot.refresh;
      const adapter = instance.orchestrationAdapter;
      const capabilities = yield* adapter.getCapabilities();
      const allowsRollback = yield* policy
        .ensureRollback({
          commandId: CommandId.make("parity"),
          threadId: ThreadId.make("parity"),
          providerInstanceId: instance.instanceId,
          capabilities,
        })
        .pipe(Effect.isSuccess);

      const mockConfig = MOCK_AGENT_CONFIG[kind]?.(sandbox.mockAgent);
      const runnable = yield* create(mockConfig ?? {}, {
        T3_ACP_PROMPT_RESPONSE_TEXT: '{"title":"Fix login loop"}',
        ...(kind === "hermes" ? { T3_ACP_HERMES_REASONING: "1" } : {}),
        ...(kind === "antigravity"
          ? {
              T3_ACP_ANTIGRAVITY: "1",
              T3_ACP_ANTIGRAVITY_THOUGHT_LEVEL: "1",
              // The driver refuses versions it no longer supports, and the mock has none to report.
              T3_ACP_AGENT_VERSION: "",
              // Its text helper refuses a session id that is not a UUID.
              T3_ACP_SESSION_ID: "00000000-0000-4000-8000-000000000002",
            }
          : {}),
        // Cursor reads the options after it has a key and before it starts anything.
        ...(kind === "cursor" ? { CURSOR_API_KEY: "sandbox" } : {}),
      });
      const running = mockConfig === undefined ? snapshot : yield* runnable.snapshot.refresh;
      const text = yield* probeTextGeneration(
        runnable,
        running.models[0]?.slug ?? "default/default",
        sandbox.home,
      );

      const usage = BUILT_IN_USAGE_DRIVERS.find((entry) => entry.driverKind === kind)?.usage;
      // The server passes only allowed instances, and asks a transcript reader once per instance.
      // A scan reader gets the list, so it must look at it, and find nothing when it is empty.
      let checkedInstances = false;
      const noInstances = new Proxy([], {
        get: (target, key, receiver) => {
          checkedInstances = true;
          return Reflect.get(target, key, receiver);
        },
      });
      const respectsUsagePermission =
        usage === undefined
          ? null
          : usage.kind === "transcripts"
            ? true
            : (yield* usage.scan({
                instances: noInstances,
                settings,
                windowStartMs: 0,
                retentionCutoffMs: 0,
                awaitRefresh: true,
                stateDir: sandbox.home,
              })).length === 0 && checkedInstances;

      return {
        driver: kind,
        displayName: driver.metadata.displayName,
        bundled: snapshot.installed,
        snapshot: {
          setup: snapshot.setup,
          supportsConversationRollback: snapshot.supportsConversationRollback,
          supportsTextGeneration: running.supportsTextGeneration,
        },
        allowsRollback,
        hasAuthController: instance.auth !== undefined,
        listsSkills: instance.snapshotForCwd !== undefined || running.skills.length > 0,
        investigatesCheckout: instance.investigatesCheckout === true,
        keepsViewedSessions:
          adapter.viewedIdlePolicy !== undefined ||
          SETS_IDLE_TIMEOUT.test(source) ||
          // ProviderSessionManager gives a session that cannot resume the longer timeout itself.
          (capabilities.turns.supportsNativeResume !== true && !NEGOTIATES_RESUME.test(source)),
        importsSessions: importable.has(kind) || running.nativeSessions?.canList === true,
        discoversMcpServers: mcpDrivers.has(kind),
        classifiesUsageLimits: SETS_USAGE_LIMIT_CLASS.test(source),
        readsUsageHistory: usage !== undefined,
        respectsUsagePermission,
        generatesText: text.generatesText,
        textGenerationReadsOptions: text.readsOptions,
        textGenerationNote: text.note,
      } satisfies ProviderFacts;
    }).pipe(Effect.scoped),
  );
});

/** Call once, last: it leaves the process in the sandbox. */
export async function readProviderFacts(): Promise<ReadonlyArray<ProviderFacts>> {
  const sources = await readOwnSources();
  const sandbox = enterSandbox();
  return Effect.runPromise(readFacts(sandbox, sources).pipe(Effect.provide(layerSandbox(sandbox))));
}
