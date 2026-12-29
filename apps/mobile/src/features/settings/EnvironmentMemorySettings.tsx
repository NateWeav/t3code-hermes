import { useAtomValue } from "@effect/atom-react";
import {
  HINDSIGHT_KEY_NEEDS_SERVER,
  HINDSIGHT_KEY_REMOVED,
  hindsightKeyPatch,
  hindsightKeyRemoved,
} from "@t3tools/client-runtime/state/hindsight";
import {
  describeHindsightSettings,
  type HindsightSettingsPatch,
} from "@t3tools/client-runtime/state/hindsight-stores";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

const INPUT_CLASS = "min-h-11 rounded-xl bg-subtle px-3 py-2 text-base";

/**
 * The environment's Hindsight connection, mirroring the web Memory settings:
 * every field overrides Hermes' own Hindsight config, and an empty field
 * hands that field back to Hermes.
 */
export function EnvironmentMemorySettings({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const m = useMessages();
  const saved = useAtomValue(serverEnvironment.settingsValueAtom(environmentId))?.integrations
    .hindsight;
  const banksQuery = useEnvironmentQuery(
    serverEnvironment.hindsightBanks({ environmentId, input: {} }),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "save Memory settings",
  });
  const [urlDraft, setUrlDraft] = useState<string | null>(null);
  const [bankDraft, setBankDraft] = useState<string | null>(null);
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [keyRemoved, setKeyRemoved] = useState(false);

  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  if (saved === undefined) return null;

  const view = describeHindsightSettings(saved, banksQuery.data);
  const { summary, savedUrl, savedBank, hasSavedKey } = view;
  const editable = saved.enabled && !saving && canWrite;

  const save = async (patch: HindsightSettingsPatch) => {
    setSaving(true);
    try {
      const result = await updateSettings({
        environmentId,
        input: { patch: { integrations: { hindsight: patch } } },
      });
      if (result._tag === "Success") {
        setKeyRemoved(hindsightKeyRemoved(saved, patch, result.value.integrations.hindsight));
        setUrlDraft(null);
        setBankDraft(null);
        setApiKeyDraft("");
        banksQuery.refresh();
      }
    } finally {
      setSaving(false);
    }
  };
  const commit = (field: "baseUrl" | "defaultBank", draft: string | null, current: string) => {
    if (draft !== null && draft.trim() !== current) void save({ [field]: draft.trim() });
  };

  const apiKey = apiKeyDraft.trim();
  const keyPatch =
    apiKey === ""
      ? null
      : hindsightKeyPatch({ saved, banks: banksQuery.data, apiKey, typedUrl: urlDraft });
  const keyNote =
    apiKey !== "" && keyPatch === null
      ? HINDSIGHT_KEY_NEEDS_SERVER
      : keyRemoved && !hasSavedKey
        ? HINDSIGHT_KEY_REMOVED
        : null;

  return (
    <SettingsSection title="Memory">
      <SettingsSwitchRow
        icon="brain"
        label="Hindsight memory"
        subtitle={summary.detail === null ? summary.label : `${summary.label} · ${summary.detail}`}
        disabled={saving || !canWrite}
        value={saved.enabled}
        onValueChange={(enabled) => void save({ enabled })}
      />
      <View className="gap-3 px-4 pb-4">
        <Text className="text-sm text-foreground-muted">{view.note}</Text>
        <TextInput
          accessibilityLabel="Hindsight server URL"
          placeholder={view.urlPlaceholder}
          value={urlDraft ?? savedUrl}
          onChangeText={setUrlDraft}
          onEndEditing={() => commit("baseUrl", urlDraft, savedUrl)}
          autoCapitalize="none"
          autoCorrect={false}
          keyboardType="url"
          editable={editable}
          className={INPUT_CLASS}
        />
        <TextInput
          accessibilityLabel="Default bank"
          placeholder={view.bankPlaceholder}
          value={bankDraft ?? savedBank}
          onChangeText={setBankDraft}
          onEndEditing={() => commit("defaultBank", bankDraft, savedBank)}
          autoCapitalize="none"
          autoCorrect={false}
          editable={editable}
          className={INPUT_CLASS}
        />
        <View className="flex-row items-center gap-3">
          <TextInput
            accessibilityLabel="Hindsight API key"
            placeholder={view.keyPlaceholder}
            value={apiKeyDraft}
            onChangeText={setApiKeyDraft}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            editable={editable}
            className={`${INPUT_CLASS} flex-1`}
          />
          {apiKey !== "" ? (
            <MemoryButton
              label="Save"
              disabled={!editable || keyPatch === null}
              onPress={() => {
                if (keyPatch !== null) void save(keyPatch);
              }}
            />
          ) : hasSavedKey ? (
            <MemoryButton
              label="Remove"
              disabled={!editable}
              onPress={() => void save({ apiKey: "" })}
            />
          ) : null}
        </View>
        {keyNote === null ? null : (
          <Text className="text-sm text-foreground-muted">{m(keyNote)}</Text>
        )}
        {view.resetLabel === null ? null : (
          <MemoryButton
            label={view.resetLabel}
            disabled={!editable}
            onPress={() => void save({ baseUrl: "", defaultBank: "" })}
          />
        )}
      </View>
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
