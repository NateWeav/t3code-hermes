import { useAtomValue } from "@effect/atom-react";
import {
  formatHermesSkillMetadata,
  hermesSkillDetailInput,
  resolveHermesSkillSelection,
} from "@t3tools/client-runtime/state/hermes-skills";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HermesSkill, HermesSkillsSnapshot } from "@t3tools/contracts/hermesSkills";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { formatQueryError } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { Markdown } from "../markdown/Markdown.tsx";
import { Note, SettingsPage } from "../settings/controls.tsx";
import { SkillMetadata } from "./HermesSkillsTab.tsx";
import { DisclosureButton, HermesCard } from "./parts.tsx";

/** One skill's instructions and the names of its supporting files. */
export function HermesSkillScreen() {
  const m = useMessages();
  const { environmentId, path } = useRoute().params as SettingsRoutes["HermesSkill"];
  const skillsAtom = serverEnvironment.hermesSkills({ environmentId, input: {} });
  const result = useAtomValue(skillsAtom);
  const snapshot = AsyncResult.getOrElse(result, () => null);
  const skill = resolveHermesSkillSelection({ environmentId, path }, environmentId, snapshot);
  if (snapshot !== null && skill !== null) {
    return <SkillPage environmentId={environmentId} skill={skill} snapshot={snapshot} />;
  }
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar itemStyle="standard" />
      <SettingsPage>
        {result._tag === "Failure" ? (
          <ListMessage
            icon="exclamationmark.triangle"
            title="Skills are unavailable"
            detail={formatQueryError(result.cause, m)}
            actionLabel={m(msg("Try again"))}
            onAction={() => appAtomRegistry.refresh(skillsAtom)}
          />
        ) : (
          <ListMessage
            icon="book"
            title={snapshot === null ? "Loading skill…" : "This skill is no longer available"}
          />
        )}
      </SettingsPage>
    </View>
  );
}

function SkillPage(props: {
  readonly environmentId: EnvironmentId;
  readonly skill: HermesSkill;
  readonly snapshot: HermesSkillsSnapshot;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { environmentId, skill } = props;
  const [showFiles, setShowFiles] = useState(false);
  const detailAtom = serverEnvironment.hermesSkillsGet({
    environmentId,
    input: hermesSkillDetailInput(skill.path, props.snapshot),
  });
  const result = useAtomValue(detailAtom);
  const detail = AsyncResult.getOrElse(result, () => null);
  const metadata = formatHermesSkillMetadata(detail?.metadata);
  const refresh = () => appAtomRegistry.refresh(detailAtom);
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: skill.name }}
        actions={{
          items: [{ id: "refresh", title: m(msg("Refresh")), systemImage: "arrow.clockwise" }],
          onSelect: refresh,
        }}
      />
      <SettingsPage lazy gap={16}>
        <HermesCard key="about">
          <View layout={{ gap: 8, padding: 16 }}>
            <SkillMetadata skill={skill} />
            {[skill.tags.join(" · "), metadata, skill.path].map((line) =>
              line ? (
                <Text key={line} fontSize={13} color={theme.muted} numberOfLines={0}>
                  {line}
                </Text>
              ) : null,
            )}
            {detail === null ? null : (
              <DisclosureButton
                label={`${showFiles ? "Hide" : "Show"} sibling files (${detail.files.length})`}
                expanded={showFiles}
                onPress={() => setShowFiles((shown) => !shown)}
              />
            )}
            {detail !== null && showFiles ? (
              <Text fontSize={13} lineHeight={20} color={theme.muted} numberOfLines={0}>
                {detail.files.length === 0 ? "No sibling files." : detail.files.join("\n")}
              </Text>
            ) : null}
          </View>
        </HermesCard>
        {detail?.truncated ? (
          <Note key="truncated">This preview or its file list is truncated.</Note>
        ) : null}
        {result._tag === "Failure" ? (
          <ListMessage
            key="error"
            icon="exclamationmark.triangle"
            title="This skill could not be read"
            detail={formatQueryError(result.cause, m)}
            actionLabel={m(msg("Try again"))}
            onAction={refresh}
          />
        ) : detail === null ? (
          <Note key="loading">Loading skill…</Note>
        ) : null}
        {detail === null ? null : <Markdown key="document" text={detail.markdown} />}
      </SettingsPage>
    </View>
  );
}
