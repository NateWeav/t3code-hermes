/** Reads canonical Hermes Agent usage totals from `state.db`. */
import * as NodeSqlite from "node:sqlite";

import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironment,
} from "@t3tools/contracts/providerInstance";
import type { HermesSettings } from "@t3tools/contracts/settings";
import type { UsageSummary } from "@t3tools/contracts/usage";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import type {
  ProviderUsageReader,
  ProviderUsageScan,
  UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { canonicalHermesHome } from "../hermes/hermesCronState.ts";
import { hermesInstanceEnvironment, resolveHermesLaunch } from "../hermes/hermesLaunch.ts";
import { readDirectoryVolumeId } from "./usageTranscriptReader.ts";

interface HermesSessionRow {
  readonly id: unknown;
  readonly model: unknown;
  readonly started_at: unknown;
  readonly ended_at: unknown;
  readonly last_message_at: unknown;
  readonly input_tokens: unknown;
  readonly output_tokens: unknown;
  readonly cache_read_tokens: unknown;
  readonly cache_write_tokens: unknown;
  readonly reasoning_tokens: unknown;
  readonly estimated_cost_usd: unknown;
  readonly actual_cost_usd: unknown;
  readonly api_call_count: unknown;
}

function nonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function positiveFiniteNumber(value: unknown): number | null {
  const number = finiteNumber(value);
  return number !== null && number > 0 ? number : null;
}

function unixSeconds(value: unknown): number | null {
  const seconds = finiteNumber(value);
  return seconds === null || seconds < 0 ? null : seconds;
}

/**
 * Returns one record per Hermes session. Session counters are canonical and
 * cumulative, so they must not be combined with per-message token estimates.
 */
export function readHermesUsageRecords(
  dbPath: string,
  sinceMs: number,
): readonly UsageRecord[] | null {
  let database: NodeSqlite.DatabaseSync;
  try {
    database = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true, timeout: 5_000 });
  } catch {
    return null;
  }

  try {
    // Older Hermes databases predate the per-session API call counter.
    const hasCallCount = database
      .prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'api_call_count'")
      .get();
    const rows = database
      .prepare(`
        SELECT
          s.id,
          s.model,
          s.started_at,
          s.ended_at,
          MAX(m.timestamp) AS last_message_at,
          s.input_tokens,
          s.output_tokens,
          s.cache_read_tokens,
          s.cache_write_tokens,
          s.reasoning_tokens,
          s.estimated_cost_usd,
          s.actual_cost_usd,
          ${hasCallCount ? "s.api_call_count" : "NULL"} AS api_call_count
        FROM sessions s
        LEFT JOIN messages m ON m.session_id = s.id
        GROUP BY s.id
        HAVING MAX(
          s.started_at,
          COALESCE(s.ended_at, 0),
          COALESCE(MAX(m.timestamp), 0)
        ) >= ?
        ORDER BY s.started_at
      `)
      .all(sinceMs / 1000) as unknown as readonly HermesSessionRow[];

    const records: UsageRecord[] = [];
    for (const row of rows) {
      if (typeof row.id !== "string" || row.id.length === 0) continue;
      if (typeof row.model !== "string" || row.model.trim().length === 0) continue;

      const totals = {
        uncachedInputTokens: nonNegativeInt(row.input_tokens),
        cachedInputTokens: nonNegativeInt(row.cache_read_tokens),
        cacheCreationTokens: nonNegativeInt(row.cache_write_tokens),
        outputTokens: nonNegativeInt(row.output_tokens),
        reasoningTokens: nonNegativeInt(row.reasoning_tokens),
      };
      if (
        totals.uncachedInputTokens +
          totals.cachedInputTokens +
          totals.cacheCreationTokens +
          totals.outputTokens ===
        0
      ) {
        continue;
      }

      const timestampSeconds =
        unixSeconds(row.last_message_at) ??
        unixSeconds(row.ended_at) ??
        unixSeconds(row.started_at);
      if (timestampSeconds === null) continue;

      const modelCalls = nonNegativeInt(row.api_call_count);
      records.push({
        provider: "hermes",
        timestampMs: timestampSeconds * 1000,
        model: row.model.trim(),
        sessionId: row.id,
        totals,
        speed: "standard",
        // Hermes initializes unknown costs to numeric zero. Zero is not a
        // provider-reported price: let T3's model-rate table estimate it.
        reportedCostUsd:
          positiveFiniteNumber(row.actual_cost_usd) ?? positiveFiniteNumber(row.estimated_cost_usd),
        // Session counters sum every model call, so context-tier pricing needs the call count.
        ...(modelCalls > 1 ? { modelCalls } : {}),
        dedupeKey: null,
      });
    }
    return records;
  } catch {
    return null;
  } finally {
    database.close();
  }
}

export type HermesUsageReaderEnv = FileSystem.FileSystem | Path.Path;

const HERMES_DRIVER_KIND = ProviderDriverKind.make("hermes");

function hasUnresolvedHermesHome(
  environment: ProviderInstanceEnvironment,
  hostEnvironment: NodeJS.ProcessEnv,
  homeDirectory: string,
  windows: boolean,
): boolean {
  const match = (name: string) =>
    environment.findLast((variable) =>
      windows ? variable.name.toUpperCase() === name : variable.name === name,
    );
  const readHost = (name: string) =>
    (windows
      ? Object.entries(hostEnvironment).findLast(([key]) => key.toUpperCase() === name)?.[1]
      : hostEnvironment[name]
    )?.trim();
  const isTilde = (value: string) =>
    value === "~" || value.startsWith("~/") || (windows && value.startsWith("~\\"));

  const hermesHome = match("HERMES_HOME");
  if (hermesHome !== undefined) {
    if (typeof hermesHome.value !== "string") return true;
    // mergeProviderInstanceEnvironment expands a leading `~` against HostProcess.HomeDirectory.
    const expanded = expandHomePath(hermesHome.value, homeDirectory).trim();
    if (expanded !== "" && !isTilde(expanded)) return false;
  } else {
    const hostHermesHome = readHost("HERMES_HOME");
    if (hostHermesHome !== undefined && hostHermesHome !== "" && !isTilde(hostHermesHome)) {
      return false;
    }
  }
  const homeValue = match("HOME")?.value;
  if (homeValue !== undefined && typeof homeValue !== "string") return true;
  const userProfile = match("USERPROFILE");
  if (windows) {
    // On Windows Python's Path.home() reads USERPROFILE even when HOME is set.
    return userProfile !== undefined && typeof userProfile.value !== "string";
  }
  if (homeValue !== undefined ? homeValue.trim() !== "" : Boolean(readHost("HOME"))) {
    return false;
  }
  return userProfile !== undefined && typeof userProfile.value !== "string";
}

/**
 * Hermes session counters are canonical and cumulative, so each database is
 * one source rather than per-message transcript records. Every profile under
 * `<home>/profiles/<name>` keeps its own state.db and sessions.
 */
export const hermesUsageReader: ProviderUsageReader<HermesSettings, HermesUsageReaderEnv> = {
  kind: "scan",
  provider: "hermes",
  scan: Effect.fn("hermesUsageReader.scan")(function* ({ instances, settings, windowStartMs }) {
    if (instances.length === 0) return [];
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const hostEnvironment = yield* HostProcess.Environment;
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const windows = (yield* HostProcess.Platform) === "win32";
    const realPath = (target: string) =>
      fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => target));

    // Databases, not homes, are compared: a home can link to another home's state.db.
    const databaseOf = (home: string) => realPath(path.join(home, "state.db"));

    const defaultId = defaultInstanceIdForDriver(HERMES_DRIVER_KIND);
    const providerInstances: Readonly<Record<string, ProviderInstanceConfig>> = {
      [defaultId]: { driver: HERMES_DRIVER_KIND },
      ...settings.providerInstances,
    };

    const configuredHomes = new Set<string>();
    for (const { instanceId, config, environment } of instances) {
      const rawInstance = providerInstances[instanceId];
      if (
        rawInstance !== undefined &&
        hasUnresolvedHermesHome(
          hermesInstanceEnvironment(rawInstance, homeDirectory),
          hostEnvironment,
          homeDirectory,
          windows,
        )
      ) {
        continue;
      }
      const folder =
        config === undefined ? [] : resolveHermesLaunch(config, [], homeDirectory).environment;
      configuredHomes.add(
        yield* canonicalHermesHome(yield* mergeProviderInstanceEnvironment(folder, environment)),
      );
    }
    const databases = new Set<string>();
    for (const home of configuredHomes) databases.add(yield* databaseOf(home));

    // An allowed home's profiles are read with it, except one that is the home of an instance
    // that is off or not allowed. When such an instance keeps its home in a secret, we cannot tell
    // which profile it owns, so profiles are left unread.
    const allowedIds = new Set<string>(instances.map(({ instanceId }) => instanceId));
    const unreadDatabases = new Set<string>();
    let hasUnknownExcludedHome = false;
    for (const [id, instance] of Object.entries(providerInstances)) {
      if (instance.driver !== HERMES_DRIVER_KIND || allowedIds.has(id)) continue;
      const instanceEnvironment = hermesInstanceEnvironment(instance, homeDirectory);
      if (hasUnresolvedHermesHome(instanceEnvironment, hostEnvironment, homeDirectory, windows)) {
        hasUnknownExcludedHome = true;
        continue;
      }
      const home = yield* canonicalHermesHome(
        yield* mergeProviderInstanceEnvironment(instanceEnvironment, hostEnvironment),
      );
      unreadDatabases.add(yield* databaseOf(home));
    }

    if (!hasUnknownExcludedHome) {
      for (const home of configuredHomes) {
        const profilesDir = path.join(home, "profiles");
        const profiles = yield* fileSystem
          .readDirectory(profilesDir)
          .pipe(Effect.orElseSucceed((): string[] => []));
        for (const name of profiles.toSorted()) {
          if (name.startsWith(".")) continue;
          // A profile that never ran has no database. One that cannot be resolved cannot be checked.
          const database = yield* fileSystem
            .realPath(path.join(profilesDir, name, "state.db"))
            .pipe(Effect.orElseSucceed(() => null));
          if (database !== null && !unreadDatabases.has(database)) databases.add(database);
        }
      }
    }

    const scanned: ProviderUsageScan[] = [];
    for (const hermesDb of databases) {
      const hermesExists = yield* fileSystem
        .exists(hermesDb)
        .pipe(Effect.catchCause(() => Effect.succeed(false)));
      const hermesRecords = hermesExists
        ? yield* Effect.sync(() => readHermesUsageRecords(hermesDb, windowStartMs))
        : [];
      scanned.push({
        dir: hermesDb,
        // The profile home, not the database file, identifies the source.
        volumeId: yield* Effect.promise(() => readDirectoryVolumeId(path.dirname(hermesDb))),
        files: hermesExists ? [{ path: hermesDb, records: hermesRecords ?? [] }] : null,
        status: hermesRecords === null ? "failed" : "ok",
        ...(hermesExists
          ? hermesRecords === null
            ? { message: "Hermes state database could not be read." }
            : {}
          : { message: "No Hermes state database on this environment." }),
      });
    }
    return scanned;
  }),
};

/**
 * Clients built without the fork's `hermes` usage kind (the upstream apps) reject the whole
 * summary on one unknown provider, even inside its forward-compatible arrays.
 */
export function usageSummaryForClient(
  summary: UsageSummary,
  client: { readonly hermesUsage: boolean },
): UsageSummary {
  if (client.hermesUsage) return summary;
  return {
    ...summary,
    buckets: summary.buckets.filter((bucket) => bucket.provider !== "hermes"),
    sources: summary.sources.filter((source) => source.fingerprint.provider !== "hermes"),
  };
}
