import type { ServerSettingsPatch, UsageLimitSourceConfig } from "@t3tools/contracts/settings";
import {
  isSecretReference,
  type SettingsSecretValue,
} from "@t3tools/contracts/settingsSecretValue";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";

import { secretForUrlOrSaved } from "../secretRequest.ts";

type Sources = Readonly<Record<string, UsageLimitSourceConfig>>;

/** A hub belongs to the user, so clients write it to every environment they can. */
export interface UsageLimitSourceTarget<EnvironmentId extends string> {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly sources: Sources;
}

export interface UsageLimitSourceWrite<EnvironmentId extends string> {
  readonly environmentId: EnvironmentId;
  readonly patch: ServerSettingsPatch;
}

/** What a form saves: an empty key keeps the one each environment has. */
export interface UsageLimitSourceInput {
  readonly url: string;
  readonly label: string;
  readonly managementKey: SettingsSecretValue;
  readonly enabled: boolean;
}

// HTTP quota sources answer for one environment's providers; only hubs span environments.
function hubEntries(sources: Sources): ReadonlyArray<readonly [string, UsageLimitSourceConfig]> {
  return Object.entries(sources).filter(([, source]) => source.kind === "cliproxy");
}

// Environments name the same hub differently, so its URL is its identity.
function hubKey(url: string): string {
  const trimmed = url.trim();
  try {
    return new URL(trimmed).href.replace(/\/+$/u, "");
  } catch {
    return trimmed.replace(/\/+$/u, "");
  }
}

/** The entry already saved for `url`, or an id that leaves every other hub in place. */
function usageLimitSourceId(url: string, sources: Sources): UsageLimitSourceId {
  const key = hubKey(url);
  const saved = hubEntries(sources).find(([, source]) => hubKey(source.url) === key);
  if (saved) return UsageLimitSourceId.make(saved[0]);
  let host = url;
  try {
    host = new URL(url).host;
  } catch {}
  const slug = host
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const base = `cliproxy-${slug || "hub"}`;
  let id = base;
  for (let suffix = 2; id in sources; suffix += 1) {
    id = `${base}-${suffix}`;
  }
  return UsageLimitSourceId.make(id);
}

export function planUsageLimitSourceAdd<EnvironmentId extends string>(
  targets: ReadonlyArray<UsageLimitSourceTarget<EnvironmentId>>,
  input: {
    readonly url: string;
    readonly managementKey: SettingsSecretValue;
    readonly label?: string;
  },
): ReadonlyArray<UsageLimitSourceWrite<EnvironmentId>> {
  const label = input.label?.trim();
  const config: UsageLimitSourceConfig = {
    kind: "cliproxy",
    url: input.url.trim(),
    managementKey:
      typeof input.managementKey === "string" ? input.managementKey.trim() : input.managementKey,
    enabled: true,
    ...(label ? { label } : {}),
  };
  return targets.map((target) => ({
    environmentId: target.environmentId,
    patch: { usageLimitSources: { [usageLimitSourceId(config.url, target.sources)]: config } },
  }));
}

const isSameSecretReference = (left: SettingsSecretValue, right: SettingsSecretValue) =>
  isSecretReference(left) &&
  isSecretReference(right) &&
  left.provider === right.provider &&
  left.reference === right.reference;

/** Saves the hub where it is, and with a newly entered key also where it is missing. */
export function planUsageLimitSourceEdit<EnvironmentId extends string>(
  targets: ReadonlyArray<UsageLimitSourceTarget<EnvironmentId>>,
  previous: UsageLimitSourceConfig,
  input: UsageLimitSourceInput,
): ReadonlyArray<UsageLimitSourceWrite<EnvironmentId>> {
  const previousKey = hubKey(previous.url);
  // The form opens on one environment's reference; leaving it there keeps what the others have.
  const entered = isSameSecretReference(input.managementKey, previous.managementKey)
    ? ""
    : input.managementKey;
  const label = input.label.trim();
  return targets.flatMap((target) => {
    const [id, saved] =
      hubEntries(target.sources).find(([, source]) => hubKey(source.url) === previousKey) ?? [];
    // A server drops a saved key when the URL's spelling changes.
    const url =
      entered === "" && saved !== undefined && hubKey(saved.url) === hubKey(input.url)
        ? saved.url
        : input.url;
    const managementKey = secretForUrlOrSaved(
      saved === undefined ? null : { url: saved.url, secret: saved.managementKey },
      url,
      entered,
    ).value;
    if (managementKey === "") return [];
    const config: UsageLimitSourceConfig = {
      kind: "cliproxy",
      url,
      managementKey,
      enabled: saved?.enabled ?? input.enabled,
      ...(label ? { label } : {}),
    };
    return [
      {
        environmentId: target.environmentId,
        patch: {
          usageLimitSources: {
            [id === undefined
              ? usageLimitSourceId(url, target.sources)
              : UsageLimitSourceId.make(id)]: config,
          },
        },
      },
    ];
  });
}

export function planUsageLimitSourceEnabled<EnvironmentId extends string>(
  targets: ReadonlyArray<UsageLimitSourceTarget<EnvironmentId>>,
  url: string,
  enabled: boolean,
): ReadonlyArray<UsageLimitSourceWrite<EnvironmentId>> {
  const key = hubKey(url);
  return targets.flatMap((target) => {
    const changed = hubEntries(target.sources).flatMap(([id, source]) =>
      hubKey(source.url) === key
        ? [[UsageLimitSourceId.make(id), { ...source, enabled }] as const]
        : [],
    );
    return changed.length === 0
      ? []
      : [
          {
            environmentId: target.environmentId,
            patch: { usageLimitSources: Object.fromEntries(changed) },
          },
        ];
  });
}

export function planUsageLimitSourceRemoval<EnvironmentId extends string>(
  targets: ReadonlyArray<UsageLimitSourceTarget<EnvironmentId>>,
  url: string,
): ReadonlyArray<UsageLimitSourceWrite<EnvironmentId>> {
  const key = hubKey(url);
  return targets.flatMap((target) => {
    const removed = hubEntries(target.sources).flatMap(([id, source]) =>
      hubKey(source.url) === key ? [[UsageLimitSourceId.make(id), null] as const] : [],
    );
    return removed.length === 0
      ? []
      : [
          {
            environmentId: target.environmentId,
            patch: { usageLimitSources: Object.fromEntries(removed) },
          },
        ];
  });
}

interface UsageLimitSourceCell<EnvironmentId extends string> {
  readonly environmentId: EnvironmentId;
  readonly id: UsageLimitSourceId;
  readonly source: UsageLimitSourceConfig;
}

interface UsageLimitSourceListing<EnvironmentId extends string> {
  readonly url: string;
  readonly label: string;
  readonly enabled: boolean;
  /** Where it is saved. Never empty. */
  readonly cells: ReadonlyArray<UsageLimitSourceCell<EnvironmentId>>;
  readonly missingFrom: ReadonlyArray<UsageLimitSourceTarget<EnvironmentId>>;
}

/** One row per hub across environments, with the environments that lack it. */
export function listUsageLimitSources<EnvironmentId extends string>(
  targets: ReadonlyArray<UsageLimitSourceTarget<EnvironmentId>>,
): ReadonlyArray<UsageLimitSourceListing<EnvironmentId>> {
  const hubs = new Map<
    string,
    {
      url: string;
      label: string | undefined;
      enabled: boolean;
      cells: Array<UsageLimitSourceCell<EnvironmentId>>;
    }
  >();
  for (const target of targets) {
    for (const [id, source] of hubEntries(target.sources)) {
      const key = hubKey(source.url);
      const hub = hubs.get(key) ?? {
        url: source.url,
        label: undefined,
        enabled: false,
        cells: [],
      };
      hub.label ??= source.label?.trim() || undefined;
      hub.enabled ||= source.enabled;
      hub.cells.push({
        environmentId: target.environmentId,
        id: UsageLimitSourceId.make(id),
        source,
      });
      hubs.set(key, hub);
    }
  }
  return Array.from(hubs.values(), (hub) => ({
    url: hub.url,
    label: hub.label ?? hub.url,
    enabled: hub.enabled,
    cells: hub.cells,
    missingFrom: targets.filter(
      (target) => !hub.cells.some((cell) => cell.environmentId === target.environmentId),
    ),
  }));
}
