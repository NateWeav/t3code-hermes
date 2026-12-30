import { useAtomValue } from "@effect/atom-react";
import {
  describeHermesMemoryUnavailable,
  describeHermesMemoryUsage,
  HERMES_MEMORY_LABELS,
  hermesMemoryChangeInput,
} from "@t3tools/client-runtime/state/hermes-memory";
import {
  describeHindsightEmptyList,
  describeHindsightRetainResult,
  describeHindsightStats,
  describeHindsightUnavailable,
  formatHindsightMemoryAge,
  HINDSIGHT_PATHWAY_FILTERS,
  HINDSIGHT_PATHWAY_LABELS,
  HINDSIGHT_STATS_PENDING_LABEL,
} from "@t3tools/client-runtime/state/hindsight";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HermesMemoryFile, HermesMemoryTarget } from "@t3tools/contracts/hermesMemory";
import {
  type HindsightBankStats,
  type HindsightMemory,
  HINDSIGHT_MAX_NOTE_LENGTH,
} from "@t3tools/contracts/hindsight";
import { msg } from "gt-i18n";
import { memo, useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { useHermesMemory, useHindsight } from "../../state/hermes.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuChips } from "../../ui/MenuChips.tsx";
import { filterGroup, NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirmAlert, copyText } from "../../ui/uikit.ts";
import { Markdown } from "../markdown/Markdown.tsx";
import { ActionRow, FieldRow, Note, SettingsPage, TextBlock } from "../settings/controls.tsx";
import { EllipsisMenu } from "../settings/EllipsisMenu.tsx";
import { HermesCard, type HermesTabProps, SectionHeading, ToneChip } from "./parts.tsx";

const MEMORY_TARGETS: ReadonlyArray<HermesMemoryTarget> = ["memory", "user"];

export function HermesMemoryTab({ environmentId, offline }: HermesTabProps) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const files = useHermesMemory(environmentId);
  const hindsight = useHindsight(environmentId);
  const enabled = useAtomValue(
    serverEnvironment.settingsValueAtom(environmentId),
    (settings) => settings?.integrations.hindsight.enabled ?? true,
  );
  const [note, setNote] = useState<string | null>(null);
  // Hindsight's last answer outlives the page, so only the files say whether this one ever loaded.
  if (offline !== null && files.page.snapshot === null) {
    return (
      <>
        <NavigationBar itemStyle="standard" />
        {offline}
      </>
    );
  }

  const { snapshot, pendingTarget } = files.page;
  const filesUnavailable = describeHermesMemoryUnavailable(snapshot, files.error);
  const { page, store } = hindsight;
  const unavailable = describeHindsightUnavailable(page.status, { enabled });
  const available = offline === null && unavailable === null && hindsight.error === null;
  const empty = describeHindsightEmptyList(page.submittedQuery);
  // The search field floats over the whole page, so what it finds has to lead the page.
  const recalling =
    offline === null && page.submittedQuery !== "" && page.status?.availability !== "notConfigured";
  const noteLength = note?.trim().length ?? 0;

  const retain = async () => {
    const itemsCount = await store.retain(note ?? "");
    if (itemsCount === null) {
      alert("Note not saved", "Hindsight did not accept the note.");
      return;
    }
    setNote(null);
    alert("Note saved", describeHindsightRetainResult(itemsCount));
  };
  const reflect = async () => {
    if (await store.reflect()) {
      alert("Reflection ready", "The result is shown above the memory list.");
    } else {
      alert("Reflection failed", "Hindsight could not complete the reflection.");
    }
  };

  return (
    <>
      <NavigationBar
        itemStyle="standard"
        {...(available
          ? {
              search: {
                placeholder: "Recall something…",
                // Recall asks a model, so it waits for Search; clearing the field browses again.
                onChange: (text: string) => {
                  if (text === "") store.submitQuery("");
                },
                onSubmit: store.submitQuery,
              },
            }
          : {})}
      />
      <SettingsPage lazy gap={16}>
        {recalling ? null : <SectionHeading key="files">Hermes memory</SectionHeading>}
        {recalling ? null : (
          <Note key="files-about">
            Hermes keeps these notes and your profile across conversations in this environment.
          </Note>
        )}
        {offline !== null || recalling || filesUnavailable === null ? null : (
          <GroupedSection key="files-unavailable">
            <TextBlock lines={[filesUnavailable]} />
            <ActionRow
              icon="arrow.clockwise"
              title="Refresh memory"
              onPress={files.store.refresh}
            />
          </GroupedSection>
        )}
        {(recalling ? [] : MEMORY_TARGETS).map((target) => (
          <MemoryFileSection
            key={target}
            environmentId={environmentId}
            target={target}
            file={snapshot?.files.find((file) => file.target === target) ?? null}
            loading={snapshot === null && files.error === null}
            readOnly={
              offline !== null || snapshot?.availability !== "ready" || files.error !== null
            }
            disabled={pendingTarget !== null || !files.page.allowed.mutate}
            mutate={files.store.mutate}
          />
        ))}
        <SectionHeading key="hindsight">Hindsight</SectionHeading>
        {offline !== null ? (
          <View key="offline">{offline}</View>
        ) : page.status?.availability === "notConfigured" ? (
          <GroupedSection key="not-configured">
            <TextBlock
              lines={[
                "Hindsight is optional and adds searchable, long-term recall. Configure it in Memory settings to use it alongside native Hermes memory.",
              ]}
            />
            <ActionRow
              icon="gearshape"
              title="Memory settings"
              onPress={() => navigation.push("Environment", { environmentId })}
            />
          </GroupedSection>
        ) : !available ? (
          <GroupedSection key="unavailable">
            <TextBlock
              title={unavailable?.title ?? "Hindsight is unavailable"}
              lines={[unavailable?.description ?? hindsight.error]}
            />
            <ActionRow icon="arrow.clockwise" title={m(msg("Try again"))} onPress={store.refresh} />
            {page.submittedQuery === "" ? null : (
              <ActionRow icon="xmark" title="Clear search" onPress={() => store.submitQuery("")} />
            )}
          </GroupedSection>
        ) : null}
        {available ? (
          <MemoryStats key="stats" stats={page.stats} pending={page.isStatsPending} />
        ) : null}
        {available ? (
          <MenuChips
            key="filters"
            inset={false}
            groups={[
              filterGroup("Pathway", HINDSIGHT_PATHWAY_FILTERS, page.pathway, store.selectPathway),
              ...(page.banks.length > 1 && page.bank !== null
                ? [
                    filterGroup(
                      "Memory bank",
                      page.banks.map((bank) => ({ value: bank.id, label: bank.name ?? bank.id })),
                      page.bank,
                      store.selectBank,
                    ),
                  ]
                : []),
            ]}
          />
        ) : null}
        {available && page.reflection !== null ? (
          <Reflection key="reflection" text={page.reflection} onDismiss={store.dismissReflection} />
        ) : null}
        {available && page.memories.length === 0 ? (
          <GroupedSection key="empty">
            <TextBlock
              title={page.isPending ? "Loading Hindsight" : empty.title}
              lines={[page.isPending ? "Reading the selected Hindsight bank…" : empty.description]}
            />
          </GroupedSection>
        ) : null}
        {available
          ? page.memories.map((memory) => (
              <MemoryCard key={`${memory.pathway}:${memory.id}`} memory={memory} />
            ))
          : null}
        {available && page.hasMore ? (
          <Note key="more">
            {`Showing the most recent ${page.memories.length}. Narrow it with a search or a filter.`}
          </Note>
        ) : null}
        {available ? (
          <GroupedSection
            key="actions"
            separated
            problem={
              noteLength > HINDSIGHT_MAX_NOTE_LENGTH
                ? `Shorten the note to ${HINDSIGHT_MAX_NOTE_LENGTH.toLocaleString()} characters.`
                : undefined
            }
          >
            {note === null ? (
              <ActionRow
                key="retain"
                icon="plus"
                title="Retain a note…"
                disabled={page.bank === null || !page.allowed.retain}
                onPress={() => setNote("")}
              />
            ) : (
              <FieldRow
                key="note"
                multiline
                autoFocus
                placeholder="Something worth remembering…"
                defaultValue={note}
                disabled={page.isRetaining}
                onChange={setNote}
              />
            )}
            {note === null ? null : (
              <ActionRow
                key="save"
                icon="checkmark"
                title="Save note"
                busyTitle={m(msg("Saving…"))}
                busy={page.isRetaining}
                spinner
                disabled={
                  noteLength === 0 || noteLength > HINDSIGHT_MAX_NOTE_LENGTH || !page.allowed.retain
                }
                onPress={() => void retain()}
              />
            )}
            {note === null ? null : (
              <ActionRow
                key="cancel"
                icon="xmark"
                title={m(msg("Cancel"))}
                disabled={page.isRetaining}
                onPress={() => setNote(null)}
              />
            )}
            {note !== null ? null : (
              <ActionRow
                key="reflect"
                icon="brain"
                title="Reflect now"
                busyTitle="Reflecting…"
                busy={page.isReflecting}
                spinner
                disabled={page.bank === null || !page.allowed.reflect}
                onPress={() => void reflect()}
              />
            )}
          </GroupedSection>
        ) : null}
      </SettingsPage>
    </>
  );
}

function MemoryFileSection(props: {
  readonly environmentId: EnvironmentId;
  readonly target: HermesMemoryTarget;
  readonly file: HermesMemoryFile | null;
  readonly loading: boolean;
  readonly readOnly: boolean;
  readonly disabled: boolean;
  readonly mutate: ReturnType<typeof useHermesMemory>["store"]["mutate"];
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { environmentId, file } = props;
  const labels = HERMES_MEMORY_LABELS[props.target];
  const editable = file !== null && file.error === null && !props.readOnly;
  const remove = async (from: HermesMemoryFile, oldText: string) => {
    const confirmed = await confirmAlert({
      title: "Remove this entry?",
      message: `${oldText}\n\nThis cannot be undone.`,
      confirmTitle: m(msg("Remove")),
      destructive: true,
    });
    if (!confirmed) return;
    const failure = await props.mutate(
      hermesMemoryChangeInput({ action: "remove", file: from, oldText }),
    );
    if (failure !== null) alert("Entry not removed", failure);
  };
  return (
    <GroupedSection title={labels.title} footer={labels.description} separated>
      {file === null ? (
        <TextBlock lines={[props.loading ? m(msg("Loading…")) : "This file is unavailable."]} />
      ) : file.error !== null ? (
        <TextBlock lines={[`Read-only: ${file.error}`]} />
      ) : (
        <MemoryUsage file={file} />
      )}
      {file?.error === null && file.entries.length === 0 ? (
        <TextBlock lines={["No entries yet."]} />
      ) : null}
      {file?.entries.map((entry, index) => (
        <View
          key={entry}
          layout={{
            flexDirection: "row",
            alignItems: "center",
            paddingLeft: 18,
            paddingRight: editable ? 6 : 18,
            paddingTop: 12,
            paddingBottom: 12,
          }}
        >
          <Pressable onPress={() => {}} onLongPress={() => copyText(entry)} layout={{ flex: 1 }}>
            <Text fontSize={16} lineHeight={22} color={theme.foreground} numberOfLines={0}>
              {entry}
            </Text>
          </Pressable>
          {editable ? (
            <EllipsisMenu
              accessibilityTitle={`Edit or remove ${labels.title.toLowerCase()} entry ${index + 1}`}
              disabled={props.disabled}
              items={[
                { id: "edit", title: "Edit", systemImage: "square.and.pencil" },
                { id: "remove", title: m(msg("Remove")), systemImage: "trash", destructive: true },
              ]}
              onSelect={(id) => {
                if (id === "remove") void remove(file, entry);
                else navigation.push("HermesMemoryEntry", { environmentId, file, oldText: entry });
              }}
            />
          ) : null}
        </View>
      ))}
      {editable ? (
        <ActionRow
          icon="plus"
          title="Add entry"
          disabled={props.disabled}
          onPress={() =>
            navigation.push("HermesMemoryEntry", { environmentId, file, oldText: null })
          }
        />
      ) : null}
    </GroupedSection>
  );
}

function MemoryUsage({ file }: { readonly file: HermesMemoryFile }) {
  const theme = useTheme();
  const used = file.charLimit > 0 ? Math.min(1, Math.max(0, file.charsUsed / file.charLimit)) : 0;
  return (
    <View layout={{ gap: 8, paddingLeft: 18, paddingRight: 18, paddingTop: 14, paddingBottom: 14 }}>
      <Text fontSize={13} color={theme.muted}>
        {describeHermesMemoryUsage(file)}
      </Text>
      <View
        layout={{ height: 6, overflow: "hidden" }}
        style={{ background: theme.subtleStrong, cornerRadius: 3 }}
      >
        <View
          layout={{ height: 6, width: `${used * 100}%` }}
          style={{ background: theme.primary, cornerRadius: 3 }}
        />
      </View>
    </View>
  );
}

/** How big the bank is. Nothing at all when the counts could not be read; the list is still fine. */
function MemoryStats(props: {
  readonly stats: HindsightBankStats | null;
  readonly pending: boolean;
}) {
  const theme = useTheme();
  if (props.stats === null) {
    return props.pending ? <Note>{HINDSIGHT_STATS_PENDING_LABEL}</Note> : null;
  }
  const { counts, breakdown, operations } = describeHindsightStats(props.stats);
  return (
    <View layout={{ gap: 4, paddingLeft: 4, paddingRight: 4 }}>
      <Text fontSize={13} fontWeight="semibold" color={theme.foreground} numberOfLines={0}>
        {counts.join(" · ")}
      </Text>
      {breakdown.length === 0 ? null : (
        <Text fontSize={13} color={theme.muted} numberOfLines={0}>
          {breakdown.join(" · ")}
        </Text>
      )}
      {operations.length === 0 ? null : (
        <Text fontSize={13} color={theme.warningForeground} numberOfLines={0}>
          {operations.join(" · ")}
        </Text>
      )}
    </View>
  );
}

function Reflection(props: { readonly text: string; readonly onDismiss: () => void }) {
  const theme = useTheme();
  return (
    <HermesCard>
      <View layout={{ flexDirection: "row", alignItems: "flex-start", paddingLeft: 16 }}>
        <View layout={{ flex: 1, alignItems: "stretch", paddingTop: 14, paddingBottom: 14 }}>
          <Markdown text={props.text} />
        </View>
        <Pressable
          onPress={props.onDismiss}
          accessibilityTitle="Dismiss reflection"
          layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
        >
          <Icon name="xmark" size={15} color={theme.iconMuted} />
        </Pressable>
      </View>
    </HermesCard>
  );
}

const MemoryCard = memo(function MemoryCard({ memory }: { readonly memory: HindsightMemory }) {
  const theme = useTheme();
  const details = [
    formatHindsightMemoryAge(memory.rememberedAt),
    memory.confidence === null ? null : `${Math.round(memory.confidence * 100)}% match`,
  ].filter((part) => part !== null);
  return (
    <HermesCard>
      <Pressable
        onPress={() => {}}
        onLongPress={() => copyText(memory.text)}
        layout={{ gap: 8, padding: 16 }}
      >
        <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <ToneChip tone="idle" label={HINDSIGHT_PATHWAY_LABELS[memory.pathway]} />
          <Text fontSize={13} color={theme.muted}>
            {details.join(" · ")}
          </Text>
        </View>
        {memory.title === null ? null : (
          <Text fontSize={16} fontWeight="semibold" color={theme.foreground} numberOfLines={0}>
            {memory.title}
          </Text>
        )}
        <Text fontSize={16} lineHeight={22} color={theme.foreground} numberOfLines={0}>
          {memory.text}
        </Text>
        {memory.context ? (
          <Text fontSize={14} color={theme.muted} numberOfLines={0}>
            {memory.context}
          </Text>
        ) : null}
        {memory.entities.length === 0 ? null : (
          <Text fontSize={13} color={theme.muted} numberOfLines={2}>
            {memory.entities.join(" · ")}
          </Text>
        )}
      </Pressable>
    </HermesCard>
  );
});
