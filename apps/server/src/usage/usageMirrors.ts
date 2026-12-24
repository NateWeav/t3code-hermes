/**
 * Copies of linked environments' usage, kept so this server can report a machine's usage while
 * that machine is offline. `UsageMirrorSync` writes two files per linked environment under
 * `<stateDir>/usage-mirrors/`: the export as the peer sent it, and a small record of when the
 * peer last confirmed it. Clients count a copy only where the machine does not answer itself.
 */
import { EnvironmentId, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import {
  UsageExport,
  type UsageSource,
  type UsageSourceFingerprint,
  type UsageSummary,
} from "@t3tools/contracts/usage";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const USAGE_MIRRORS_DIR_NAME = "usage-mirrors";
const META_SUFFIX = ".meta.json";
const DATA_SUFFIX = ".json";

const UsageMirrorMeta = Schema.Struct({
  label: TrimmedNonEmptyString,
  syncedAt: Schema.String,
  /** The peer's tag for the export on disk, sent back so an unchanged export is not sent again. */
  etag: Schema.String,
});

const UsageMirrorMetaJson = Schema.fromJsonString(UsageMirrorMeta);
export const decodeUsageExport = Schema.decodeUnknownOption(Schema.fromJsonString(UsageExport));
const decodeMeta = Schema.decodeUnknownOption(UsageMirrorMetaJson);
export const encodeUsageMirrorMeta = Schema.encodeSync(UsageMirrorMetaJson);

/** An environment id names its files, so one that could leave the directory has none. */
const isFileName = (environmentId: string) => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(environmentId);

export const usageMirrorPaths = Effect.fn("usageMirrorPaths")(function* (
  stateDir: string,
  environmentId: EnvironmentId,
) {
  const path = yield* Path.Path;
  if (!isFileName(environmentId)) return null;
  const dir = path.join(stateDir, USAGE_MIRRORS_DIR_NAME);
  return {
    dir,
    data: path.join(dir, `${environmentId}${DATA_SUFFIX}`),
    meta: path.join(dir, `${environmentId}${META_SUFFIX}`),
  };
});

export const readUsageMirrorMeta = Effect.fn("readUsageMirrorMeta")(function* (metaPath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const raw = yield* fileSystem.readFileString(metaPath).pipe(Effect.option);
  return Option.flatMap(raw, decodeMeta);
});

/** The environments with a copy on disk. */
export const listUsageMirrors = Effect.fn("listUsageMirrors")(function* (stateDir: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = yield* fileSystem
    .readDirectory(path.join(stateDir, USAGE_MIRRORS_DIR_NAME))
    .pipe(Effect.orElseSucceed((): string[] => []));
  return names
    .filter((name) => name.endsWith(META_SUFFIX))
    .map((name) => EnvironmentId.make(name.slice(0, -META_SUFFIX.length)))
    .toSorted();
});

interface MirroredUsageSource {
  readonly provider: UsageSourceFingerprint["provider"];
  /** Unique to this copy: buckets name their source by it. */
  readonly dir: string;
  readonly hostId: string;
  readonly volumeId: string;
  readonly physicalSourceId?: string;
  readonly originPath: string;
  readonly mirror: NonNullable<UsageSource["mirror"]>;
  readonly files: readonly {
    readonly path: string;
    readonly records: readonly UsageRecord[];
    readonly malformedRecords: readonly number[];
  }[];
}

type MirroredFiles = readonly Omit<MirroredUsageSource, "mirror">[];

function mirroredFiles(dataPath: string, exported: UsageExport): MirroredFiles {
  return exported.sources.map(({ fingerprint, files }) => {
    const dir = `${dataPath}#${fingerprint.resolvedHomePath}`;
    return {
      provider: fingerprint.provider,
      dir,
      hostId: fingerprint.hostId,
      volumeId: fingerprint.volumeId,
      ...(fingerprint.physicalSourceId === undefined
        ? {}
        : { physicalSourceId: fingerprint.physicalSourceId }),
      originPath: fingerprint.resolvedHomePath,
      files: files.map((records, index) => ({
        path: `${dir}#${index}`,
        records: records.map((record) => ({ ...record, provider: fingerprint.provider })),
        malformedRecords: [],
      })),
    };
  });
}

/**
 * Reads every copy on disk. An export is megabytes of JSON and changes only when a sync replaces
 * it, so each is decoded once per file version and kept.
 */
export function makeUsageMirrorReader() {
  const decoded = new Map<string, { readonly version: string; readonly files: MirroredFiles }>();

  return Effect.fn("readUsageMirrors")(function* (stateDir: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const sources: MirroredUsageSource[] = [];
    const live = new Set<string>();
    for (const environmentId of yield* listUsageMirrors(stateDir)) {
      const paths = yield* usageMirrorPaths(stateDir, environmentId);
      if (paths === null) continue;
      const meta = yield* readUsageMirrorMeta(paths.meta);
      const info = yield* fileSystem.stat(paths.data).pipe(Effect.option);
      if (Option.isNone(meta) || Option.isNone(info)) continue;
      live.add(paths.data);
      const version = `${info.value.size}:${Option.getOrUndefined(info.value.mtime)?.getTime()}`;
      let entry = decoded.get(paths.data);
      if (entry?.version !== version) {
        const exported = Option.flatMap(
          yield* fileSystem.readFileString(paths.data).pipe(Effect.option),
          decodeUsageExport,
        );
        if (Option.isNone(exported)) continue;
        entry = { version, files: mirroredFiles(paths.data, exported.value) };
        decoded.set(paths.data, entry);
      }
      const mirror = { environmentId, label: meta.value.label, syncedAt: meta.value.syncedAt };
      sources.push(...entry.files.map((source) => ({ ...source, mirror })));
    }
    for (const dataPath of decoded.keys()) {
      if (!live.has(dataPath)) decoded.delete(dataPath);
    }
    return sources;
  });
}

/**
 * A client that does not know mirrored sources cannot tell a copy from the machine's own answer
 * and would count both, so it gets the summary without them.
 */
export function withoutMirroredUsage(summary: UsageSummary): UsageSummary {
  const mirrored = new Set(
    summary.sources.flatMap((source) =>
      source.mirror === undefined
        ? []
        : [`${source.fingerprint.provider}\0${source.fingerprint.resolvedHomePath}`],
    ),
  );
  if (mirrored.size === 0) return summary;
  return {
    ...summary,
    buckets: summary.buckets.filter(
      (bucket) => !mirrored.has(`${bucket.provider}\0${bucket.sourcePath ?? ""}`),
    ),
    sources: summary.sources.filter((source) => source.mirror === undefined),
  };
}
