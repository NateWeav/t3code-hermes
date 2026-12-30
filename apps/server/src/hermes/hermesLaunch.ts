// oxlint-disable effecttsgo/node-builtin-import -- Settings readers resolve an instance without an Effect context.
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type {
  ProviderInstanceConfig,
  ProviderInstanceEnvironment,
} from "@t3tools/contracts/providerInstance";
import { HermesSettings } from "@t3tools/contracts/settings";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const decodeHermesSettings = Schema.decodeUnknownOption(HermesSettings);

/**
 * What an instance's Hermes processes and file readers run with. Its config folder becomes
 * `HERMES_HOME` and wins over a `HERMES_HOME` variable, as Claude's and Codex's do over theirs.
 */
export function resolveHermesLaunch<Variable extends ProviderInstanceEnvironment[number]>(
  config: HermesSettings,
  environment: ReadonlyArray<Variable> = [],
  homedir: string = NodeOS.homedir(),
) {
  return {
    config: { ...config, binaryPath: expandHomePath(config.binaryPath, homedir) },
    // The last entry for a name wins.
    environment:
      config.homePath === ""
        ? environment
        : [
            ...environment,
            {
              name: "HERMES_HOME",
              value: NodePath.resolve(expandHomePath(config.homePath, homedir)),
              sensitive: false,
            },
          ],
  };
}

/** The variables of an instance as the settings store it, its config folder included. */
export function hermesInstanceEnvironment(
  instance: Pick<ProviderInstanceConfig, "config" | "environment">,
  homedir: string,
): ProviderInstanceEnvironment {
  const config = decodeHermesSettings(instance.config ?? {});
  return Option.isSome(config)
    ? resolveHermesLaunch(config.value, instance.environment, homedir).environment
    : (instance.environment ?? []);
}

/** Whether a variable that decides the instance's home is a secret nobody has resolved yet. */
export function hasUnresolvedHermesHome(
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
  const unresolved = (name: string) => {
    const variable = match(name);
    return variable !== undefined && typeof variable.value !== "string";
  };
  // An instance's own value wins over an inherited one, also when it is empty.
  const read = (name: string) => {
    const value = match(name)?.value ?? readHost(name) ?? "";
    return typeof value === "string" ? value.trim() : "";
  };

  if (unresolved("HERMES_HOME")) return true;
  // mergeProviderInstanceEnvironment expands a leading `~` against HostProcess.HomeDirectory.
  const configured =
    match("HERMES_HOME") === undefined
      ? read("HERMES_HOME")
      : expandHomePath(read("HERMES_HOME"), homeDirectory);
  if (configured !== "" && !isTilde(configured)) return false;
  if (windows) {
    // Hermes's default home is in LOCALAPPDATA. Python ignores HOME and expands `~` to USERPROFILE.
    if (configured === "") {
      if (unresolved("LOCALAPPDATA")) return true;
      if (read("LOCALAPPDATA") !== "") return false;
    }
    return unresolved("USERPROFILE");
  }
  if (unresolved("HOME")) return true;
  return read("HOME") === "" && unresolved("USERPROFILE");
}
