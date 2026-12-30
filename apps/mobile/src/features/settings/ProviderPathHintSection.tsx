import { programPathHint } from "@t3tools/client-runtime/provider-install";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { SettingsSection } from "./components/SettingsSection";

/** After T3 Code installed a program: the line that makes it run in the user's own terminal too. */
export function ProviderPathHintSection({
  environmentId,
  provider,
}: {
  readonly environmentId: EnvironmentId;
  readonly provider: ServerProvider;
}) {
  const gt = useGT();
  const m = useMessages();
  const [copied, setCopied] = useState(false);
  const installation = useEnvironmentQuery(
    serverEnvironment.providerInstallState({
      environmentId,
      input: { instanceId: provider.instanceId },
    }),
  );
  const hint = programPathHint(provider, installation.data);
  if (hint === null) return null;
  return (
    <SettingsSection title={m(hint.title)} separated>
      <View className="gap-2 px-4 py-3">
        <Text className="text-sm text-foreground-muted">{m(hint.note)}</Text>
        <Text selectable className="font-mono text-sm text-foreground">
          {hint.command}
        </Text>
      </View>
      <ListActionRow
        icon="doc.on.doc"
        label={copied ? gt`Copied` : gt`Copy command`}
        onPress={() => {
          void tryCopyTextWithHaptic(hint.command, { target: "setup command" }).then(setCopied);
        }}
      />
    </SettingsSection>
  );
}
