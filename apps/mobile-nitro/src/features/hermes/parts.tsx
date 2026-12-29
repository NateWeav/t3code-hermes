import type {
  HermesCronEmptyState,
  HermesCronStatusTone,
} from "@t3tools/client-runtime/state/hermes-cron";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { msg } from "gt-i18n";
import { type ReactNode, useCallback, useState } from "react";
import { Platform } from "nitro-ui-core";
import { useNavigation } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { colorWithAlpha, type Theme, useTheme } from "../../ui/theme.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";

export interface HermesTabProps {
  readonly environmentId: EnvironmentId;
  /** Shown instead of the tab's own loading and error states while its environment is away. */
  readonly offline: ReactNode | null;
}

/** Why a tab has nothing to list, with the way to Hermes's own page when that is the next step. */
export function HermesEmptyMessage(props: {
  readonly environmentId: EnvironmentId;
  readonly icon: string;
  readonly state: HermesCronEmptyState;
}) {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  return (
    <ListMessage
      icon={props.icon}
      title={props.state.title}
      detail={props.state.description}
      {...(props.state.opensHermesSettings
        ? {
            actionLabel: m(msg("Open Hermes settings")),
            onAction: () =>
              navigation.push("Provider", {
                environmentId: props.environmentId,
                instanceId: ProviderInstanceId.make("hermes"),
              }),
          }
        : {})}
    />
  );
}

/** One item of a Hermes list, on the settings pages' grouped card. */
export function HermesCard(props: { readonly children: ReactNode }) {
  const theme = useTheme();
  return (
    <View
      layout={{ overflow: "hidden" }}
      style={{ background: theme.groupedCard, cornerRadius: Platform.OS === "android" ? 28 : 24 }}
    >
      {props.children}
    </View>
  );
}

function toneColor(theme: Theme, tone: HermesCronStatusTone): string {
  switch (tone) {
    case "ok":
      return theme.online;
    case "failed":
      return theme.danger;
    case "paused":
      return theme.warningForeground;
    case "idle":
      return theme.muted;
  }
}

export function ToneChip(props: { readonly tone: HermesCronStatusTone; readonly label: string }) {
  const theme = useTheme();
  const color = toneColor(theme, props.tone);
  return (
    <View
      layout={{ paddingLeft: 10, paddingRight: 10, paddingTop: 4, paddingBottom: 4 }}
      style={{
        background: props.tone === "idle" ? theme.subtle : colorWithAlpha(color, 0.12),
        cornerRadius: 12,
      }}
    >
      <Text fontSize={12} fontWeight="semibold" color={color} numberOfLines={1}>
        {props.label}
      </Text>
    </View>
  );
}

/** A heading between a page's cards. */
export function SectionHeading(props: { readonly children: string }) {
  const theme = useTheme();
  return (
    <Text
      fontSize={17}
      fontWeight="semibold"
      color={theme.foreground}
      numberOfLines={0}
      layout={{ paddingLeft: 4 }}
    >
      {props.children}
    </Text>
  );
}

/** A row that shows or hides what is under it. */
export function DisclosureButton(props: {
  readonly label: string;
  readonly expanded: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      layout={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 44 }}
    >
      <Icon
        name={props.expanded ? "chevron.down" : "chevron.right"}
        size={13}
        color={theme.iconMuted}
      />
      <Text fontSize={15} color={theme.foreground} layout={{ flex: 1 }}>
        {props.label}
      </Text>
    </Pressable>
  );
}

/** The ids a list has open. Held above the rows, whose cells unmount as they scroll away. */
export function useOpenIds<Id>() {
  const [open, setOpen] = useState<ReadonlySet<Id>>(() => new Set());
  const toggle = useCallback(
    (id: Id) =>
      setOpen((current) => {
        const next = new Set(current);
        if (!next.delete(id)) next.add(id);
        return next;
      }),
    [],
  );
  return [open, toggle] as const;
}
