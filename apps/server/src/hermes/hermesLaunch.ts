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
    // Path.home() reads USERPROFILE on Windows, and Hermes's default home is in LOCALAPPDATA.
    return [userProfile, match("LOCALAPPDATA")].some(
      (variable) => variable !== undefined && typeof variable.value !== "string",
    );
  }
  if (homeValue !== undefined ? homeValue.trim() !== "" : Boolean(readHost("HOME"))) {
    return false;
  }
  return userProfile !== undefined && typeof userProfile.value !== "string";
}
