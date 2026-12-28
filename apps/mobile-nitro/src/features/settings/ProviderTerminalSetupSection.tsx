import type { ProviderTerminalSetup } from "@t3tools/client-runtime/provider-terminal-setup";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { msg } from "gt-i18n";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { copyText, openUrl } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ActionRow, TextBlock } from "./controls.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";

/** The next command that sets a provider up, to run on its environment. */
export function ProviderTerminalSetupSection({
  environment,
  instanceId,
  setup,
}: {
  readonly environment: Pick<SettingsTarget, "environmentId" | "label">;
  readonly instanceId: ProviderInstanceId;
  readonly setup: ProviderTerminalSetup;
}) {
  const m = useMessages();
  const [copied, setCopied] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const check = async () => {
    setChecking(true);
    await runAtomCommand(appAtomRegistry, serverEnvironment.refreshProviders, {
      environmentId: environment.environmentId,
      input: { instanceId },
    });
    setChecking(false);
  };
  return (
    <GroupedSection
      title={setup.title}
      separated
      footer={m(msg`Run it on ${{ environment: environment.label }}.`)}
    >
      <TextBlock key="command" title={setup.command} lines={[setup.description]} />
      <ActionRow
        key="copy"
        icon="doc.on.doc"
        title={copied === setup.command ? m(msg("Copied")) : m(msg("Copy command"))}
        onPress={() => {
          copyText(setup.command);
          setCopied(setup.command);
        }}
      />
      <ActionRow
        key="check"
        icon="arrow.clockwise"
        title={m(msg("Check again"))}
        busyTitle={m(msg("Check again"))}
        busy={checking}
        spinner
        onPress={() => void check()}
      />
      <ActionRow
        key="docs"
        icon="arrow.up.right"
        title={m(msg("Docs"))}
        onPress={() => openUrl(setup.documentationUrl)}
      />
    </GroupedSection>
  );
}
