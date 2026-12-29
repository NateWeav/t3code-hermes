import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  collectLimitAccounts,
  collectLimitPools,
  collectProviderUsageLimits,
  collectThreadUsageLimits,
  displayLimitWindows,
  hubRoutes,
  instanceHubs,
  sortUsageWindows,
  type LimitPoolWindow,
} from "@t3tools/shared/usageLimits";
import { limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { providerClients } from "@t3tools/client-runtime/provider-clients";

export type ThreadDetailsLimits =
  | { readonly kind: "instance"; readonly limits: ServerProviderUsageLimits }
  | { readonly kind: "pool"; readonly windows: readonly LimitPoolWindow[] };

// collectLimitAccounts keys its input by environment; the card reads one, so any id serves.
const CARD_ENVIRONMENT = EnvironmentId.make("thread-details");

export function resolveThreadDetailsLimits(
  providerInstanceId: ProviderInstanceId | null,
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
  otherEnvironmentSources: UsageLimitSourceSnapshots = [],
): ThreadDetailsLimits | null {
  const provider = providers.find((entry) => entry.instanceId === providerInstanceId);
  if (!provider) return null;
  const report = collectProviderUsageLimits(provider.instanceId, providers, sources, now, model);
  // Only this instance's data: the report keeps one instance per login, and any other entry may be
  // a different login or workspace, so fall back to the instance's own snapshot.
  const fallbackOwn = provider.usageLimits;
  const fallbackWindows = fallbackOwn
    ? sortUsageWindows(provider.driver, fallbackOwn.windows)
    : undefined;
  const own =
    report?.accounts.find((entry) => entry.instanceId === provider.instanceId)?.limits ??
    (fallbackOwn && fallbackWindows !== fallbackOwn.windows
      ? { ...fallbackOwn, windows: fallbackWindows! }
      : fallbackOwn);
  // Hermes has no hub endpoint of its own; pool the local sources for the model's provider.
  if (provider.auth.endpoint === undefined && (!own || own.unavailable?.reason === "unsupported")) {
    const pooled = collectThreadUsageLimits({
      environmentId: CARD_ENVIRONMENT,
      instanceId: provider.instanceId,
      model,
      providers,
      sources,
      now,
    });
    if (pooled && pooled.windows.length > 0) return { kind: "pool", windows: pooled.windows };
  }
  const native = own ? ({ kind: "instance", limits: own } as const) : null;
  if (own && limitsNotice(own) === null) return native;
  const hubs = instanceHubs(provider, sources, otherEnvironmentSources);
  return hubPool(provider.driver, model, providers, hubs, now) ?? native;
}

function resolveThreadHttpQuotas(
  providerInstanceId: ProviderInstanceId | null,
  sources: UsageLimitSourceSnapshots,
) {
  if (providerInstanceId === null) return [];
  return sources.flatMap((source) =>
    source.kind === "http"
      ? (source.quotaAccounts ?? []).flatMap((account) =>
          account.providerInstanceId === providerInstanceId
            ? account.windows.map((window) => ({
                key: JSON.stringify([source.id, account.id, window.id]),
                accountLabel: account.label,
                window,
              }))
            : [],
        )
      : [],
  );
}

export function nextPoolReset(window: LimitPoolWindow, now: number) {
  const pooled = window.members.length > 1;
  return (
    window.resets.find((reset) => reset.at > now && (!pooled || reset.restoresPercent > 0)) ?? null
  );
}

function hubPool(
  driver: ServerProvider["driver"],
  model: string | null,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): ThreadDetailsLimits | null {
  const routes = hubRoutes(sources, driver, model);
  const routed = sources.map((source) => ({
    ...source,
    accounts: source.accounts.filter(routes),
  }));
  const readable = routed
    .flatMap((source) => source.accounts)
    .filter((account) => limitsNotice(account.usageLimits) === null);
  if (readable.length === 0) return null;
  // A signed-in login joins the pool only as a fresher reading of an account the hub routes to.
  const signedIn = providers.filter((provider) =>
    readable.some(
      (account) =>
        account.driver === provider.driver &&
        account.workspaceId === provider.auth.workspaceId &&
        account.email !== undefined &&
        account.email.toLowerCase() === provider.auth.email?.toLowerCase(),
    ),
  );
  const presentations = new Map([
    [
      CARD_ENVIRONMENT,
      {
        entry: { target: { label: "" } },
        serverConfig: { providers: signedIn, usageLimitSources: routed },
      },
    ],
  ]);
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  return pools.length > 0 ? { kind: "pool", windows: pools.flatMap(displayLimitWindows) } : null;
}

export function poolSources(window: Pick<LimitPoolWindow, "members">) {
  const hubs = window.members.flatMap(({ account }) =>
    account.environments.length === 0 && account.sourceLabel ? [account.sourceLabel] : [],
  );
  const signedIn = window.members.some(({ account }) => account.environments.length > 0);
  return { hubs: [...new Set(hubs)], signedIn };
}

export interface ThreadUsageGroup {
  readonly key: string;
  readonly instanceId: ProviderInstanceId;
  readonly label: string;
  /** The thread's own provider; its rows stay unlabeled when it is the only group. */
  readonly primary: boolean;
  readonly limits: ThreadDetailsLimits | null;
  readonly quotas: ReturnType<typeof resolveThreadHttpQuotas>;
}

type UsageSubagent = Pick<
  OrchestrationV2Subagent,
  "providerInstanceId" | "model" | "executedModel" | "modelSelection" | "remoteChild"
>;

function providerLabel(provider: ServerProvider | undefined, instanceId: string) {
  return (
    provider?.displayName ??
    (provider ? providerClients.get(provider.driver)?.label : undefined) ??
    instanceId
  );
}

function modelLabel(provider: ServerProvider | undefined, model: string) {
  const entry = provider?.models.find((m) => m.slug === model);
  return entry?.shortName ?? entry?.name ?? model;
}

function limitsFingerprint(limits: ThreadDetailsLimits | null) {
  if (limits === null) return "none";
  return limits.kind === "pool"
    ? JSON.stringify(limits.windows.map((window) => [window.id, window.remainingPercent]))
    : JSON.stringify([
        limits.limits.unavailable?.reason ?? null,
        limits.limits.windows.map((window) => [window.id, window.usedPercent]),
      ]);
}

/**
 * The thread's primary provider first, then one group per provider instance its subagents ran on.
 * Limits belong to the account, not the model, so groups are named by provider; models are named
 * only when one instance shows differing bars for different models.
 */
export function resolveThreadUsageGroups(input: {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  readonly subagents: readonly UsageSubagent[];
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly otherEnvironmentSources?: UsageLimitSourceSnapshots;
  readonly now: number;
}): readonly ThreadUsageGroup[] {
  const { providers, sources, now } = input;
  const targets: { instanceId: ProviderInstanceId; model: string | null }[] = [];
  if (input.providerInstanceId !== null) {
    targets.push({ instanceId: input.providerInstanceId, model: input.model });
  }
  for (const subagent of input.subagents) {
    // A remote child spends another environment's providers, which this one cannot read.
    if (subagent.remoteChild !== undefined) continue;
    const model = subagent.executedModel ?? subagent.modelSelection?.model ?? subagent.model;
    if (
      !targets.some(
        (target) => target.instanceId === subagent.providerInstanceId && target.model === model,
      )
    ) {
      targets.push({ instanceId: subagent.providerInstanceId, model });
    }
  }
  const groups: {
    readonly key: string;
    readonly instanceId: ProviderInstanceId;
    readonly provider: ServerProvider | undefined;
    readonly fingerprint: string;
    readonly models: string[];
    readonly limits: ThreadDetailsLimits | null;
    readonly quotas: ThreadUsageGroup["quotas"];
  }[] = [];
  for (const [index, target] of targets.entries()) {
    const provider = providers.find((entry) => entry.instanceId === target.instanceId);
    if (index > 0 && !provider) continue;
    const limits = resolveThreadDetailsLimits(
      target.instanceId,
      target.model,
      providers,
      sources,
      now,
      input.otherEnvironmentSources,
    );
    const quotas = resolveThreadHttpQuotas(target.instanceId, sources);
    if (index > 0 && limits === null && quotas.length === 0) continue;
    const fingerprint = limitsFingerprint(limits);
    const same = groups.find(
      (group) => group.instanceId === target.instanceId && group.fingerprint === fingerprint,
    );
    if (same) {
      if (target.model !== null && !same.models.includes(target.model)) {
        same.models.push(target.model);
      }
      continue;
    }
    groups.push({
      key: JSON.stringify([target.instanceId, target.model]),
      instanceId: target.instanceId,
      provider,
      fingerprint,
      models: target.model === null ? [] : [target.model],
      limits,
      quotas,
    });
  }
  return groups.flatMap((group, index) => {
    if (group.limits === null && group.quotas.length === 0) return [];
    const name = providerLabel(group.provider, group.instanceId);
    const splitByModel =
      groups.filter((other) => other.instanceId === group.instanceId).length > 1 &&
      group.models.length > 0;
    return [
      {
        key: group.key,
        instanceId: group.instanceId,
        label: splitByModel
          ? `${name} · ${group.models.map((model) => modelLabel(group.provider, model)).join(", ")}`
          : name,
        primary: index === 0 && input.providerInstanceId !== null,
        limits: group.limits,
        quotas: group.quotas,
      },
    ];
  });
}
