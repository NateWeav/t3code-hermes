import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ComponentType, useState } from "react";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";

import { environmentCatalog, environmentPresentations } from "../../state/environments.ts";
import { hermesEnvironmentOptionsAtom } from "../../state/hermes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { EnvironmentConnectionNotice } from "../../ui/EnvironmentConnectionNotice.tsx";
import { MenuChips } from "../../ui/MenuChips.tsx";
import { filterGroup, NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { rem, useTextRoles } from "../../ui/typography.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { SettingsPage } from "../settings/controls.tsx";
import { HermesMemoryTab } from "./HermesMemoryTab.tsx";
import { HermesPatchesTab } from "./HermesPatchesTab.tsx";
import { HermesSkillsTab } from "./HermesSkillsTab.tsx";
import { HermesTasksTab } from "./HermesTasksTab.tsx";
import type { HermesTabProps } from "./parts.tsx";

type HermesTab = "tasks" | "memory" | "patches" | "skills";

const TABS: ReadonlyArray<{ readonly value: HermesTab; readonly label: string }> = [
  { value: "tasks", label: "Tasks" },
  { value: "memory", label: "Memory" },
  { value: "patches", label: "Patches" },
  { value: "skills", label: "Skills" },
];

const TAB_CONTENT: Record<HermesTab, ComponentType<HermesTabProps>> = {
  tasks: HermesTasksTab,
  memory: HermesMemoryTab,
  patches: HermesPatchesTab,
  skills: HermesSkillsTab,
};

/** apps/mobile's Hermes page: what one environment's Hermes has scheduled, remembered and learned. */
export function HermesScreen() {
  const theme = useTheme();
  const tabSize = useTextRoles()("footnote");
  const insets = useSafeArea("top", "left", "right");
  const environments = useAtomValue(hermesEnvironmentOptionsAtom);
  const [selectedId, setSelectedId] = useState<EnvironmentId | null>(null);
  const [tab, setTab] = useState<HermesTab>("tasks");
  const environment =
    environments.find(({ environmentId }) => environmentId === selectedId) ?? environments[0];

  if (environment === undefined) {
    return (
      <View layout={{ flex: 1 }}>
        <NavigationBar itemStyle="standard" />
        <SettingsPage>
          <ListMessage
            icon="brain"
            title="Hermes is not available"
            detail="Connect an environment with a Hermes provider instance to use Tasks, Memory, Patches, and Skills."
          />
        </SettingsPage>
      </View>
    );
  }
  const { environmentId } = environment;
  const inset = Platform.OS === "ios" ? rem(1.25) : 16;
  const Content = TAB_CONTENT[tab];
  return (
    <View
      layout={{ flex: 1 }}
      style={{ background: Platform.OS === "ios" ? theme.sheetSolid : theme.screen }}
    >
      {/* Outside the tab's list, so switching tabs keeps the control and its animation. */}
      <View
        layout={{
          gap: 8,
          paddingTop: insets.top + 8,
          paddingBottom: 8,
          paddingLeft: insets.left + inset,
          paddingRight: insets.right + inset,
        }}
      >
        {Platform.OS === "ios" ? (
          <SegmentedControl options={TABS} selected={tab} onSelect={setTab} fontSize={tabSize} />
        ) : (
          <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
            {TABS.map(({ value, label }) => (
              <Pressable
                key={value}
                onPress={() => setTab(value)}
                layout={{
                  flexGrow: 1,
                  minHeight: 44,
                  paddingLeft: 8,
                  paddingRight: 8,
                  alignItems: "center",
                  justifyContent: "center",
                }}
                style={{
                  cornerRadius: 22,
                  background: tab === value ? theme.primary : theme.subtle,
                }}
              >
                <Text
                  fontSize={tabSize}
                  color={tab === value ? theme.primaryForeground : theme.foreground}
                  numberOfLines={0}
                >
                  {label}
                </Text>
              </Pressable>
            ))}
          </View>
        )}
        {environments.length > 1 ? (
          <MenuChips
            inset={false}
            groups={[
              filterGroup(
                "Environment",
                environments.map((option) => ({
                  value: option.environmentId,
                  label: option.label,
                })),
                environmentId,
                setSelectedId,
              ),
            ]}
          />
        ) : null}
      </View>
      <View key={`${environmentId}:${tab}`} layout={{ flex: 1 }}>
        <ConnectedTab content={Content} environmentId={environmentId} label={environment.label} />
      </View>
    </View>
  );
}

function ConnectedTab(props: {
  readonly content: ComponentType<HermesTabProps>;
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const { content: Content, environmentId } = props;
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const offline =
    presentation === null || presentation.connection.phase === "connected" ? null : (
      <EnvironmentConnectionNotice
        environmentLabel={props.label}
        connection={presentation.connection}
        resource="hermes"
        onRetry={() =>
          // A retry does nothing while the environment is switched off.
          void (presentation.entry.enabled
            ? runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, environmentId)
            : runAtomCommand(appAtomRegistry, environmentCatalog.setEnabled, {
                environmentId,
                enabled: true,
              }))
        }
      />
    );
  return <Content environmentId={environmentId} offline={offline} />;
}
