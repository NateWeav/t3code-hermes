import {
  describeHermesMemoryChange,
  HERMES_MEMORY_LABELS,
  hermesMemoryChangeInput,
} from "@t3tools/client-runtime/state/hermes-memory";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { useHermesMemory } from "../../state/hermes.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { FieldRow, Note, SettingsPage } from "../settings/controls.tsx";

/** Adds or edits one entry of Hermes's own memory files, against the file as it was opened. */
export function HermesMemoryEntryScreen() {
  const m = useMessages();
  const navigation = useNavigation();
  const { environmentId, file, oldText } = useRoute().params as SettingsRoutes["HermesMemoryEntry"];
  const { page, store } = useHermesMemory(environmentId);
  const [content, setContent] = useState(oldText ?? "");
  const [failure, setFailure] = useState<string | null>(null);
  const change = { action: "edit", file, oldText, content } as const;
  const latest = page.snapshot?.files.find(({ target }) => target === file.target) ?? null;
  const draft = describeHermesMemoryChange(change, latest);
  const saving = page.pendingTarget !== null;
  const save = async () => {
    setFailure(null);
    const reason = await store.mutate(hermesMemoryChangeInput(change));
    if (reason !== null) setFailure(reason);
    else if (navigation.isFocused()) navigation.goBack();
  };
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: oldText === null ? "Add entry" : "Edit entry" }}
        confirm={{
          label: m(msg("Save")),
          busyLabel: saving ? m(msg("Saving…")) : undefined,
          disabled: !draft.canSave || !page.allowed.mutate,
          onPress: () => void save(),
        }}
      />
      <SettingsPage lazy>
        <GroupedSection
          key="entry"
          title={HERMES_MEMORY_LABELS[file.target].title}
          problem={
            failure ??
            (draft.overLimit
              ? "Over the character limit. Shorten the entry before saving."
              : undefined)
          }
          footer={draft.usage ?? ""}
        >
          <FieldRow
            multiline
            autoFocus
            placeholder="Something worth remembering…"
            defaultValue={content}
            disabled={saving}
            onChange={setContent}
          />
        </GroupedSection>
        {draft.stale ? (
          <Note key="stale">
            This file changed since you opened it. Copy any draft, then close and reopen to use the
            latest version.
          </Note>
        ) : null}
      </SettingsPage>
    </View>
  );
}
