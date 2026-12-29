import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { planHindsightKey } from "@t3tools/client-runtime/state/hindsight";
import {
  createHindsightMachinesStore,
  describeHindsightMachine,
  hindsightServerUnsaved,
} from "@t3tools/client-runtime/state/hindsight-stores";
import { useContext, useState } from "react";
import { Alert, Pressable, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsActionRow } from "./components/SettingsActionRow";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

const INPUT_CLASS = "min-h-11 rounded-xl bg-subtle px-3 py-2 text-base";

/**
 * Hindsight for every agent, mirroring the web Providers settings: one switch
 * over every connected environment. Each one wires its own agents; one that
 * has no Hindsight server yet is handed the shared one on the way.
 */
export function EnvironmentAgentMemorySettings() {
  const registry = useContext(RegistryContext);
  const [store] = useState(() =>
    createHindsightMachinesStore(
      registry,
      serverEnvironment,
      environmentSession.sessionStateAtom,
      environmentPresentations.presentationsAtom,
    ),
  );
  const page = useAtomValue(store.pageAtom);
  const { machines, shared, editable, statusLabel } = page;
  const savedUrl = shared.url;
  const hasSavedKey = shared.hasKey;
  const apply = useAtomCommand(serverEnvironment.applyHindsightAgentMemory, {
    label: "apply Hindsight agent memory",
  });
  const [urlDraft, setUrlDraft] = useState<string | null>(null);
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const urlUnsaved = hindsightServerUnsaved(page, urlDraft);
  const key = planHindsightKey(page.writable, machines, urlDraft);

  const write = async (change: Parameters<typeof store.write>[0]) => {
    const failure = await store.write(change);
    if (failure !== null) {
      Alert.alert("Memory settings not saved", failure);
      return;
    }
    setUrlDraft(null);
    setApiKeyDraft("");
  };
  const saveServer = (url: string) => {
    // A key typed for a server that is being reset must not outlive it, even on a partial reset.
    if (url === "") setApiKeyDraft("");
    return write({ kind: "server", url });
  };

  return (
    <SettingsSection title="Memory">
      <SettingsSwitchRow
        icon="brain"
        label="Hindsight for every agent"
        {...(statusLabel === null ? {} : { subtitle: statusLabel })}
        disabled={!page.canSwitch}
        value={page.checked}
        onValueChange={(next) => void write({ kind: "switch", agentMemory: next || page.mixed })}
      />
      <View className="gap-3 px-4 pb-4">
        <Text className="text-sm text-foreground-muted">
          Gives Claude Code, Codex, and Hermes on every connected environment long-term memory in
          one Hindsight server. Turning it off removes only what T3 Code added.
        </Text>
        {machines.map((machine) => (
          <Text
            key={machine.environmentId}
            selectable
            className={
              machine.summary.tone === "attention" && machine.writable
                ? "text-sm text-danger-foreground"
                : "text-sm text-foreground-muted"
            }
          >
            <Text className="text-sm font-t3-medium text-foreground">{machine.label}</Text>
            {` · ${describeHindsightMachine(machine)}`}
          </Text>
        ))}
        <TextInput
          accessibilityLabel="Hindsight server URL"
          placeholder={page.urlPlaceholder}
          value={urlDraft ?? savedUrl}
          onChangeText={setUrlDraft}
          onEndEditing={() => {
            if (urlDraft !== null && urlUnsaved) {
              void saveServer(urlDraft.trim());
            }
          }}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          editable={editable}
          className={INPUT_CLASS}
        />
        {shared.hasOverride ? (
          <MemoryButton
            label="Use each machine's own server"
            disabled={!editable}
            onPress={() => void saveServer("")}
          />
        ) : null}
        <View className="flex-row items-center gap-3">
          <TextInput
            accessibilityLabel="Hindsight API key"
            placeholder={page.keyPlaceholder}
            value={apiKeyDraft}
            onChangeText={setApiKeyDraft}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            editable={editable}
            className={`${INPUT_CLASS} flex-1`}
          />
          {apiKeyDraft.trim().length > 0 ? (
            <MemoryButton
              label="Save"
              disabled={!editable || key.server === null}
              onPress={() => {
                if (key.server === null) return;
                void write({ kind: "apiKey", apiKey: apiKeyDraft.trim(), url: key.server });
              }}
            />
          ) : hasSavedKey || shared.keysElsewhere ? (
            <MemoryButton
              label={shared.keysElsewhere ? "Remove everywhere" : "Remove"}
              disabled={!editable}
              onPress={() => void write({ kind: "clearKeys" })}
            />
          ) : null}
        </View>
        {apiKeyDraft.trim().length > 0 ? (
          <Text className="text-sm text-foreground-muted">{key.note}</Text>
        ) : null}
      </View>
      {page.retryable.map((machine) => (
        <SettingsActionRow
          key={machine.environmentId}
          icon="arrow.clockwise"
          label={`Retry on ${machine.label}`}
          disabled={page.busy || !machine.canApply}
          loading={machine.state?.applying === true}
          onPress={() => void apply({ environmentId: machine.environmentId, input: {} })}
        />
      ))}
    </SettingsSection>
  );
}

function MemoryButton(props: {
  readonly label: string;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={props.disabled}
      onPress={props.onPress}
      className={`min-h-11 items-center justify-center rounded-full bg-subtle px-4 ${props.disabled ? "opacity-50" : ""}`}
    >
      <Text className="text-sm font-t3-semibold text-foreground">{props.label}</Text>
    </Pressable>
  );
}
