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
  HermesSettings,
  resolveProviderInstanceEnabled,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { canonicalHermesHome } from "./hermesCronState.ts";
import { resolveHermesLaunch } from "./hermesLaunch.ts";

const PATH = ["agent", "disabled_toolsets"] as const;
const TOOLSET = "delegation";
const decodeHermesSettings = Schema.decodeUnknownOption(HermesSettings);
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

/**
 * Whether delegation should be off in each Hermes instance's `config.yaml`. Instances can share
 * that file, so one that is off or has the setting off does not undo it for another that runs.
 * `incomplete` when an instance that is on has a home in a secret that cannot be read right now.
 */
const wantedByConfigFile = Effect.fn("hermesSubagentsConfig.wantedByConfigFile")(function* (
  settings: ServerSettings,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const secrets = yield* SecretResolver.SecretResolver;
  const wanted = new Map<string, boolean>();
  let incomplete = false;
  for (const instance of Object.values(deriveProviderInstanceConfigMap(settings))) {
    if (instance.driver !== "hermes") continue;
    const config = decodeHermesSettings(instance.config ?? {});
    if (Option.isNone(config)) continue;
    const enabled = resolveProviderInstanceEnabled(instance);
    let { environment } = resolveHermesLaunch(config.value, instance.environment, homeDirectory);
    const home = environment.findLast(({ name }) => name === "HERMES_HOME");
    if (home !== undefined && typeof home.value !== "string") {
      // Like the registry, never unlocks a vault for an instance that is off.
      const [value = ""] = enabled ? yield* secrets.read([home.value]) : [];
      if (value.trim() === "") {
        incomplete ||= enabled;
        continue;
      }
      environment = [...environment, { ...home, value }];
    }
    const hermesHome = yield* canonicalHermesHome(
      yield* mergeProviderInstanceEnvironment(environment, yield* HostProcess.Environment),
    );
    const homeFile = path.join(hermesHome, "config.yaml");
    const configFile = yield* fs.realPath(homeFile).pipe(Effect.orElseSucceed(() => homeFile));
    const wants = enabled && config.value.t3SubagentsOnly;
    wanted.set(configFile, wanted.get(configFile) === true || wants);
  }
  return { wanted, incomplete };
});

/** Brings every `config.yaml` in line with the settings, and restores one no instance uses now. */
export const makeHermesT3SubagentsSync = () => {
  const applied = new Map<string, boolean>();
  return Effect.fn("hermesSubagentsConfig.sync")(function* (settings: ServerSettings) {
    const { wanted, incomplete } = yield* wantedByConfigFile(settings);
    for (const configFile of applied.keys()) {
      if (!incomplete && !wanted.has(configFile)) wanted.set(configFile, false);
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
    const sync = makeHermesT3SubagentsSync();
    const changes = yield* settings.subscribeChanges;
    // A secret read again changes a home without a settings change.
    const rebuilds = yield* (yield* ProviderInstanceRegistry.ProviderInstanceRegistry)
      .subscribeChanges;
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
