import type { EnvironmentId, UsageLimitSourceSnapshots } from "@t3tools/contracts";
import { useRef } from "react";

import { useClientSettings } from "./hooks/useSettings";
import { useNowMinute } from "./hooks/useNowMinute";
import { useEnvironmentProviders } from "./state/environments";
import { useServerConfigs } from "./state/entities";
import {
  resolveTargetUsageAlert,
  sameUsageAlert,
  type UsageAlert,
  type UsageAlertTarget,
} from "./usageAlerts";

const EMPTY_SOURCES: UsageLimitSourceSnapshots = [];

export type UsageAlertLookup = (
  environmentId: EnvironmentId,
  target: UsageAlertTarget,
) => UsageAlert | null;

const NO_ALERTS: UsageAlertLookup = () => null;

/**
 * Fork: a lookup from a thread's environment, provider instance and model to its usage alert.
 * Results are cached per target and keep their identity while the alert reads the same, so
 * memoized rows only re-render when their own ring changes.
 */
export function useUsageAlertLookup(): UsageAlertLookup {
  const settings = useClientSettings((s) => s.usageAlerts);
  const providersByEnvironment = useEnvironmentProviders();
  const serverConfigs = useServerConfigs();
  const nowMinute = useNowMinute();
  const previous = useRef(new Map<string, UsageAlert | null>());
  const lookup = useRef<{ deps: readonly unknown[]; fn: UsageAlertLookup } | null>(null);
  if (!settings.enabled || settings.rules.length === 0) {
    previous.current.clear();
    return NO_ALERTS;
  }
  const deps = [settings, providersByEnvironment, serverConfigs, nowMinute];
  if (
    lookup.current !== null &&
    lookup.current.deps.length === deps.length &&
    lookup.current.deps.every((dep, index) => dep === deps[index])
  ) {
    return lookup.current.fn;
  }
  const now = Date.parse(`${nowMinute}:00Z`);
  const computed = new Map<string, UsageAlert | null>();
  const fn: UsageAlertLookup = (environmentId, target) => {
    const key = JSON.stringify([environmentId, target.providerInstanceId, target.model]);
    if (computed.has(key)) return computed.get(key) ?? null;
    const next = resolveTargetUsageAlert(
      settings,
      target,
      providersByEnvironment.get(environmentId) ?? [],
      serverConfigs.get(environmentId)?.usageLimitSources ?? EMPTY_SOURCES,
      now,
    );
    const prior = previous.current.get(key);
    const stable = prior !== undefined && sameUsageAlert(prior, next) ? prior : next;
    computed.set(key, stable);
    previous.current.set(key, stable);
    return stable;
  };
  lookup.current = { deps, fn };
  return fn;
}
