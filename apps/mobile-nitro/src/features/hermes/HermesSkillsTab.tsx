import { useAtomValue } from "@effect/atom-react";
import {
  describeHermesSkillUsage,
  describeHermesSkillsEmptyState,
  formatHermesSkillUpdated,
  HERMES_SKILL_ORIGIN_FILTERS,
  HERMES_SKILL_ORIGIN_LABELS,
  type HermesSkillOriginFilter,
  hermesSkillRows,
  selectHermesSkills,
} from "@t3tools/client-runtime/state/hermes-skills";
import type { HermesSkill } from "@t3tools/contracts/hermesSkills";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { memo, useCallback, useMemo, useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { formatQueryError } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { MenuChips } from "../../ui/MenuChips.tsx";
import { filterGroup, NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { Note, SettingsPage } from "../settings/controls.tsx";
import {
  HermesCard,
  HermesEmptyMessage,
  type HermesTabProps,
  SectionHeading,
  ToneChip,
} from "./parts.tsx";

const NO_SKILLS: ReadonlyArray<HermesSkill> = [];

export function HermesSkillsTab({ environmentId, offline }: HermesTabProps) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const skillsAtom = serverEnvironment.hermesSkills({ environmentId, input: {} });
  const result = useAtomValue(skillsAtom);
  const snapshot = AsyncResult.getOrElse(result, () => null);
  const error = result._tag === "Failure" ? formatQueryError(result.cause, m) : null;
  const refresh = () => appAtomRegistry.refresh(skillsAtom);
  const [search, setSearch] = useState("");
  const [origin, setOrigin] = useState<HermesSkillOriginFilter>("all");
  const skills = snapshot?.skills ?? NO_SKILLS;
  const rows = useMemo(
    () => hermesSkillRows(selectHermesSkills(skills, search, origin)),
    [skills, search, origin],
  );
  const open = useCallback(
    (path: string) => navigation.push("HermesSkill", { environmentId, path }),
    [navigation, environmentId],
  );
  if (offline !== null && snapshot === null) {
    return (
      <>
        <NavigationBar itemStyle="standard" />
        {offline}
      </>
    );
  }
  const emptyState = describeHermesSkillsEmptyState(snapshot);
  return (
    <>
      <NavigationBar
        itemStyle="standard"
        {...(emptyState !== null || snapshot === null
          ? {}
          : {
              search: {
                placeholder: "Search skills, descriptions, or tags…",
                onChange: setSearch,
              },
            })}
        actions={{
          items: [{ id: "refresh", title: m(msg("Refresh")), systemImage: "arrow.clockwise" }],
          onSelect: refresh,
        }}
      />
      <SettingsPage lazy gap={12}>
        <Note key="about">Read-only skill library. Ask Hermes in chat to make changes.</Note>
        {snapshot === null || emptyState !== null ? null : (
          <MenuChips
            key="origin"
            inset={false}
            groups={[
              filterGroup(
                "Origin",
                HERMES_SKILL_ORIGIN_FILTERS.map((value) => ({
                  value,
                  label: HERMES_SKILL_ORIGIN_LABELS[value],
                })),
                origin,
                setOrigin,
              ),
            ]}
          />
        )}
        {error !== null && snapshot !== null ? (
          <Note key="stale" tone="danger">
            {error}
          </Note>
        ) : null}
        {snapshot?.availability === "ready" && snapshot.detail ? (
          <Note key="detail">{snapshot.detail}</Note>
        ) : null}
        {snapshot?.truncated ? (
          <Note key="truncated">
            This library is truncated. Search and filters cover only the skills shown here.
          </Note>
        ) : null}
        {snapshot === null ? (
          error === null ? (
            <ListMessage key="loading" icon="book" title="Loading skills…" />
          ) : (
            <ListMessage
              key="error"
              icon="exclamationmark.triangle"
              title="Skills are unavailable"
              detail={error}
              actionLabel={m(msg("Try again"))}
              onAction={refresh}
            />
          )
        ) : emptyState !== null ? (
          <HermesEmptyMessage
            key="empty"
            environmentId={environmentId}
            icon="book"
            state={emptyState}
          />
        ) : rows.length === 0 ? (
          <ListMessage key="no-match" icon="book" title="No skills match these filters" />
        ) : (
          rows.map((row) =>
            "title" in row ? (
              <SectionHeading key={row.key}>{row.title}</SectionHeading>
            ) : (
              <SkillCard key={row.key} skill={row.skill} onOpen={open} />
            ),
          )
        )}
      </SettingsPage>
    </>
  );
}

const SkillCard = memo(function SkillCard(props: {
  readonly skill: HermesSkill;
  readonly onOpen: (path: string) => void;
}) {
  const theme = useTheme();
  const { skill } = props;
  return (
    <HermesCard>
      <Pressable onPress={() => props.onOpen(skill.path)} layout={{ gap: 8, padding: 16 }}>
        <Text fontSize={17} fontWeight="semibold" color={theme.foreground} numberOfLines={0}>
          {skill.name}
        </Text>
        <SkillMetadata skill={skill} />
        {skill.description ? (
          <Text fontSize={14} color={theme.muted} numberOfLines={2}>
            {skill.description}
          </Text>
        ) : null}
        {skill.tags.length === 0 ? null : (
          <Text fontSize={13} color={theme.muted} numberOfLines={2}>
            {skill.tags.join(" · ")}
          </Text>
        )}
      </Pressable>
    </HermesCard>
  );
});

export function SkillMetadata({ skill }: { readonly skill: HermesSkill }) {
  const theme = useTheme();
  const details = [
    skill.version === null ? null : `v${skill.version}`,
    describeHermesSkillUsage(skill),
    formatHermesSkillUpdated(skill.lastModifiedByHermes),
  ].filter((part) => part !== null);
  return (
    <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <ToneChip tone="idle" label={HERMES_SKILL_ORIGIN_LABELS[skill.origin]} />
      <Text fontSize={13} color={theme.muted} numberOfLines={2} layout={{ flex: 1 }}>
        {details.join(" · ")}
      </Text>
    </View>
  );
}
