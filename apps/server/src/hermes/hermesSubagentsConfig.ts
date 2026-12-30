/**
 * Hermes has no per-session or ACP-only way to drop a toolset, so this edits the global
 * `agent.disabled_toolsets`. Our entry carries a comment marker (Hermes's ruamel saves keep
 * comments), so turning the setting off never removes a `delegation` entry the user wrote.
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { isMap, isScalar, isSeq, parseDocument, type Document } from "yaml";

import {
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts/providerInstance";
import {
  HermesSettings,
  resolveProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { canonicalHermesHome, HERMES_HOME_KEY_PREFIX } from "./hermesCronState.ts";
import {
  hasUnresolvedHermesHome,
  hermesInstanceEnvironment,
  resolveHermesLaunch,
} from "./hermesLaunch.ts";

const PATH = ["agent", "disabled_toolsets"] as const;
const TOOLSET = "delegation";
const decodeHermesSettings = Schema.decodeUnknownOption(HermesSettings);
const encodeUnknownJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const HOME_VARIABLES = new Set(["HERMES_HOME", "HOME", "USERPROFILE", "LOCALAPPDATA"]);
const MARKER = " managed by T3 Code (Use T3 Code subagents only)";

type HermesSubagentsConfigOutcome =
  | { readonly _tag: "written" }
  | { readonly _tag: "unchanged" }
  | { readonly _tag: "readFailed"; readonly detail: string }
  | { readonly _tag: "parseFailed"; readonly detail: string }
  /** The file, `agent` or `disabled_toolsets` has another shape, left as the user wrote it. */
  | { readonly _tag: "unsupported" }
  | { readonly _tag: "writeFailed"; readonly detail: string };

function pruneEmpty(document: Document) {
  const list = document.getIn(PATH, true);
  if (isSeq(list) && list.items.length === 0) document.deleteIn(PATH);
  const agent = document.getIn(["agent"], true);
  // T3 Code adds `agent` in block style, so a `{}` here is one the user wrote. Only a file that is
  // itself one `{ ... }` keeps a harmless `agent: {}` T3 Code added.
  if (isMap(agent) && agent.items.length === 0 && !agent.flow) document.deleteIn(["agent"]);
}

export const writeHermesT3SubagentsOnly = Effect.fn(
  "hermesSubagentsConfig.writeHermesT3SubagentsOnly",
)(function* (input: {
  readonly configFile: string;
  readonly enabled: boolean;
}): Effect.fn.Return<HermesSubagentsConfigOutcome, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const read = yield* fs.readFileString(input.configFile).pipe(Effect.result);
  if (Result.isFailure(read) && read.failure.reason._tag !== "NotFound") {
    return { _tag: "readFailed", detail: read.failure.reason._tag } as const;
  }
  const existing = Result.isSuccess(read) ? read.success : null;
  if (existing === null && !input.enabled) return { _tag: "unchanged" } as const;

  const document = parseDocument(existing ?? "");
  if (document.errors.length > 0) {
    return {
      _tag: "parseFailed",
      detail: document.errors[0]?.message ?? "unknown YAML parse error",
    } as const;
  }

  const { contents } = document;
  const agent = document.getIn(["agent"], true);
  // A bare `agent:` is left alone too: filling and later pruning it loses the user's key and the
  // comments around it.
  if ((contents !== null && !isMap(contents)) || (agent !== undefined && !isMap(agent))) {
    return { _tag: input.enabled ? "unsupported" : "unchanged" } as const;
  }

  const list = document.getIn(PATH, true);
  if (list !== undefined && list !== null && !isSeq(list)) return { _tag: "unsupported" } as const;
  const items = isSeq(list) ? list.items : [];
  const isDelegation = (item: unknown) => isScalar(item) && item.value === TOOLSET;
  const ours = items.findIndex(
    (item) => isScalar(item) && item.value === TOOLSET && item.comment?.trim() === MARKER.trim(),
  );

  if (input.enabled) {
    if (items.some(isDelegation)) return { _tag: "unchanged" } as const;
    const entry = document.createNode(TOOLSET);
    entry.comment = MARKER;
    if (isSeq(list)) list.items.push(entry);
    else document.setIn(PATH, document.createNode([entry]));
  } else {
    if (ours === -1) return { _tag: "unchanged" } as const;
    document.deleteIn([...PATH, ours]);
    pruneEmpty(document);
  }

  const written = yield* writeFileStringAtomically({
    filePath: input.configFile,
    contents: document.toString(),
  }).pipe(Effect.result);
  if (Result.isFailure(written)) {
    return { _tag: "writeFailed", detail: written.failure._tag } as const;
  }
  return { _tag: "written" } as const;
});

/** A home the registry resolved, and the settings entry it resolved it from. */
interface RunningHermesHome {
  readonly home: string;
  readonly createdFrom: ProviderInstanceConfig;
}

/**
 * Whether delegation should be off in each Hermes `config.yaml`. Instances can share that file, so
 * an idle one does not undo it for one that runs. `secretHomes` keeps the last home read for each
 * instance that has it in a secret, for as long as its settings name the same secret.
 */
const wantedByConfigFile = Effect.fn("hermesSubagentsConfig.wantedByConfigFile")(function* (
  settings: ServerSettings,
  runningHome: (instanceId: ProviderInstanceId) => Effect.Effect<RunningHermesHome | undefined>,
  secretHomes: Map<string, { readonly source: string; readonly home: string }>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const hostEnvironment = yield* HostProcess.Environment;
  const windows = (yield* HostProcess.Platform) === "win32";
  const homeSource = (instance: ProviderInstanceConfig) =>
    encodeUnknownJson(
      hermesInstanceEnvironment(instance, homeDirectory)
        .map(({ name, value }) => [windows ? name.toUpperCase() : name, value] as const)
        .filter(([name]) => HOME_VARIABLES.has(name)),
    );
  const instances = deriveProviderInstanceConfigMap(settings);
  for (const instanceId of secretHomes.keys()) {
    if (!Object.hasOwn(instances, instanceId)) secretHomes.delete(instanceId);
  }
  const wanted = new Map<string, boolean>();
  for (const [instanceId, instance] of Object.entries(instances)) {
    if (instance.driver !== "hermes") continue;
    const config = decodeHermesSettings(instance.config ?? {});
    if (Option.isNone(config)) continue;
    const enabled = resolveProviderInstanceEnabled(instance);
    const { environment } = resolveHermesLaunch(config.value, instance.environment, homeDirectory);
    let hermesHome: string | undefined;
    if (!hasUnresolvedHermesHome(environment, hostEnvironment, homeDirectory, windows)) {
      secretHomes.delete(instanceId);
      hermesHome = yield* canonicalHermesHome(
        yield* mergeProviderInstanceEnvironment(environment, hostEnvironment),
      );
    } else if (enabled) {
      const source = homeSource(instance);
      // Settings are saved before the registry rebuilds, so it can still run the previous entry.
      const running = yield* runningHome(ProviderInstanceId.make(instanceId));
      if (running !== undefined && homeSource(running.createdFrom) === source) {
        secretHomes.set(instanceId, { source, home: running.home });
      }
      const known = secretHomes.get(instanceId);
      if (known !== undefined && known.source === source) hermesHome = known.home;
    }
    if (hermesHome === undefined) continue;
    const homeFile = path.join(hermesHome, "config.yaml");
    const configFile = yield* fs.realPath(homeFile).pipe(Effect.orElseSucceed(() => homeFile));
    const wants = enabled && config.value.t3SubagentsOnly;
    wanted.set(configFile, wanted.get(configFile) === true || wants);
  }
  return wanted;
});

/** Brings every `config.yaml` in line with the settings, and restores one no instance uses now. */
export const makeHermesT3SubagentsSync = (
  runningHome: (instanceId: ProviderInstanceId) => Effect.Effect<RunningHermesHome | undefined>,
) => {
  const applied = new Map<string, boolean>();
  const secretHomes = new Map<string, { readonly source: string; readonly home: string }>();
  return Effect.fn("hermesSubagentsConfig.sync")(function* (settings: ServerSettings) {
    const wanted = yield* wantedByConfigFile(settings, runningHome, secretHomes);
    for (const configFile of applied.keys()) {
      if (!wanted.has(configFile)) wanted.set(configFile, false);
    }
    for (const [configFile, enabled] of wanted) {
      if (applied.get(configFile) === enabled) continue;
      const outcome = yield* writeHermesT3SubagentsOnly({ configFile, enabled });
      if (outcome._tag === "written" || outcome._tag === "unchanged") {
        applied.set(configFile, enabled);
        continue;
      }
      yield* Effect.logWarning("Could not update Hermes's subagent setting in config.yaml.", {
        outcome: outcome._tag,
        ...("detail" in outcome ? { detail: outcome.detail } : {}),
        configFile,
      });
    }
  });
};

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const settings = yield* ServerSettingsService.ServerSettingsService;
    const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    // An instance that is off is built without its secrets, so its key names the wrong home.
    const sync = makeHermesT3SubagentsSync((instanceId) =>
      registry.getInstance(instanceId).pipe(
        Effect.map((instance) => {
          const key = instance?.continuationIdentity.continuationKey;
          return instance?.enabled &&
            instance.createdFrom !== undefined &&
            key?.startsWith(HERMES_HOME_KEY_PREFIX)
            ? {
                home: key.slice(HERMES_HOME_KEY_PREFIX.length),
                createdFrom: instance.createdFrom,
              }
            : undefined;
        }),
      ),
    );
    const changes = yield* settings.subscribeChanges;
    // A secret read again changes a home without a settings change.
    const rebuilds = yield* registry.subscribeChanges;
    yield* Stream.make(undefined).pipe(
      Stream.concat(Stream.merge(changes, Stream.fromSubscription(rebuilds))),
      Stream.runForEach(() =>
        settings.getSettings.pipe(
          Effect.flatMap(sync),
          Effect.catch((error) =>
            Effect.logWarning("Could not read settings for Hermes's subagent setting.", {
              errorTag: error._tag,
            }),
          ),
        ),
      ),
      Effect.forkScoped,
    );
  }),
);
