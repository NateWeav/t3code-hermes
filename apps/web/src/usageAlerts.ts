import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { UsageAlertRule, UsageAlerts } from "@t3tools/contracts/settings";
import { collectThreadUsageLimits, remainingPercent } from "@t3tools/shared/usageLimits";

/**
 * Fork: usage alerts. A rule names providers (driver kinds) or model slugs and, per limit window
 * kind, the room left at which a thread on them should warn. Orange once a window crosses its
 * threshold, a deeper orange with a faster pulse once it is spent.
 */
export type UsageAlertLevel = "low" | "out";

export interface UsageAlertWindow {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly left: number;
  readonly threshold: number;
  readonly resetsAt: string | null;
}

export interface UsageAlert {
  readonly level: UsageAlertLevel;
  /** Windows past their threshold, the emptiest first. */
  readonly windows: readonly UsageAlertWindow[];
}

/** The window kinds a rule can set a threshold for, in display order. */
export const USAGE_ALERT_WINDOW_KINDS = ["session", "weekly", "monthly", "other"] as const;
export type UsageAlertWindowKind = (typeof USAGE_ALERT_WINDOW_KINDS)[number];

const bareModel = (model: string) => model.trim().toLowerCase().split(/[/:]/).at(-1) ?? "";

export function usageAlertRuleMatches(
  rule: Pick<UsageAlertRule, "scope" | "targets">,
  target: { readonly driver: string | null; readonly model: string | null },
): boolean {
  if (rule.scope === "provider") {
    return target.driver !== null && rule.targets.includes(target.driver);
  }
  if (target.model === null) return false;
  // Hubs and ACP agents prefix the slug ("cliproxy:claude-opus-5-5"); compare the bare model.
  const model = bareModel(target.model);
  return rule.targets.some((slug) => bareModel(slug) === model);
}

/** The lowest threshold set for each window kind across the matching rules (0 = unset). */
export function usageAlertThresholds(
  rules: readonly UsageAlertRule[],
  target: { readonly driver: string | null; readonly model: string | null },
): ReadonlyMap<string, number> {
  const thresholds = new Map<string, number>();
  for (const rule of rules) {
    if (!usageAlertRuleMatches(rule, target)) continue;
    for (const [kind, threshold] of Object.entries(rule.thresholds)) {
      if (threshold <= 0) continue;
      // Two rules on one window: the higher threshold warns first, so it wins.
      thresholds.set(kind, Math.max(thresholds.get(kind) ?? 0, threshold));
    }
  }
  return thresholds;
}

/** Pure: which windows of a thread's limits sit at or under their thresholds. */
export function resolveUsageAlert(
  windows: ReadonlyArray<{
    readonly id: string;
    readonly kind: string;
    readonly label: string;
    readonly remainingPercent: number;
    readonly resetsAt?: string | null | undefined;
  }>,
  thresholds: ReadonlyMap<string, number>,
): UsageAlert | null {
  const tripped: UsageAlertWindow[] = [];
  for (const window of windows) {
    const threshold = thresholds.get(window.kind);
    if (threshold === undefined) continue;
    const left = Math.max(0, Math.min(100, Math.round(window.remainingPercent)));
    if (left > threshold) continue;
    tripped.push({
      id: window.id,
      kind: window.kind,
      label: window.label,
      left,
      threshold,
      resetsAt: window.resetsAt ?? null,
    });
  }
  if (tripped.length === 0) return null;
  tripped.sort((a, b) => a.left - b.left);
  return { level: tripped[0]!.left <= 0 ? "out" : "low", windows: tripped };
}

// collectThreadUsageLimits keys its input by environment; any id serves for one lookup.
const ALERT_ENVIRONMENT = "usage-alerts" as EnvironmentId;

export interface UsageAlertTarget {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
}

/**
 * The alert for one provider instance and model on one environment, read from the same pooled
 * hub and native windows the thread details card shows.
 */
export function resolveTargetUsageAlert(
  settings: UsageAlerts,
  target: UsageAlertTarget,
  providers: readonly ServerProvider[],
  sources: UsageLimitSourceSnapshots,
  now: number,
): UsageAlert | null {
  if (!settings.enabled || settings.rules.length === 0) return null;
  const provider = providers.find((entry) => entry.instanceId === target.providerInstanceId);
  const thresholds = usageAlertThresholds(settings.rules, {
    driver: provider?.driver ?? null,
    model: target.model,
  });
  if (thresholds.size === 0) return null;
  const limits = collectThreadUsageLimits({
    environmentId: ALERT_ENVIRONMENT,
    instanceId: target.providerInstanceId,
    model: target.model,
    providers,
    sources,
    now,
  });
  if (limits && limits.windows.length > 0) {
    return resolveUsageAlert(
      limits.windows.map((window) => ({
        id: window.id,
        kind: window.kind,
        label: window.label,
        remainingPercent: window.remainingPercent,
        resetsAt: nextReset(
          window.members.map((member) => member.window.resetsAt),
          now,
        ),
      })),
      thresholds,
    );
  }
  const own = provider?.usageLimits?.windows ?? [];
  return resolveUsageAlert(
    own.map((window) => ({
      id: window.id,
      kind: window.kind,
      label: window.label,
      remainingPercent: remainingPercent(window),
      resetsAt: window.resetsAt ?? null,
    })),
    thresholds,
  );
}

function nextReset(resets: ReadonlyArray<string | undefined>, now: number): string | null {
  let next: { at: number; value: string } | null = null;
  for (const value of resets) {
    if (!value) continue;
    const at = Date.parse(value);
    if (!(at > now) || (next !== null && at >= next.at)) continue;
    next = { at, value };
  }
  return next?.value ?? null;
}

/** Whether a thread in this run state carries the alert under the chosen scope. */
export function usageAlertAppliesToThread(
  settings: Pick<UsageAlerts, "threads">,
  running: boolean,
): boolean {
  return settings.threads === "all" || running;
}

export function sameUsageAlert(a: UsageAlert | null, b: UsageAlert | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.level === b.level &&
    a.windows.length === b.windows.length &&
    a.windows.every((window, index) => {
      const other = b.windows[index]!;
      return (
        window.id === other.id &&
        window.left === other.left &&
        window.threshold === other.threshold &&
        window.resetsAt === other.resetsAt
      );
    })
  );
}

export function newUsageAlertRule(id: string): UsageAlertRule {
  return { id, scope: "provider", targets: [], thresholds: { session: 25, weekly: 10 } };
}
