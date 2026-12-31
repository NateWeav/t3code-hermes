import type { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts/environment";
import { isProviderAvailable, type ServerProvider } from "@t3tools/contracts/server";
import { type M, mSource, msg } from "gt-i18n";

import { getProviderClient } from "./providerClients.ts";
import { readProviderConfigText } from "./providerInstanceSettings.ts";
import { isProviderCheckPending } from "./state/providerInstanceDisplay.ts";

const SAFE_SHELL_BINARY_PATTERN = /^[A-Za-z0-9_./:\\-]+$/;

/** A configured binary as a shell on `platform` runs it, or `fallback` where quoting is unknown. */
export function quoteProviderBinary(
  binaryPath: string,
  fallback: string,
  platform: ExecutionEnvironmentPlatformOs,
): string {
  if (
    SAFE_SHELL_BINARY_PATTERN.test(binaryPath) &&
    (platform === "windows" || !binaryPath.includes("\\"))
  ) {
    return binaryPath;
  }
  if (platform === "windows") return `& '${binaryPath.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
  if (platform === "darwin" || platform === "linux") {
    if (binaryPath.startsWith("~/") || binaryPath.startsWith("~\\")) {
      return `~/'${binaryPath.slice(2).replaceAll("'", `'"'"'`)}'`;
    }
    return `'${binaryPath.replaceAll("'", `'"'"'`)}'`;
  }
  return fallback;
}

/** Whether the provider's own commands, run in a terminal, install it and sign it in. */
export const setsUpInTerminal = (provider: Pick<ServerProvider, "driver">): boolean =>
  getProviderClient(provider.driver)?.terminalSetup !== undefined;

export interface ProviderTerminalSetup {
  readonly kind: "install" | "signIn";
  readonly title: string;
  readonly description: string;
  readonly command: string;
  readonly documentationUrl: string;
}

/**
 * What to run next to set such a provider up, or null when nothing is left to do. A custom command
 * that is missing gets none: the installer would not put a program there.
 */
export function providerTerminalSetup(
  provider: ServerProvider | undefined,
  config: unknown,
  platform: ExecutionEnvironmentPlatformOs,
  resolve: M = mSource,
): ProviderTerminalSetup | null {
  const client = provider && getProviderClient(provider.driver);
  const setup = client?.terminalSetup;
  if (
    provider === undefined ||
    setup === undefined ||
    !provider.enabled ||
    !isProviderAvailable(provider) ||
    isProviderCheckPending(provider)
  ) {
    return null;
  }
  const binary = readProviderConfigText(config, "binaryPath") ?? setup.binary;
  const { documentationUrl } = setup;
  const name = client!.label;
  if (!provider.installed) {
    if (binary !== setup.binary) return null;
    return {
      kind: "install",
      title: resolve(msg`Install ${{ provider: name }}`),
      description: resolve(
        msg`Run ${{ provider: name }}'s installer in a terminal. It takes a few minutes and ends by asking you to choose a model provider and sign in. On Linux it may ask for your sudo password to add a missing system library.`,
      ),
      command: platform === "windows" ? setup.install.windows : setup.install.posix,
      documentationUrl,
    };
  }
  const command = `${quoteProviderBinary(binary, setup.binary, platform)} ${setup.signInArgs}`;
  if (provider.auth.status === "unauthenticated") {
    return {
      kind: "signIn",
      title: resolve(msg`Sign in to ${{ provider: name }}`),
      description: resolve(
        msg`${{ provider: name }} has no model provider yet. Run this in a terminal to choose one and sign in.`,
      ),
      command,
      documentationUrl,
    };
  }
  if (
    provider.auth.status !== "authenticated" ||
    provider.status !== "warning" ||
    provider.models.some((model) => !model.isCustom)
  ) {
    return null;
  }
  return {
    kind: "signIn",
    title: resolve(msg`Choose a ${{ provider: name }} model`),
    description: resolve(
      msg`${{ provider: name }} is signed in but lists no models. Run this in a terminal to choose one.`,
    ),
    command,
    documentationUrl,
  };
}
