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
