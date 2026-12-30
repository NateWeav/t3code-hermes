import type { ModelCapabilities } from "@t3tools/contracts/model";
import type {
  ServerProvider,
  ServerProviderModel,
  ServerProviderSlashCommand,
} from "@t3tools/contracts/server";
import type { HermesSettings } from "@t3tools/contracts/settings";
import type * as EffectAcpSchema from "effect-acp/compat";
import { causeErrorTag } from "@t3tools/shared/observability";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { createModelCapabilities } from "@t3tools/shared/model";

import {
  buildServerProvider,
  COMPACT_SLASH_COMMAND,
  isCommandMissingCause,
  parseGenericCliVersion,
  providerModelsFromSettings,
  providerProbeEnvironment,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  HERMES_BUILT_IN_SLASH_COMMANDS,
  HERMES_ACP_READINESS_TIMEOUT_MS,
  HERMES_FALLBACK_MODEL_ID,
  makeHermesAcpRuntime,
  resolveHermesAcpBaseModelId,
} from "./acp/HermesAcpSupport.ts";
import { dedupeSlashCommands } from "@t3tools/provider-core/server/slashCommands";
import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import {
  buildHermesModelCapabilities,
  readHermesReasoningContext,
  type HermesReasoningContext,
} from "../hermes/hermesReasoningOptions.ts";
import { parseHermesModelSlug } from "../hermes/hermesReasoning.ts";
import {
  HERMES_FAST_MODE_DESCRIPTOR,
  HERMES_FAST_MODE_OPTION_ID,
  hermesModelSupportsFastMode,
} from "../hermes/hermesFastMode.ts";

const HERMES_PRESENTATION = {
  displayName: "Hermes",
  reportsContextWindow: true,
  supportsConversationRollback: true,
  badgeLabel: "Early Access",
  showInteractionModeToggle: false,
} as const;
/**
 * `compact` is T3 Code's manual-compaction entry point: ProviderService runs it
 * as Hermes's own `/compress` (see HermesAdapter's `compaction`).
 */
const withCompactCommand = (
  commands: ReadonlyArray<ServerProviderSlashCommand>,
): ReadonlyArray<ServerProviderSlashCommand> =>
  dedupeSlashCommands([COMPACT_SLASH_COMMAND, ...commands]);
const HERMES_SLASH_COMMANDS = withCompactCommand(HERMES_BUILT_IN_SLASH_COMMANDS);
const EMPTY_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [],
});

/**
 * Whole-probe budget for spawn, `initialize`, `session/new`, and model listing. The ACP handshake
 * is the whole health check: `hermes --version` runs Hermes's synchronous update check (git plus
 * GitHub, 20s per git call), so it is no measure of whether Hermes can run.
 */
const HERMES_ACP_MODEL_DISCOVERY_TIMEOUT_MS = HERMES_ACP_READINESS_TIMEOUT_MS;

/** Offered only until the first check ends: Hermes serves no such model without credentials. */
const HERMES_BUILT_IN_MODELS: ReadonlyArray<ServerProviderModel> = [
  {
    slug: HERMES_FALLBACK_MODEL_ID,
    name: "Hermes 4",
    isCustom: false,
    capabilities: EMPTY_CAPABILITIES,
  },
];

/** Reads none of Hermes's files, so its models carry no reasoning selector. */
const disabledHermesSnapshot = (
  hermesSettings: HermesSettings,
  checkedAt: string,
): ServerProviderDraft =>
  buildServerProvider({
    presentation: HERMES_PRESENTATION,
    enabled: false,
    checkedAt,
    models: providerModelsFromSettings([], hermesSettings.customModels, EMPTY_CAPABILITIES),
    probe: {
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Hermes is disabled in T3 Code settings.",
    },
  });

export const buildInitialHermesProviderSnapshot = Effect.fn(
  "HermesProvider.buildInitialHermesProviderSnapshot",
)(function* (
  hermesSettings: HermesSettings,
  environment: NodeJS.ProcessEnv = process.env,
): Effect.fn.Return<ServerProviderDraft> {
  const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
  if (!hermesSettings.enabled) return disabledHermesSnapshot(hermesSettings, checkedAt);
  const models = hermesModelsFromSettings(
    hermesSettings.customModels,
    readHermesReasoningContext(environment),
    HERMES_BUILT_IN_MODELS,
  );

  return buildServerProvider({
    presentation: HERMES_PRESENTATION,
    enabled: true,
    checkedAt,
    models,
    slashCommands: HERMES_SLASH_COMMANDS,
    probe: {
      installed: true,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: "Checking Hermes CLI availability...",
    },
  });
});

/**
 * Attaches the reasoning-effort selector to every model that has one and keeps fast-mode discovery
 * on the models Hermes marked, so discovered, built-in, and custom models are treated alike.
 */
function withHermesReasoningCapabilities(
  models: ReadonlyArray<ServerProviderModel>,
  context: HermesReasoningContext,
): ReadonlyArray<ServerProviderModel> {
  return models.map((model) => {
    const reasoning = buildHermesModelCapabilities({ slug: model.slug, context });
    const fastMode = model.capabilities?.optionDescriptors?.find(
      (descriptor) => descriptor.id === HERMES_FAST_MODE_OPTION_ID,
    );
    return {
      ...model,
      capabilities:
        fastMode === undefined
          ? reasoning
          : createModelCapabilities({
              optionDescriptors: [...(reasoning.optionDescriptors ?? []), fastMode],
            }),
    };
  });
}

function hermesModelsFromSettings(
  customModels: ReadonlyArray<string> | undefined,
  context: HermesReasoningContext,
  builtInModels: ReadonlyArray<ServerProviderModel>,
): ReadonlyArray<ServerProviderModel> {
  return withHermesReasoningCapabilities(
    providerModelsFromSettings(builtInModels, customModels ?? [], EMPTY_CAPABILITIES),
    context,
  );
}

function buildHermesDiscoveredModelsFromSessionModelState(
  modelState: EffectAcpSchema.SessionModelState | null | undefined,
): ReadonlyArray<ServerProviderModel> {
  if (!modelState || modelState.availableModels.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  // A probe's fresh session starts on the model Hermes's own config names.
  const defaultSlug = resolveHermesAcpBaseModelId(modelState.currentModelId);
  return modelState.availableModels
    .map((model): ServerProviderModel | undefined => {
      const slug = resolveHermesAcpBaseModelId(model.modelId);
      if (!slug || seen.has(slug)) {
        return undefined;
      }
      seen.add(slug);
      return {
        slug,
        name: model.name.trim() || slug,
        isCustom: false,
        ...(slug === defaultSlug ? { isDefault: true } : {}),
        capabilities: hermesModelSupportsFastMode(model)
          ? createModelCapabilities({ optionDescriptors: [HERMES_FAST_MODE_DESCRIPTOR] })
          : EMPTY_CAPABILITIES,
      };
    })
    .filter((model): model is ServerProviderModel => model !== undefined);
}

const UPSTREAM_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  anthropic: "Anthropic",
  copilot: "GitHub Copilot",
  custom: "Custom endpoint",
  deepseek: "DeepSeek",
  gemini: "Gemini",
  minimax: "MiniMax",
  nous: "Nous Portal",
  openai: "OpenAI",
  "openai-codex": "OpenAI Codex",
  openrouter: "OpenRouter",
  xai: "xAI",
  zai: "Z.AI",
};

/**
 * The upstreams Hermes is configured to talk to, for the auth card. Its model ids are
 * `provider:model`, or `custom:<name>:<model>` for an endpoint the user named, so they tell which
 * credentials Hermes resolved without reading `~/.hermes/.env`.
 */
function deriveConfiguredUpstreams(
  modelState: EffectAcpSchema.SessionModelState | null | undefined,
): ReadonlyArray<string> {
  const upstreams = new Set<string>();
  for (const { modelId } of modelState?.availableModels ?? []) {
    const provider = parseHermesModelSlug(modelId)?.provider;
    // `auto` is Hermes's own routing of the configured model, not an account.
    if (!provider || provider === "auto") continue;
    upstreams.add(
      provider.startsWith("custom:")
        ? provider.slice("custom:".length)
        : (UPSTREAM_DISPLAY_NAMES[provider] ??
            provider.charAt(0).toUpperCase() + provider.slice(1)),
    );
  }
  return [...upstreams].sort((left, right) => left.localeCompare(right));
}

interface HermesAcpDiscovery {
  readonly version: string | null;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly upstreams: ReadonlyArray<string>;
  readonly signedOut: boolean;
}

/** Hermes always offers this method, and adds the provider's own once its credentials resolve. */
const HERMES_SETUP_AUTH_METHOD_ID = "hermes-setup";

/**
 * Hermes lists the model `config.yaml` names even without credentials, and its installer writes
 * one, so a lone current model only counts once a credential resolved. Several models mean another
 * provider has credentials.
 */
function isHermesSignedOut(
  authMethods: EffectAcpSchema.InitializeResponse["authMethods"],
  modelState: EffectAcpSchema.SessionModelState | null | undefined,
): boolean {
  const models = modelState?.availableModels ?? [];
  if (authMethods === undefined || authMethods.length === 0) return models.length === 0;
  return (
    authMethods.every((method) => method.id === HERMES_SETUP_AUTH_METHOD_ID) &&
    models.every((model) => model.modelId === modelState?.currentModelId)
  );
}

/**
 * How long the probe waits for Hermes's `available_commands_update`. Hermes schedules it on the
 * event loop immediately after `session/new` responds, so this only has to cover a round trip; on
 * timeout we keep the static seed. Deliberately short — it is wall-clock time added to every Hermes
 * health check, and missing it costs nothing but a slightly stale menu.
 */
const HERMES_ACP_COMMAND_ADVERTISEMENT_TIMEOUT_MS = 1_000;

const discoverHermesModelsViaAcp = Effect.fn("HermesProvider.discoverHermesModelsViaAcp")(
  function* (
    hermesSettings: HermesSettings,
    environment: NodeJS.ProcessEnv = process.env,
    commandAdvertisementTimeoutMs: number = HERMES_ACP_COMMAND_ADVERTISEMENT_TIMEOUT_MS,
    onRequestStarted?: (method: string) => Effect.Effect<void>,
  ) {
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const acp = yield* makeHermesAcpRuntime({
      hermesSettings,
      environment,
      childProcessSpawner,
      launch: "probe",
      // The whole-probe deadline bounds the handshake and reports which stage it reached.
      startupRequestTimeout: Duration.infinity,
      ...(onRequestStarted === undefined ? {} : { onRequestStarted }),
      cwd: process.cwd(),
      clientInfo: { name: "t3-code-provider-probe", version: "0.0.0" },
    });
    const started = yield* acp.start();
    if (onRequestStarted !== undefined) yield* onRequestStarted("command advertisement");
    const advertised = yield* acp.awaitSlashCommands.pipe(
      Effect.timeoutOption(commandAdvertisementTimeoutMs),
    );
    const slashCommands = Option.getOrElse(
      Option.filter(advertised, (commands) => commands.length > 0),
      () => HERMES_BUILT_IN_SLASH_COMMANDS,
    );
    return {
      version: parseGenericCliVersion(started.initializeResult.agentInfo?.version ?? ""),
      models: buildHermesDiscoveredModelsFromSessionModelState(started.sessionSetupResult.models),
      slashCommands: withCompactCommand(slashCommands),
      upstreams: deriveConfiguredUpstreams(started.sessionSetupResult.models),
      signedOut: isHermesSignedOut(
        started.initializeResult.authMethods,
        started.sessionSetupResult.models,
      ),
    } satisfies HermesAcpDiscovery;
  },
  Effect.scoped,
);

export const checkHermesProviderStatus = Effect.fn("checkHermesProviderStatus")(function* (
  hermesSettings: HermesSettings,
  environment: NodeJS.ProcessEnv = process.env,
  options?: {
    /**
     * Overrides how long the probe waits for `available_commands_update`.
     * Tests raise this so they wait on the advertisement receipt instead of
     * racing the production deadline under parallel load.
     */
    readonly commandAdvertisementTimeoutMs?: number;
  },
): Effect.fn.Return<
  ServerProviderDraft,
  never,
  ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom
> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!hermesSettings.enabled) return disabledHermesSnapshot(hermesSettings, checkedAt);
  // Read Hermes's models.dev cache and `config.yaml` once per probe: every
  // model in this snapshot resolves its reasoning ladder against the same two
  // files, and re-reading them per model would be the only I/O that scales
  // with the model count.
  const reasoningContext = readHermesReasoningContext(environment);
  const customModels = hermesModelsFromSettings(hermesSettings.customModels, reasoningContext, []);

  const discoveryTimeoutMs = resolveProviderProbeTimeoutMs(
    "hermes",
    HERMES_ACP_MODEL_DISCOVERY_TIMEOUT_MS,
    environment,
  );
  const discoveryStage = yield* Ref.make("process startup");
  const discoveryExit = yield* discoverHermesModelsViaAcp(
    hermesSettings,
    providerProbeEnvironment(environment),
    options?.commandAdvertisementTimeoutMs,
    (method) => Ref.set(discoveryStage, method),
  ).pipe(Effect.timeoutOption(discoveryTimeoutMs), Effect.exit);
  if (Exit.isFailure(discoveryExit)) {
    const missing = Option.exists(
      Cause.findErrorOption(discoveryExit.cause),
      (error) => error._tag === "AcpSpawnError" && isCommandMissingCause(error.cause),
    );
    yield* Effect.logWarning("Hermes ACP model discovery failed", {
      errorTag: causeErrorTag(discoveryExit.cause),
    });
    return buildServerProvider({
      presentation: HERMES_PRESENTATION,
      enabled: hermesSettings.enabled,
      checkedAt,
      models: customModels,
      slashCommands: HERMES_SLASH_COMMANDS,
      probe: {
        installed: !missing,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: missing
          ? "Hermes CLI (`hermes`) is not installed or not on PATH."
          : "Hermes CLI is installed but ACP startup failed. Check server logs for details.",
      },
    });
  }
  if (Option.isNone(discoveryExit.value)) {
    const stage = yield* Ref.get(discoveryStage);
    yield* Effect.logWarning(
      `Hermes ACP model discovery timed out after ${discoveryTimeoutMs}ms during ${stage}.`,
    );
    return buildServerProvider({
      presentation: HERMES_PRESENTATION,
      enabled: hermesSettings.enabled,
      checkedAt,
      models: customModels,
      slashCommands: HERMES_SLASH_COMMANDS,
      probe: {
        installed: true,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: `Hermes CLI is installed but ACP model discovery did not finish within ${discoveryTimeoutMs / 1000}s during ${stage}; Hermes may still be starting up.`,
      },
    });
  }
  const discovery = discoveryExit.value.value;
  if (discovery.signedOut) {
    return buildServerProvider({
      presentation: HERMES_PRESENTATION,
      enabled: hermesSettings.enabled,
      checkedAt,
      models: customModels,
      slashCommands: discovery.slashCommands,
      probe: {
        installed: true,
        version: discovery.version,
        status: "error",
        auth: { status: "unauthenticated" },
        message: "Hermes has no model provider set up. Run `hermes model` to sign in to one.",
      },
    });
  }

  return buildServerProvider({
    presentation: HERMES_PRESENTATION,
    enabled: hermesSettings.enabled,
    checkedAt,
    models: hermesModelsFromSettings(
      hermesSettings.customModels,
      reasoningContext,
      discovery.models,
    ),
    slashCommands: discovery.slashCommands,
    probe: {
      installed: true,
      version: discovery.version,
      ...(discovery.models.length > 0
        ? { status: "ready" }
        : {
            status: "warning",
            message: "Hermes is signed in but lists no models. Run `hermes model` to choose one.",
          }),
      auth: {
        status: "authenticated",
        ...(discovery.upstreams.length > 0 ? { label: discovery.upstreams.join(", ") } : {}),
      },
    },
  });
});

// Each check boots a full `hermes acp` and opens a session, so a working Hermes is left alone. One
// without credentials or models is not: what is added in a terminal must still show up.
export const shouldRefreshHermesProviderOnInterval = (
  snapshot: Pick<ServerProvider, "status" | "auth">,
): boolean => snapshot.status !== "ready" || snapshot.auth.status !== "authenticated";

export const enrichHermesSnapshot = (input: {
  readonly snapshot: ServerProvider;
  readonly maintenanceCapabilities: ProviderMaintenanceCapabilities;
  readonly enableProviderUpdateChecks?: boolean;
  readonly publishSnapshot: (snapshot: ServerProvider) => Effect.Effect<void>;
  readonly httpClient: HttpClient.HttpClient;
  readonly latestVersions: ProviderLatestVersions.ProviderLatestVersions["Service"];
  readonly onUpdateAvailable?: (version: string) => Effect.Effect<void>;
}): Effect.Effect<void> => {
  const { snapshot, publishSnapshot } = input;

  return enrichProviderSnapshotWithVersionAdvisory(snapshot, input.maintenanceCapabilities, {
    enableProviderUpdateChecks: input.enableProviderUpdateChecks,
  }).pipe(
    Effect.provideService(HttpClient.HttpClient, input.httpClient),
    Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, input.latestVersions),
    Effect.tap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
    Effect.flatMap((enrichedSnapshot) =>
      input.enableProviderUpdateChecks !== false &&
      enrichedSnapshot.versionAdvisory?.status === "behind_latest" &&
      enrichedSnapshot.versionAdvisory.latestVersion &&
      input.onUpdateAvailable
        ? input.onUpdateAvailable(enrichedSnapshot.versionAdvisory.latestVersion)
        : Effect.void,
    ),
    Effect.catchCause((cause) =>
      Effect.logWarning("Hermes version advisory enrichment failed", {
        errorTag: causeErrorTag(cause),
      }),
    ),
    Effect.asVoid,
  );
};
