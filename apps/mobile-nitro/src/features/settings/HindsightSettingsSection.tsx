import { useAtomValue } from "@effect/atom-react";
import {
  HINDSIGHT_KEY_NEEDS_SERVER,
  HINDSIGHT_KEY_REMOVED,
  hindsightKeyPatch,
  hindsightKeyRemoved,
} from "@t3tools/client-runtime/state/hindsight";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  describeHindsightSettings,
  type HindsightSettingsPatch,
} from "@t3tools/client-runtime/state/hindsight-stores";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { type Dispatch, type SetStateAction, useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ActionRow, FieldRow, TextBlock, ToggleRow } from "./controls.tsx";

export interface HindsightSettingsDraft {
  /** Null while unedited. */
  readonly url: string | null;
  readonly bank: string | null;
  readonly apiKey: string;
}

export const NO_HINDSIGHT_DRAFT: HindsightSettingsDraft = { url: null, bank: null, apiKey: "" };

/**
 * apps/mobile's Memory settings of one environment: each field overrides Hermes's own Hindsight
 * config, and an empty one hands it back.
 */
export function HindsightSettingsSection(props: {
  readonly environmentId: EnvironmentId;
  /** Held by the page, whose list unmounts this section once it scrolls away. */
  readonly draft: HindsightSettingsDraft;
  readonly onChangeDraft: Dispatch<SetStateAction<HindsightSettingsDraft>>;
}) {
  const m = useMessages();
  const { environmentId, draft, onChangeDraft: setDraft } = props;
  const saved = useAtomValue(
    serverEnvironment.settingsValueAtom(environmentId),
    (settings) => settings?.integrations.hindsight,
  );
  const banksAtom = serverEnvironment.hindsightBanks({ environmentId, input: {} });
  const banks = AsyncResult.getOrElse(useAtomValue(banksAtom), () => null);
  // The inputs hold their own text, so a save remounts them with what is saved now.
  const [revision, setRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const [keyRemoved, setKeyRemoved] = useState(false);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  if (saved === undefined) return null;

  const view = describeHindsightSettings(saved, banks);
  const { summary, savedUrl, savedBank } = view;
  const locked = !saved.enabled || saving || !canWrite;
  const url = draft.url?.trim() ?? savedUrl;
  const bank = draft.bank?.trim() ?? savedBank;
  const apiKey = draft.apiKey.trim();
  const save = async (patch: HindsightSettingsPatch) => {
    setSaving(true);
    setFailed(false);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.updateSettings,
      { environmentId, input: { patch: { integrations: { hindsight: patch } } } },
      { label: "save Memory settings" },
    );
    setSaving(false);
    if (result._tag !== "Success") {
      setFailed(true);
      return;
    }
    setKeyRemoved(hindsightKeyRemoved(saved, patch, result.value.integrations.hindsight));
    // Only what was written; other edits still wait for their Save. A key typed for a server that
    // was reset goes with it, or the next Save would send it to the inherited one.
    setDraft((current) => ({
      url: patch.baseUrl === undefined ? current.url : null,
      bank: patch.defaultBank === undefined ? current.bank : null,
      apiKey: patch.apiKey || patch.baseUrl === "" ? "" : current.apiKey,
    }));
    setRevision((current) => current + 1);
    appAtomRegistry.refresh(banksAtom);
  };
  const keyPatch =
    apiKey === "" ? null : hindsightKeyPatch({ saved, banks, apiKey, typedUrl: draft.url });
  const changed = {
    ...(url === savedUrl ? {} : { baseUrl: url }),
    ...(bank === savedBank ? {} : { defaultBank: bank }),
    ...keyPatch,
  };
  return (
    <GroupedSection
      title="Memory"
      separated
      footer={view.note}
      problem={failed ? "These settings were not saved. Try again." : undefined}
    >
      <ToggleRow
        title="Hindsight memory"
        description={
          summary.detail === null ? summary.label : `${summary.label} · ${summary.detail}`
        }
        value={saved.enabled}
        disabled={saving || !canWrite}
        onChange={(enabled) => void save({ enabled })}
      />
      <FieldRow
        key={`url:${revision}:${savedUrl}`}
        label="Server URL"
        placeholder={view.urlPlaceholder}
        defaultValue={draft.url ?? savedUrl}
        verbatim
        disabled={locked}
        onChange={(text) => setDraft((current) => ({ ...current, url: text }))}
      />
      <FieldRow
        key={`bank:${revision}:${savedBank}`}
        label="Default bank"
        placeholder={view.bankPlaceholder}
        defaultValue={draft.bank ?? savedBank}
        verbatim
        disabled={locked}
        onChange={(text) => setDraft((current) => ({ ...current, bank: text }))}
      />
      <FieldRow
        key={`key:${revision}`}
        label="API key"
        placeholder={view.keyPlaceholder}
        defaultValue={draft.apiKey}
        secret
        disabled={locked}
        onChange={(text) => setDraft((current) => ({ ...current, apiKey: text }))}
      />
      {apiKey !== "" && keyPatch === null ? (
        <TextBlock key="key-server" lines={[m(HINDSIGHT_KEY_NEEDS_SERVER)]} />
      ) : keyRemoved && !view.hasSavedKey ? (
        <TextBlock key="key-removed" lines={[m(HINDSIGHT_KEY_REMOVED)]} />
      ) : null}
      {Object.keys(changed).length === 0 ? null : (
        <ActionRow
          key="save"
          icon="checkmark"
          title={m(msg("Save"))}
          busyTitle={m(msg("Saving…"))}
          busy={saving}
          disabled={locked}
          onPress={() => void save(changed)}
        />
      )}
      {view.hasSavedKey ? (
        <ActionRow
          key="remove-key"
          icon="trash"
          title="Remove API key"
          destructive
          disabled={locked}
          onPress={() => void save({ apiKey: "" })}
        />
      ) : null}
      {view.resetLabel === null ? null : (
        <ActionRow
          key="reset"
          icon="arrow.uturn.backward"
          title={view.resetLabel}
          disabled={locked}
          onPress={() => void save({ baseUrl: "", defaultBank: "" })}
        />
      )}
    </GroupedSection>
  );
}
