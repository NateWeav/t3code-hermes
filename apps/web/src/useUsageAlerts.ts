import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageLimitSourceSnapshots } from "@t3tools/contracts/providerUsageLimits";
import type { UsageAlerts } from "@t3tools/contracts/settings";
import { useState } from "react";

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

function createUsageAlertLookup(
  settings: UsageAlerts,
  providers: ReturnType<typeof useEnvironmentProviders>,
  serverConfigs: ReturnType<typeof useServerConfigs>,
  nowMinute: string,
  previous: Map<string, UsageAlert | null>,
): UsageAlertLookup {
  if (!settings.enabled || settings.rules.length === 0) {
    previous.clear();
    return NO_ALERTS;
  }
  const now = Date.parse(`${nowMinute}:00Z`);
  const computed = new Map<string, UsageAlert | null>();
  return (environmentId, target) => {
    const key = JSON.stringify([environmentId, target.providerInstanceId, target.model]);
    if (computed.has(key)) return computed.get(key) ?? null;
    const next = resolveTargetUsageAlert(
      settings,
      target,
      providers.get(environmentId) ?? [],
      serverConfigs.get(environmentId)?.usageLimitSources ?? EMPTY_SOURCES,
      now,
    );
    const prior = previous.get(key);
    const stable = prior !== undefined && sameUsageAlert(prior, next) ? prior : next;
    computed.set(key, stable);
    previous.set(key, stable);
    return stable;
  };
}

/**
 * Fork: a lookup from a thread's environment, provider instance and model to its usage alert.
 * Results are cached per target and keep their identity while the alert reads the same, so
 * memoized rows only re-render when their own ring changes. The React Compiler caches the
 * lookup itself until one of its inputs changes.
 */
export function useUsageAlertLookup(): UsageAlertLookup {
  const settings = useClientSettings((s) => s.usageAlerts);
  const providersByEnvironment = useEnvironmentProviders();
  const serverConfigs = useServerConfigs();
  const nowMinute = useNowMinute();
  // Last alert per target across recomputes, so an unchanged alert keeps its identity.
  const [previous] = useState(() => new Map<string, UsageAlert | null>());
  return createUsageAlertLookup(
    settings,
    providersByEnvironment,
    serverConfigs,
    nowMinute,
    previous,
  );
}
