import type { ProviderTerminalSetup } from "@t3tools/client-runtime/provider-terminal-setup";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import type { SettingsTarget } from "./settings-environment-filter";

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
  const gt = useGT();
  const refreshProviders = useAtomCommand(
    serverEnvironment.refreshProviders,
    "refresh provider status",
  );
  const [copied, setCopied] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const check = async () => {
    setChecking(true);
    await refreshProviders({
      environmentId: environment.environmentId,
      input: { instanceId },
    });
    setChecking(false);
  };
  return (
    <SettingsSection
      title={setup.title}
      separated
      footer={gt`Run it on ${{ environment: environment.label }}.`}
    >
      <View className="gap-2 px-4 py-3">
        <Text className="text-sm text-foreground-muted">{setup.description}</Text>
        <Text selectable className="font-mono text-sm text-foreground">
          {setup.command}
        </Text>
      </View>
      <ListActionRow
        icon="doc.on.doc"
        label={copied === setup.command ? gt`Copied` : gt`Copy command`}
        onPress={() => {
          void tryCopyTextWithHaptic(setup.command, { target: "setup command" }).then((done) => {
            if (done) setCopied(setup.command);
          });
        }}
      />
      <ListActionRow
        icon="arrow.clockwise"
        label={gt`Check again`}
        loading={checking}
        onPress={() => void check()}
      />
      <ListActionRow
        icon="arrow.up.right"
        label={gt`Docs`}
        onPress={() => void tryOpenExternalUrl(setup.documentationUrl)}
      />
    </SettingsSection>
  );
}
