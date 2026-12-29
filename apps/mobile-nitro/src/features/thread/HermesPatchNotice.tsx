import { useAtomValue } from "@effect/atom-react";
import {
  describeHermesPatchAdvisory,
  describeHermesPatchFailure,
  describeHermesRestoreFollowUp,
  hermesPatchAdvisoryKey,
} from "@t3tools/client-runtime/state/hermes-patches";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderPatchAdvisory } from "@t3tools/contracts/server";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { showAlert } from "../../ui/uikit.ts";

/** Notices with nothing to press, hidden until the app restarts or what is missing changes. */
const hiddenKeys = new Set<string>();

/** Says a Hermes lacks its T3 Code patches, with the one button that fixes it. */
export function HermesPatchNotice(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly advisory: ServerProviderPatchAdvisory;
}) {
  const { environmentId, instanceId } = props;
  const m = useMessages();
  const theme = useTheme();
  const { title, message, action, failureTitle } = describeHermesPatchAdvisory(props.advisory, m);
  const canChange = useAtomValue(
    serverEnvironment.hermesPatchRestore.permissionAtom(environmentId),
  );
  const connected =
    useAtomValue(environmentPresentations.connectionPhaseAtom(environmentId)) === "connected";
  const [busy, setBusy] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const key = `${environmentId}\u0000${hermesPatchAdvisoryKey(instanceId, props.advisory)}`;
  const [hiddenKey, setHiddenKey] = useState(() => (hiddenKeys.has(key) ? key : null));
  if (hiddenKey === key || hiddenKeys.has(key)) return null;
  const fixable = action !== null && canChange;
  const fixDisabled = busy || dismissing || !connected;
  const hideDisabled = busy || dismissing || (fixable && !connected);

  const fix = async () => {
    setBusy(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.hermesPatchRestore,
      { environmentId, input: { instanceId } },
      { reportFailure: false },
    );
    setBusy(false);
    if (result._tag === "Success") {
      const followUp = describeHermesRestoreFollowUp(result.value);
      if (followUp !== null) void showAlert(m(msg("Restart the Hermes gateway")), followUp);
    } else if (!isAtomCommandInterrupted(result)) {
      void showAlert(
        failureTitle,
        describeHermesPatchFailure(
          squashAtomCommandFailure(result),
          m(msg("The Hermes checkout could not be changed.")),
        ),
      );
    }
  };
  const hide = async () => {
    if (fixable) {
      setDismissing(true);
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.hermesPatchDismiss,
        { environmentId, input: { instanceId } },
        { reportFailure: false },
      );
      setDismissing(false);
      if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
        void showAlert(
          m(msg("Don't show again")),
          describeHermesPatchFailure(
            squashAtomCommandFailure(result),
            m(msg("The Hermes checkout could not be changed.")),
          ),
        );
      }
      return;
    }
    hiddenKeys.add(key);
    setHiddenKey(key);
  };

  return (
    <View
      layout={{ gap: 2, paddingLeft: 16, paddingRight: 16, paddingTop: 12, borderWidth: 1 }}
      style={{
        background: theme.card,
        borderColor: theme.border,
        cornerRadius: 20,
        cornerCurve: "continuous",
      }}
    >
      <Text fontSize={13} fontWeight="semibold" color={theme.foreground}>
        {title}
      </Text>
      <Text fontSize={12} color={theme.muted}>
        {message}
      </Text>
      {fixable ? (
        <Text fontSize={12} color={theme.muted}>
          {m(
            // This app has no Patches page yet.
            msg(
              "“Don't show again” leaves these patches off. You can still apply them in Settings → Hermes on web or desktop.",
            ),
          )}
        </Text>
      ) : null}
      <View layout={{ flexDirection: "row", gap: 20 }}>
        {fixable ? (
          <Pressable
            disabled={fixDisabled}
            onPress={() => void fix()}
            layout={{ minHeight: 44, justifyContent: "center" }}
          >
            <Text
              fontSize={15}
              fontWeight="semibold"
              color={fixDisabled ? theme.muted : theme.primaryText}
            >
              {busy ? m(msg("Applying…")) : action}
            </Text>
          </Pressable>
        ) : null}
        <Pressable
          disabled={hideDisabled}
          onPress={() => void hide()}
          layout={{ minHeight: 44, justifyContent: "center" }}
        >
          <Text fontSize={15} color={hideDisabled ? theme.muted : theme.primaryText}>
            {fixable ? m(msg("Don't show again")) : m(msg("Hide for now"))}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
