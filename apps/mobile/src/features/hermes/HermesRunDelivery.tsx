import { describeHermesRunDelivery } from "@t3tools/client-runtime/state/hermes-cron";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HermesCronRun } from "@t3tools/contracts/hermesCron";
import { IconChevronRight } from "@tabler/icons-react-native";
import { useMemo, useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { resolveNativeMarkdownTypography } from "../../lib/appearancePreferences";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { SelectableMarkdownText } from "../../native/SelectableMarkdownText";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";

export function HermesRunDelivery(props: {
  readonly environmentId: EnvironmentId;
  readonly run: HermesCronRun;
}) {
  const [expanded, setExpanded] = useState(false);
  const iconColor = useUniwindTheme()["--color-icon-muted"];
  const delivery = props.run.delivery;
  const summary = describeHermesRunDelivery(props.run);

  return (
    <View className="gap-1">
      {delivery ? (
        <>
          <Text
            className={
              summary.failed ? "text-xs text-danger-foreground" : "text-xs text-foreground-muted"
            }
          >
            Delivery: {summary.status}
          </Text>
          {delivery.targets.length > 0 ? (
            <Text className="text-xs text-foreground-muted">
              Targets: {delivery.targets.join(", ")}
            </Text>
          ) : null}
          {delivery.error ? (
            <Text className="font-mono text-xs text-danger-foreground" selectable>
              {delivery.error}
            </Text>
          ) : null}
          {!expanded && delivery.preview ? (
            <Text className="text-sm text-foreground" numberOfLines={3}>
              {delivery.preview}
            </Text>
          ) : null}
          {!expanded && delivery.truncated ? (
            <Text className="text-xs text-foreground-muted">Preview shortened.</Text>
          ) : null}
        </>
      ) : null}
      {summary.outputAvailable ? (
        <>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={expanded ? "Hide run output" : "Show run output"}
            accessibilityState={{ expanded }}
            onPress={() => setExpanded((current) => !current)}
            className="min-h-11 flex-row items-center gap-2"
          >
            {/* Rotate a wrapper: react-native-svg applies a root `style.transform` to the drawing
                around its origin, which moves the chevron out of its box on iOS. */}
            <View className={expanded ? "rotate-90" : undefined}>
              <IconChevronRight color={String(iconColor)} size={16} />
            </View>
            <Text className="text-sm text-foreground">
              {expanded ? "Hide output" : "Show output"}
            </Text>
          </Pressable>
          {expanded ? <RunOutput environmentId={props.environmentId} run={props.run} /> : null}
        </>
      ) : (
        <Text className="text-xs text-foreground-muted">{summary.missingOutput}</Text>
      )}
    </View>
  );
}

// Mounted only after a run is expanded; snapshots never trigger full-output requests.
function RunOutput(props: { readonly environmentId: EnvironmentId; readonly run: HermesCronRun }) {
  const { environmentId, run } = props;
  const query = useEnvironmentQuery(
    serverEnvironment.hermesCronRunOutput({
      environmentId,
      input: { jobId: run.jobId, runId: run.id },
    }),
  );
  const output = query.data;
  if (query.isPending && !output?.content) {
    return <Text className="text-sm text-foreground-muted">Loading output…</Text>;
  }
  if (!output?.content) {
    return (
      <View className="gap-1">
        <Text className="text-sm text-foreground-muted">
          {output === null ? "Could not load run output." : "Output is no longer available."}
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={query.refresh}
          className="min-h-11 justify-center"
        >
          <Text className="text-sm text-foreground">Try again</Text>
        </Pressable>
      </View>
    );
  }
  return (
    <View className="gap-2">
      {output.source ? (
        <Text className="text-xs text-foreground-muted">
          Source: {output.source === "session" ? "session output" : "delivery output"}
        </Text>
      ) : null}
      <RunOutputMarkdown content={output.content} />
      {output.truncated ? (
        <Text className="text-xs text-foreground-muted">
          Output shortened because it exceeds the display limit.
        </Text>
      ) : null}
    </View>
  );
}

export function RunOutputMarkdown({ content }: { readonly content: string }) {
  const { appearance, fontFamilies, monoFontFamily } = useAppearancePreferences();
  const theme = useUniwindTheme();
  const fontFamily = fontFamilies.regular;
  const boldFontFamily = fontFamilies.bold;
  const textStyle = useMemo(
    () => ({
      ...resolveNativeMarkdownTypography(appearance.baseFontSize),
      color: theme["--color-md-body"],
      strongColor: theme["--color-md-strong"],
      mutedColor: theme["--color-md-body"],
      linkColor: theme["--color-md-link"],
      inlineCodeColor: theme["--color-md-code-text"],
      codeColor: theme["--color-md-code-text"],
      codeBackgroundColor: theme["--color-md-code-bg"],
      codeBlockBackgroundColor: theme["--color-md-code-bg"],
      fileTextColor: theme["--color-md-code-text"],
      skillTextColor: theme["--color-md-code-text"],
      quoteMarkerColor: theme["--color-md-blockquote-border"],
      dividerColor: theme["--color-md-hr"],
      fontFamily,
      headingFontFamily: boldFontFamily,
      boldFontFamily,
      monoFontFamily,
    }),
    [appearance.baseFontSize, boldFontFamily, fontFamily, monoFontFamily, theme],
  );

  return (
    <SelectableMarkdownText
      markdown={content}
      textStyle={textStyle}
      onLinkPress={(href) => void tryOpenExternalUrl(href, "markdown-link")}
    />
  );
}
