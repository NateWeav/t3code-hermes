import {
  describeHermesPatchAdvisory,
  describeHermesPatchDismissal,
  describeHermesPatchFailure,
  describeHermesRestoreFollowUp,
  hermesPatchAdvisoryKey,
} from "@t3tools/client-runtime/state/hermes-patches";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderPatchAdvisory } from "@t3tools/contracts/server";
import { useAtomValue } from "@effect/atom-react";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Alert, ScrollView, useWindowDimensions, View } from "react-native";
import { useKeyboardState } from "react-native-keyboard-controller";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { environmentConnectedAtom } from "../../state/use-remote-environment-registry";

/** Notices with nothing to press, hidden until the app restarts or what is missing changes. */
const hiddenKeys = new Set<string>();

/** Says a Hermes lacks its T3 Code patches, with the one button that fixes it. */
export function HermesPatchNotice(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly advisory: ServerProviderPatchAdvisory;
}) {
  const { environmentId, instanceId } = props;
  const gt = useGT();
  const m = useMessages();
  const { title, message, action, failureTitle } = describeHermesPatchAdvisory(props.advisory, m);
  const canChange = useAtomValue(
    serverEnvironment.hermesPatchRestore.permissionAtom(environmentId),
  );
  const restore = useAtomCommand(serverEnvironment.hermesPatchRestore, { reportFailure: false });
  const dismiss = useAtomCommand(serverEnvironment.hermesPatchDismiss, { reportFailure: false });
  const connected = useAtomValue(environmentConnectedAtom(environmentId));
  const [busy, setBusy] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const key = `${environmentId}\u0000${hermesPatchAdvisoryKey(instanceId, props.advisory)}`;
  const [hiddenKey, setHiddenKey] = useState(() => (hiddenKeys.has(key) ? key : null));
  // At the accessibility text sizes the notice and the keyboard leave no room for the chat.
  const { fontScale } = useWindowDimensions();
  const keyboardOpen = useKeyboardState((keyboard) => keyboard.isVisible);
  if (hiddenKey === key || hiddenKeys.has(key) || (keyboardOpen && fontScale > 1.5)) return null;
  const fixable = action !== null && canChange;

  const fix = async () => {
    setBusy(true);
    const result = await restore({ environmentId, input: { instanceId } });
    setBusy(false);
    if (result._tag === "Success") {
      const followUp = describeHermesRestoreFollowUp(result.value);
      if (followUp !== null) Alert.alert(gt`Restart the Hermes gateway`, followUp);
    } else if (!isAtomCommandInterrupted(result)) {
      Alert.alert(
        failureTitle,
        describeHermesPatchFailure(
          squashAtomCommandFailure(result),
          gt`The Hermes checkout could not be changed.`,
        ),
      );
    }
  };
  const hide = async () => {
    if (fixable) {
      setDismissing(true);
      const result = await dismiss({ environmentId, input: { instanceId } });
      setDismissing(false);
      if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
        Alert.alert(
          gt`Don't show again`,
          describeHermesPatchFailure(
            squashAtomCommandFailure(result),
            gt`The Hermes checkout could not be changed.`,
          ),
        );
      }
      return;
    }
    hiddenKeys.add(key);
    setHiddenKey(key);
  };

  return (
    <View className="mb-2 gap-1 rounded-[20px] border-continuous border border-border bg-card p-3">
      <Text className="text-sm font-t3-semibold text-foreground">{title}</Text>
      {/* Bounded so that large text leaves the title, the buttons and the chat in view. */}
      <ScrollView
        className="max-h-32 grow-0"
        contentContainerClassName="gap-1"
        nestedScrollEnabled
        alwaysBounceVertical={false}
      >
        <Text className="text-xs text-foreground-muted">{message}</Text>
        {fixable ? (
          <Text className="text-xs text-foreground-muted">{describeHermesPatchDismissal(m)}</Text>
        ) : null}
      </ScrollView>
      <View className="flex-row flex-wrap items-center gap-2 pt-1">
        {fixable ? (
          <Button
            size="compact"
            tone="primary"
            label={busy ? gt`Applying…` : action}
            loading={busy}
            disabled={dismissing || !connected}
            onPress={() => void fix()}
          />
        ) : null}
        <Button
          size="compact"
          tone="text"
          loading={dismissing}
          label={dismissing ? gt`Saving…` : fixable ? gt`Don't show again` : gt`Hide for now`}
          disabled={busy || (fixable && !connected)}
          onPress={() => void hide()}
        />
      </View>
    </View>
  );
}
