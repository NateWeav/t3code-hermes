import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { useGT } from "gt-react-native";
import { Pressable } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { pushSettingsPage } from "../settings/settings-navigation";

/** Opens Hermes's own provider page, where it is turned on and set up. */
export function HermesSettingsButton({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const navigation = useNavigation();
  const gt = useGT();
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() =>
        pushSettingsPage(navigation, "SettingsProvider", {
          environmentId,
          instanceId: ProviderInstanceId.make("hermes"),
        })
      }
      className="min-h-11 flex-row items-center justify-center self-center rounded-full bg-subtle px-4"
    >
      <Text className="text-sm font-t3-semibold text-foreground">{gt`Open Hermes settings`}</Text>
    </Pressable>
  );
}
