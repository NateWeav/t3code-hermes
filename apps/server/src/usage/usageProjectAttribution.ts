import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { BUILT_IN_USAGE_DRIVERS } from "../provider/builtInDrivers.ts";

const usageProviderByDriver = new Map(
  BUILT_IN_USAGE_DRIVERS.flatMap(({ driverKind, usage }) =>
    usage === undefined ? [] : [[driverKind, usage.provider] as const],
  ),
);

export const readUsageProjectLookup = Effect.fn("UsageService.readProjectLookup")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly driver: Parameters<typeof usageProviderByDriver.get>[0];
    readonly native_id: string;
    readonly project_id: string;
  }>`
    SELECT DISTINCT provider.driver,
      json_extract(provider.payload_json, '$.nativeThreadRef.nativeId') AS native_id,
      thread.project_id
    FROM orchestration_v2_projection_provider_threads AS provider
    JOIN orchestration_v2_projection_threads AS thread ON thread.thread_id = provider.thread_id
    WHERE native_id IS NOT NULL AND native_id != ''
  `;
  const projects = new Map<string, string | null>();
  for (const row of rows) {
    const provider = usageProviderByDriver.get(row.driver);
    if (provider === undefined) continue;
    const key = `${provider}\u0000${row.native_id}`;
    const previous = projects.get(key);
    projects.set(
      key,
      previous === undefined || previous === row.project_id ? row.project_id : null,
    );
  }
  return {
    projectForRecord: (record: UsageRecord) =>
      projects.get(`${record.provider}\u0000${record.sessionId}`) ?? undefined,
    // Cached per-file rollups hold project totals, so they are reused only while this matches.
    version: [...projects]
      .map(([key, projectId]) => `${key}\u0001${projectId ?? ""}`)
      .toSorted()
      .join("\u0002"),
  };
});
