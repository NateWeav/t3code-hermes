import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  describeHermesJobStatus,
  describeHermesJobSummary,
  formatHermesRunDuration,
  formatHermesTimestamp,
  HERMES_NEW_TASK_TEMPLATE,
  type HermesCronStatusTone,
} from "@t3tools/client-runtime/state/hermes-cron";
import {
  describeHermesGateway,
  describeHermesPatchesUnavailable,
  describeHermesPatchHint,
  describeHermesPatchNeed,
  HERMES_PATCH_STATE_LABELS,
  HERMES_PATCH_STATE_TONES,
  HERMES_UPDATE_DESCRIPTION,
  HERMES_UPDATE_LABEL,
  HERMES_UPDATE_PENDING_LABEL,
  shouldOfferHermesUpdate,
} from "@t3tools/client-runtime/state/hermes-patches";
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
import type { HermesCronJob, HermesCronJobId, HermesCronRun } from "@t3tools/contracts/hermesCron";
import type { HermesPatch } from "@t3tools/contracts/hermesPatches";
import {
  type HindsightBankId,
  type HindsightBankStats,
  type HindsightMemory,
  HINDSIGHT_MAX_NOTE_LENGTH,
} from "@t3tools/contracts/hindsight";
import { LegendList, type LegendListRenderItemProps } from "@legendapp/list/react-native";
import { HeaderHeightContext } from "@react-navigation/elements";
import {
  IconBell,
  IconBellOff,
  IconBrain,
  IconChevronRight,
  IconPlayerPause,
  IconPlayerPlay,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconX,
} from "@tabler/icons-react-native";
import { useCallback, useContext, useState } from "react";
import { Alert, Platform, Pressable, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { AppText as Text } from "../../components/ui/AppText";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { serverEnvironment } from "../../state/server";
import { useHermesCron } from "../../state/hermesCron";
import { useHermesMemory } from "../../state/hermesMemory";
import { useHermesPatches } from "../../state/hermesPatches";
import { useHindsightMemory } from "../../state/hindsight";
import { environmentPresentations } from "../../state/presentation";
import { EnvironmentConnectionNotice } from "../connection/EnvironmentConnectionNotice";
import { useRetryEnvironment } from "../connection/useRetryEnvironment";
import { type HermesEnvironmentOption, useHermesEnvironmentOptions } from "./hermesEnvironments";
import { HermesSettingsButton } from "./HermesSettingsButton";
import { HermesSkillsTab } from "./HermesSkillsTab";
import { HermesNativeMemorySection } from "./HermesNativeMemorySection";
import { HermesRunDelivery, RunOutputMarkdown } from "./HermesRunDelivery";

type HermesTab = "tasks" | "memory" | "patches" | "skills";

const TAB_LABELS: Record<HermesTab, string> = {
  tasks: "Tasks",
  memory: "Memory",
  patches: "Patches",
  skills: "Skills",
};

export function HermesRouteScreen() {
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  // iOS lays screens out under the native header, which would cover the pinned chips and tabs.
  const headerHeight = useContext(HeaderHeightContext) ?? insets.top + 44;
  const environments = useHermesEnvironmentOptions();
  const [selectedEnvironmentId, setSelectedEnvironmentId] = useState<EnvironmentId | null>(null);
  const [tab, setTab] = useState<HermesTab>("tasks");
  const environmentId =
    selectedEnvironmentId !== null &&
    environments.some((environment) => environment.environmentId === selectedEnvironmentId)
      ? selectedEnvironmentId
      : (environments[0]?.environmentId ?? null);

  return (
    <View
      collapsable={false}
      className="flex-1 bg-sheet"
      style={Platform.OS === "ios" ? { paddingTop: headerHeight } : undefined}
    >
      {Platform.OS === "android" ? (
        <>
          <NativeStackScreenOptions options={{ headerShown: false }} />
          <AppBar embedded title="Hermes" onBack={() => navigation.goBack()} />
        </>
      ) : null}
      {environmentId === null ? (
        <CenteredState
          title="Hermes is not available"
          description="Connect an environment with a Hermes provider instance to use Tasks, Memory, Patches, and Skills."
        />
      ) : (
        <View className="flex-1">
          <HermesHeader
            environments={environments}
            selectedEnvironmentId={environmentId}
            onSelectEnvironment={setSelectedEnvironmentId}
            tab={tab}
            onSelectTab={setTab}
          />
          <View className="flex-1" key={`${environmentId}:${tab}`}>
            {tab === "tasks" ? (
              <HermesTasksScreen environmentId={environmentId} />
            ) : tab === "memory" ? (
              <HermesMemoryScreen environmentId={environmentId} />
            ) : tab === "patches" ? (
              <HermesPatchesScreen environmentId={environmentId} />
            ) : (
              <HermesSkillsTab environmentId={environmentId} />
            )}
          </View>
        </View>
      )}
    </View>
  );
}

function HermesHeader(props: {
  readonly environments: ReadonlyArray<HermesEnvironmentOption>;
  readonly selectedEnvironmentId: EnvironmentId;
  readonly onSelectEnvironment: (environmentId: EnvironmentId) => void;
  readonly tab: HermesTab;
  readonly onSelectTab: (tab: HermesTab) => void;
}) {
  return (
    <View className="gap-3 border-b border-border px-5 pb-3 pt-3">
      {props.environments.length > 1 ? (
        <View className="flex-row flex-wrap gap-2" accessibilityRole="radiogroup">
          {props.environments.map((environment) => (
            <ChipButton
              key={environment.environmentId}
              label={environment.label}
              selected={environment.environmentId === props.selectedEnvironmentId}
              onPress={() => props.onSelectEnvironment(environment.environmentId)}
            />
          ))}
        </View>
      ) : null}

      <View className="flex-row flex-wrap rounded-[26px] bg-subtle p-1">
        {(["tasks", "memory", "patches", "skills"] as const).map((item) => {
          const selected = props.tab === item;
          return (
            <Pressable
              key={item}
              accessibilityRole="tab"
              accessibilityState={{ selected }}
              onPress={() => props.onSelectTab(item)}
              className={
                selected
                  ? "min-h-11 grow items-center justify-center rounded-full px-2 py-1 bg-card"
                  : "min-h-11 grow items-center justify-center rounded-full px-2 py-1"
              }
            >
              <Text
                className={
                  selected
                    ? "text-center text-sm font-t3-semibold text-foreground"
                    : "text-center text-sm text-foreground-muted"
                }
              >
                {TAB_LABELS[item]}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

function HermesTasksScreen({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const insets = useSafeAreaInsets();
  const iconColor = useUniwindTheme()["--color-icon"];
  const cron = useHermesCron(environmentId);
  const [expandedJobIds, setExpandedJobIds] = useState<ReadonlySet<HermesCronJobId>>(
    () => new Set(),
  );

  const toggleExpanded = useCallback((jobId: HermesCronJobId) => {
    setExpandedJobIds((current) => {
      const next = new Set(current);
      if (next.has(jobId)) next.delete(jobId);
      else next.add(jobId);
      return next;
    });
  }, []);

  const runMutation = useCallback(async (label: string, mutation: () => Promise<boolean>) => {
    if (await mutation()) return;
    Alert.alert(`${label} failed`, "The environment did not accept that change. Try again.");
  }, []);

  const renderItem = useCallback(
    ({ item }: LegendListRenderItemProps<HermesCronJob>) => (
      <TaskRow
        environmentId={environmentId}
        job={item}
        expanded={expandedJobIds.has(item.id)}
        pending={cron.pendingJobIds.has(item.id)}
        allowed={cron.allowed}
        onToggleExpanded={() => toggleExpanded(item.id)}
        onSetEnabled={(enabled) =>
          runMutation(enabled ? "Resume" : "Pause", () => cron.setEnabled(item.id, enabled))
        }
        onSetMuted={(muted) =>
          runMutation(muted ? "Mute" : "Unmute", () => cron.setMuted(item.id, muted))
        }
      />
    ),
    [cron, environmentId, expandedJobIds, runMutation, toggleExpanded],
  );

  const empty =
    cron.error !== null ? (
      <CenteredState
        title="Hermes tasks are unavailable"
        description={cron.error}
        actionLabel="Try again"
        onAction={cron.refresh}
      />
    ) : cron.isPending ? (
      <CenteredState title="Loading tasks" description="Reading Hermes's scheduled work…" />
    ) : cron.emptyState !== null ? (
      <CenteredState title={cron.emptyState.title} description={cron.emptyState.description}>
        {cron.emptyState.opensHermesSettings ? (
          <HermesSettingsButton environmentId={environmentId} />
        ) : null}
      </CenteredState>
    ) : null;

  return (
    // oxlint-disable-next-line t3code/require-registered-list-scroll -- Hermes pins its tabs above this list under a solid header (SettingsHermes), so there is no header scroll edge to register with.
    <LegendList
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{
        paddingBottom: Math.max(insets.bottom, 18) + 18,
        paddingHorizontal: 16,
        paddingTop: 12,
      }}
      data={cron.jobs}
      estimatedItemSize={124}
      // Rows read expansion and pending state through renderItem, but LegendList only
      // re-renders mounted rows when data or extraData changes.
      extraData={renderItem}
      keyExtractor={(job) => job.id}
      ListEmptyComponent={empty}
      ListHeaderComponent={
        cron.runHistoryUnavailable ? (
          <NoticeText text="Run history is unavailable, so only the latest outcome is shown." />
        ) : null
      }
      ListFooterComponent={
        <View className="mt-2 gap-2 border-t border-border py-4">
          <ActionButton
            label="New task…"
            icon={<IconPlus size={18} color={String(iconColor)} />}
            onPress={() => {
              copyTextWithHaptic(HERMES_NEW_TASK_TEMPLATE, { target: "new task template" });
              Alert.alert(
                "Template copied",
                "Open a Hermes chat and paste it into the composer to describe the schedule you want.",
              );
            }}
          />
          <Text className="px-1 text-sm text-foreground-muted">
            Tasks are written by Hermes itself. Describe the schedule you want in chat.
          </Text>
        </View>
      }
      renderItem={renderItem}
      showsVerticalScrollIndicator={false}
    />
  );
}

function TaskRow(props: {
  readonly environmentId: EnvironmentId;
  readonly job: HermesCronJob;
  readonly expanded: boolean;
  readonly pending: boolean;
  readonly allowed: ReturnType<typeof useHermesCron>["allowed"];
  readonly onToggleExpanded: () => void;
  readonly onSetEnabled: (enabled: boolean) => void;
  readonly onSetMuted: (muted: boolean) => void;
}) {
  const iconColor = useUniwindTheme()["--color-icon"];
  const mutedColor = useUniwindTheme()["--color-icon-muted"];
  const status = describeHermesJobStatus(props.job);
  return (
    <View className="mb-3 overflow-hidden rounded-[20px] border border-border bg-card">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: props.expanded }}
        onPress={props.onToggleExpanded}
        className="min-h-16 flex-row items-center gap-3 px-4 py-3"
      >
        {/* Rotate a wrapper: react-native-svg applies a root `style.transform` to the drawing
            around its origin, which moves the chevron out of its box on iOS. */}
        <View className={props.expanded ? "rotate-90" : undefined}>
          <IconChevronRight color={String(mutedColor)} size={18} />
        </View>
        <View className="min-w-0 flex-1 gap-0.5">
          <Text
            className="text-base font-t3-semibold text-foreground"
            numberOfLines={props.expanded ? undefined : 1}
          >
            {props.job.name}
          </Text>
          <Text className="text-sm text-foreground-muted" numberOfLines={2}>
            {describeHermesJobSummary(props.job)}
          </Text>
        </View>
        <StatusChip tone={status.tone} label={status.label} />
      </Pressable>

      <View className="flex-row flex-wrap border-t border-border-subtle px-2 py-1">
        <CompactAction
          disabled={props.pending || !props.allowed.setEnabled}
          label={props.job.enabled ? "Pause" : "Resume"}
          icon={
            props.job.enabled ? (
              <IconPlayerPause size={18} color={String(iconColor)} />
            ) : (
              <IconPlayerPlay size={18} color={String(iconColor)} />
            )
          }
          onPress={() => props.onSetEnabled(!props.job.enabled)}
        />
        <CompactAction
          disabled={props.pending || !props.allowed.setMuted}
          label={props.job.muted ? "Unmute" : "Mute"}
          icon={
            props.job.muted ? (
              <IconBellOff size={18} color={String(iconColor)} />
            ) : (
              <IconBell size={18} color={String(iconColor)} />
            )
          }
          onPress={() => props.onSetMuted(!props.job.muted)}
        />
      </View>

      {props.expanded ? (
        <View className="gap-2 border-t border-border-subtle px-4 py-3">
          {props.job.deliver.length > 0 ? (
            <Text className="text-sm text-foreground-muted">
              Delivers to {props.job.deliver.join(", ")}
            </Text>
          ) : null}
          {props.job.lastError === null ? null : (
            <Text className="font-mono text-xs text-danger-foreground">{props.job.lastError}</Text>
          )}
          {props.job.runs.length === 0 ? (
            <Text className="text-sm text-foreground-muted">No recorded runs yet.</Text>
          ) : (
            props.job.runs.map((run) => (
              <RunRow key={run.id} environmentId={props.environmentId} run={run} />
            ))
          )}
        </View>
      ) : null}
    </View>
  );
}

function RunRow({
  environmentId,
  run,
}: {
  readonly environmentId: EnvironmentId;
  readonly run: HermesCronRun;
}) {
  const when = formatHermesTimestamp(run.finishedAt ?? run.startedAt ?? run.claimedAt);
  const duration = formatHermesRunDuration(run.durationMs);
  return (
    <View className="gap-1 border-t border-border-subtle pt-2">
      <View className="flex-row flex-wrap items-center gap-x-2">
        <Text
          className={
            run.status === "failed"
              ? "text-sm font-t3-semibold text-danger-foreground"
              : "text-sm font-t3-semibold text-foreground-muted"
          }
        >
          {run.status}
        </Text>
        {when === null ? null : <Text className="text-xs text-foreground-muted">{when}</Text>}
        {duration === null ? null : (
          <Text className="text-xs text-foreground-muted">· {duration}</Text>
        )}
      </View>
      {run.error === null ? null : (
        <Text className="font-mono text-xs text-danger-foreground" numberOfLines={4}>
          {run.error}
        </Text>
      )}
      <HermesRunDelivery environmentId={environmentId} run={run} />
    </View>
  );
}

function StatusChip(props: { readonly tone: HermesCronStatusTone; readonly label: string }) {
  const className: Record<HermesCronStatusTone, string> = {
    ok: "bg-emerald-500/10 text-emerald-500",
    failed: "bg-danger text-danger-foreground",
    paused: "bg-amber-500/10 text-amber-500",
    idle: "bg-subtle text-foreground-muted",
  };
  return (
    <View className={`rounded-full px-2.5 py-1 ${className[props.tone]}`}>
      <Text className={`text-xs font-t3-semibold ${className[props.tone]}`}>{props.label}</Text>
    </View>
  );
}

function HermesPatchesScreen({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const insets = useSafeAreaInsets();
  const iconColor = useUniwindTheme()["--color-icon"];
  const patches = useHermesPatches(environmentId);
  const snapshot = patches.snapshot;

  const change = async (patch: HermesPatch, direction: "apply" | "remove") => {
    const failure = await patches.change(patch.id, direction);
    if (failure !== null) {
      Alert.alert(direction === "apply" ? "Patch not applied" : "Patch not removed", failure);
    }
  };

  const applyAll = async () => {
    const failure = await patches.applyAll();
    if (failure !== null) Alert.alert("Patch not applied", failure);
  };

  const updateHermes = async () => {
    const failure = await patches.updateHermes();
    if (failure !== null) Alert.alert("Hermes not updated", failure);
  };
  const updateLabel = patches.updating ? HERMES_UPDATE_PENDING_LABEL : HERMES_UPDATE_LABEL;

  if (patches.isPending) {
    return <CenteredState title="Loading patches" description="Reading the Hermes checkout…" />;
  }
  if (snapshot === null) {
    return (
      <CenteredState
        title="Patches are unavailable"
        description={patches.error ?? "The environment did not answer."}
        actionLabel="Try again"
        onAction={patches.refresh}
      />
    );
  }
  const unavailable = describeHermesPatchesUnavailable(snapshot);
  if (unavailable !== null) {
    return <CenteredState title={unavailable.title} description={unavailable.description} />;
  }
  const gateway = describeHermesGateway(snapshot.gateway, snapshot.gatewayRestartFailure);
  const restartGateway = async () => {
    const failure = await patches.restartGateway();
    if (failure !== null) Alert.alert("Gateway not restarted", failure);
  };

  return (
    <ScreenScrollView
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="gap-3 px-4 pt-3"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      showsVerticalScrollIndicator={false}
    >
      {snapshot.patches.length === 0 ? null : (
        <ActionButton
          label={patches.applyingAll ? "Applying…" : "Apply all"}
          disabled={
            patches.busy ||
            !patches.allowed.apply ||
            !snapshot.patches.some((patch) => patch.state === "notApplied")
          }
          onPress={() => void applyAll()}
        />
      )}
      {shouldOfferHermesUpdate(snapshot) || patches.updating ? (
        <View className="gap-2">
          <NoticeText text={patches.updateProgress ?? HERMES_UPDATE_DESCRIPTION} />
          <ActionButton
            label={updateLabel}
            disabled={patches.busy || !patches.allowed.updateHermes}
            onPress={() => void updateHermes()}
          />
        </View>
      ) : null}
      {patches.updateSummary === null ? null : <NoticeText text={patches.updateSummary} />}
      {gateway !== null ? (
        <View className="gap-2 rounded-[20px] border border-border bg-card p-4">
          <Text className="text-sm text-foreground-muted">{gateway.text}</Text>
          {gateway.restart ? (
            <ActionButton
              label={patches.requestingRestart ? "Restarting…" : "Restart gateway"}
              disabled={
                patches.requestingRestart || patches.busy || !patches.allowed.restartGateway
              }
              onPress={() => void restartGateway()}
            />
          ) : null}
        </View>
      ) : null}
      {snapshot.patches.length === 0 ? (
        <NoticeText text="This T3 Code release carries no Hermes patches." />
      ) : (
        snapshot.patches.map((patch) => {
          const busy = patches.changingPatchId === patch.id;
          const disabled = patches.busy;
          return (
            <View key={patch.id} className="gap-2 rounded-[20px] border border-border bg-card p-4">
              <View className="flex-row items-center gap-2">
                <Text className="min-w-0 flex-1 text-base font-t3-semibold text-foreground">
                  {patch.title}
                </Text>
                <StatusChip
                  tone={HERMES_PATCH_STATE_TONES[patch.state]}
                  label={HERMES_PATCH_STATE_LABELS[patch.state]}
                />
              </View>
              <Text className="text-sm text-foreground-muted">
                {describeHermesPatchNeed(patch)}
              </Text>
              <Text className="text-xs text-foreground-muted">
                {describeHermesPatchHint(patch)}
              </Text>
              {patch.state === "notApplied" ? (
                <ActionButton
                  label={busy ? "Applying…" : "Apply"}
                  disabled={disabled || !patches.allowed.apply}
                  onPress={() => void change(patch, "apply")}
                />
              ) : patch.state === "applied" ? (
                <ActionButton
                  label={busy ? "Removing…" : "Remove"}
                  disabled={disabled || !patches.allowed.remove}
                  onPress={() => void change(patch, "remove")}
                />
              ) : patch.reason === "hermesTooOld" && snapshot.canUpdateHermes === true ? (
                <ActionButton
                  label={updateLabel}
                  disabled={disabled || !patches.allowed.updateHermes}
                  onPress={() => void updateHermes()}
                />
              ) : null}
            </View>
          );
        })
      )}
      <Text className="px-1 text-xs text-foreground-muted" selectable>
        Hermes checkout: {snapshot.checkoutPath}
      </Text>
      <ActionButton
        label="Check again"
        icon={<IconRefresh size={18} color={String(iconColor)} />}
        disabled={patches.updating}
        onPress={patches.refresh}
      />
    </ScreenScrollView>
  );
}

function HermesMemoryScreen({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const retryEnvironment = useRetryEnvironment();
  const files = useHermesMemory(environmentId);
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const iconColor = useUniwindTheme()["--color-icon"];
  const memory = useHindsightMemory(environmentId);
  const enabled =
    useAtomValue(serverEnvironment.settingsValueAtom(environmentId))?.integrations.hindsight
      .enabled ?? true;
  const [draft, setDraft] = useState("");
  const [retainOpen, setRetainOpen] = useState(false);
  const [retainText, setRetainText] = useState("");
  const unavailable = describeHindsightUnavailable(memory.status, { enabled });

  const submitRecall = useCallback(() => memory.submitQuery(draft), [draft, memory]);
  const clearRecall = useCallback(() => {
    setDraft("");
    memory.submitQuery("");
  }, [memory]);
  const retain = useCallback(async () => {
    const itemsCount = await memory.retain(retainText);
    if (itemsCount === null) {
      Alert.alert("Note not saved", "Hindsight did not accept the note.");
      return;
    }
    Alert.alert("Note saved", describeHindsightRetainResult(itemsCount));
    setRetainText("");
    setRetainOpen(false);
  }, [memory, retainText]);
  const reflect = useCallback(async () => {
    if (!(await memory.reflect())) {
      Alert.alert("Reflection failed", "Hindsight could not complete the reflection.");
      return;
    }
    Alert.alert("Reflection ready", "The result is shown above the memory list.");
  }, [memory]);

  const offline =
    presentation === null || presentation.connection.phase === "connected" ? null : (
      <EnvironmentConnectionNotice
        environmentLabel={presentation.entry.target.label}
        connection={presentation.connection}
        resource="hermes"
        onRetry={() => void retryEnvironment(environmentId)}
      />
    );
  if (offline !== null && files.snapshot === null) return offline;

  const hindsightAvailable = offline === null && unavailable === null && memory.error === null;

  const emptyState = describeHindsightEmptyList(memory.submittedQuery);
  // The search box goes away with a failed recall, so the failure offers the way back to browsing.
  const clearSearch =
    memory.submittedQuery === "" ? null : (
      <ActionButton label="Clear search" onPress={clearRecall} />
    );
  return (
    // oxlint-disable-next-line t3code/require-registered-list-scroll -- Hermes pins its tabs above this list under a solid header (SettingsHermes), so there is no header scroll edge to register with.
    <LegendList
      className="flex-1"
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{
        paddingBottom: Math.max(insets.bottom, 18) + 18,
        paddingHorizontal: 16,
        paddingTop: 12,
      }}
      data={hindsightAvailable ? memory.memories : []}
      estimatedItemSize={130}
      keyExtractor={(item) => `${item.pathway}:${item.id}`}
      keyboardDismissMode="on-drag"
      keyboardShouldPersistTaps="handled"
      ListHeaderComponent={
        <>
          <HermesNativeMemorySection memory={files} offline={offline !== null} />
          <Text
            accessibilityRole="header"
            className="mb-3 text-base font-t3-semibold text-foreground"
          >
            Hindsight
          </Text>
          {hindsightAvailable ? (
            <MemoryHeader
              banks={memory.banks}
              bank={memory.bank}
              onSelectBank={memory.selectBank}
              pathway={memory.pathway}
              onSelectPathway={memory.selectPathway}
              draft={draft}
              submittedQuery={memory.submittedQuery}
              onChangeDraft={setDraft}
              onSubmit={submitRecall}
              onClear={clearRecall}
              reflection={memory.reflection}
              onDismissReflection={memory.dismissReflection}
              stats={memory.stats}
              isStatsPending={memory.isStatsPending}
            />
          ) : null}
        </>
      }
      ListEmptyComponent={
        offline ??
        (memory.status?.availability === "notConfigured" ? (
          <View className="gap-2">
            <Text className="text-sm leading-5 text-foreground-muted">
              Hindsight is optional and adds searchable, long-term recall. Configure it in Memory
              settings to use it alongside native Hermes memory.
            </Text>
            <ActionButton
              label="Memory settings"
              icon={<IconSettings size={18} color={String(iconColor)} />}
              onPress={() => navigation.navigate("SettingsEnvironmentDetail", { environmentId })}
            />
          </View>
        ) : unavailable !== null ? (
          <CenteredState
            title={unavailable.title}
            description={unavailable.description}
            actionLabel="Try again"
            onAction={memory.retry}
          >
            {clearSearch}
          </CenteredState>
        ) : memory.error !== null ? (
          <CenteredState
            title="Hindsight is unavailable"
            description={memory.error}
            actionLabel="Try again"
            onAction={memory.retry}
          >
            {clearSearch}
          </CenteredState>
        ) : memory.isPending ? (
          <CenteredState
            title="Loading Hindsight"
            description="Reading the selected Hindsight bank…"
          />
        ) : (
          <CenteredState title={emptyState.title} description={emptyState.description} />
        ))
      }
      ListFooterComponent={
        hindsightAvailable ? (
          <MemoryFooter
            bankAvailable={memory.bank !== null}
            allowed={memory.allowed}
            hasMore={memory.hasMore}
            memoryCount={memory.memories.length}
            retainOpen={retainOpen}
            retainText={retainText}
            isRetaining={memory.isRetaining}
            isReflecting={memory.isReflecting}
            onChangeRetainText={setRetainText}
            onOpenRetain={() => setRetainOpen(true)}
            onCancelRetain={() => {
              setRetainText("");
              setRetainOpen(false);
            }}
            onRetain={() => void retain()}
            onReflect={() => void reflect()}
          />
        ) : null
      }
      renderItem={({ item }: LegendListRenderItemProps<HindsightMemory>) => (
        <MemoryRow memory={item} />
      )}
      showsVerticalScrollIndicator={false}
    />
  );
}

function MemoryHeader(props: {
  readonly banks: ReadonlyArray<{ readonly id: HindsightBankId; readonly name: string | null }>;
  readonly bank: HindsightBankId | null;
  readonly onSelectBank: (bank: HindsightBankId) => void;
  readonly pathway: (typeof HINDSIGHT_PATHWAY_FILTERS)[number]["value"];
  readonly onSelectPathway: (pathway: (typeof HINDSIGHT_PATHWAY_FILTERS)[number]["value"]) => void;
  readonly draft: string;
  readonly submittedQuery: string;
  readonly onChangeDraft: (value: string) => void;
  readonly onSubmit: () => void;
  readonly onClear: () => void;
  readonly reflection: string | null;
  readonly onDismissReflection: () => void;
  readonly stats: HindsightBankStats | null;
  readonly isStatsPending: boolean;
}) {
  const iconColor = useUniwindTheme()["--color-icon"];
  const placeholderColor = useUniwindTheme()["--color-foreground-muted"];
  return (
    <View className="mb-3 gap-3">
      <MemoryStatsStrip isPending={props.isStatsPending} stats={props.stats} />

      <View className="flex-row items-center gap-2">
        <TextInput
          accessibilityLabel="Search memories"
          className="h-11 min-w-0 flex-1 rounded-[16px] border border-border bg-card px-4 text-base text-foreground"
          onChangeText={props.onChangeDraft}
          onSubmitEditing={props.onSubmit}
          placeholder="Recall something…"
          placeholderTextColor={String(placeholderColor)}
          returnKeyType="search"
          value={props.draft}
        />
        <Pressable
          accessibilityLabel="Recall memories"
          accessibilityRole="button"
          onPress={props.onSubmit}
          className="size-11 items-center justify-center rounded-full bg-primary"
        >
          <IconSearch size={19} color="white" />
        </Pressable>
        {props.submittedQuery.length > 0 ? (
          <Pressable
            accessibilityLabel="Clear search"
            accessibilityRole="button"
            onPress={props.onClear}
            className="size-11 items-center justify-center rounded-full bg-subtle"
          >
            <IconX size={19} color={String(iconColor)} />
          </Pressable>
        ) : null}
      </View>

      <View className="flex-row flex-wrap gap-2">
        {HINDSIGHT_PATHWAY_FILTERS.map((filter) => (
          <ChipButton
            key={filter.value}
            label={filter.label}
            selected={props.pathway === filter.value}
            onPress={() => props.onSelectPathway(filter.value)}
          />
        ))}
      </View>

      {props.banks.length > 1 ? (
        <View className="gap-2">
          <Text className="text-xs font-t3-semibold uppercase tracking-wide text-foreground-muted">
            Memory bank
          </Text>
          <View className="flex-row flex-wrap gap-2">
            {props.banks.map((bank) => (
              <ChipButton
                key={bank.id}
                label={bank.name ?? bank.id}
                selected={bank.id === props.bank}
                onPress={() => props.onSelectBank(bank.id)}
              />
            ))}
          </View>
        </View>
      ) : null}

      {props.reflection === null ? null : (
        <View className="flex-row items-start gap-2 rounded-[18px] border border-border bg-subtle p-4">
          <View className="min-w-0 flex-1">
            <RunOutputMarkdown content={props.reflection} />
          </View>
          <Pressable
            accessibilityLabel="Dismiss reflection"
            accessibilityRole="button"
            onPress={props.onDismissReflection}
            className="size-11 items-center justify-center rounded-full"
          >
            <IconX size={18} color={String(iconColor)} />
          </Pressable>
        </View>
      )}
    </View>
  );
}

/**
 * How big the bank is, in one line above the search box.
 *
 * Same words as the web panel, and the same honesty: nothing at all when the
 * counts could not be read (the memories underneath are still fine), and a
 * neutral line rather than zeroes until they land.
 */
function MemoryStatsStrip(props: {
  readonly isPending: boolean;
  readonly stats: HindsightBankStats | null;
}) {
  if (props.stats === null) {
    return props.isPending ? (
      <Text className="text-xs text-foreground-muted">{HINDSIGHT_STATS_PENDING_LABEL}</Text>
    ) : null;
  }

  const summary = describeHindsightStats(props.stats);
  return (
    <View className="gap-1">
      <Text className="text-xs font-t3-semibold text-foreground">{summary.counts.join(" · ")}</Text>
      {summary.breakdown.length === 0 ? null : (
        <Text className="text-xs text-foreground-muted">{summary.breakdown.join(" · ")}</Text>
      )}
      {summary.operations.length === 0 ? null : (
        <Text className="text-xs text-amber-500">{summary.operations.join(" · ")}</Text>
      )}
    </View>
  );
}

function MemoryRow({ memory }: { readonly memory: HindsightMemory }) {
  const when = formatHindsightMemoryAge(memory.rememberedAt);
  return (
    <View className="mb-3 gap-2 rounded-[20px] border border-border bg-card p-4">
      <View className="flex-row flex-wrap items-center gap-2">
        <View className="rounded-full bg-subtle px-2.5 py-1">
          <Text className="text-xs font-t3-semibold text-foreground-muted">
            {HINDSIGHT_PATHWAY_LABELS[memory.pathway]}
          </Text>
        </View>
        {when === null ? null : <Text className="text-xs text-foreground-muted">{when}</Text>}
        {memory.confidence === null ? null : (
          <Text className="text-xs text-foreground-muted">
            {Math.round(memory.confidence * 100)}% match
          </Text>
        )}
      </View>
      {memory.title === null ? null : (
        <Text className="text-base font-t3-semibold text-foreground">{memory.title}</Text>
      )}
      <Text className="text-base leading-6 text-foreground" selectable>
        {memory.text}
      </Text>
      {memory.context === null || memory.context.length === 0 ? null : (
        <Text className="text-sm text-foreground-muted">{memory.context}</Text>
      )}
      {memory.entities.length === 0 ? null : (
        <Text className="text-xs text-foreground-muted" numberOfLines={2}>
          {memory.entities.join(" · ")}
        </Text>
      )}
    </View>
  );
}

function MemoryFooter(props: {
  readonly bankAvailable: boolean;
  readonly allowed: ReturnType<typeof useHindsightMemory>["allowed"];
  readonly hasMore: boolean;
  readonly memoryCount: number;
  readonly retainOpen: boolean;
  readonly retainText: string;
  readonly isRetaining: boolean;
  readonly isReflecting: boolean;
  readonly onChangeRetainText: (value: string) => void;
  readonly onOpenRetain: () => void;
  readonly onCancelRetain: () => void;
  readonly onRetain: () => void;
  readonly onReflect: () => void;
}) {
  const iconColor = useUniwindTheme()["--color-icon"];
  const placeholderColor = useUniwindTheme()["--color-foreground-muted"];
  return (
    <View className="gap-3 border-t border-border py-4">
      {props.hasMore ? (
        <NoticeText
          text={`Showing the most recent ${props.memoryCount}. Narrow it with a search or a filter.`}
        />
      ) : null}
      {props.retainOpen ? (
        <View className="gap-2 rounded-[20px] border border-border bg-card p-3">
          <TextInput
            accessibilityLabel="Note to remember"
            className="min-h-24 rounded-[16px] bg-subtle px-4 py-3 text-base text-foreground"
            maxLength={HINDSIGHT_MAX_NOTE_LENGTH}
            multiline
            onChangeText={props.onChangeRetainText}
            placeholder="Something worth remembering…"
            placeholderTextColor={String(placeholderColor)}
            textAlignVertical="top"
            value={props.retainText}
          />
          <View className="flex-row gap-2">
            <ActionButton
              disabled={
                props.isRetaining || props.retainText.trim().length === 0 || !props.allowed.retain
              }
              label={props.isRetaining ? "Saving…" : "Save note"}
              onPress={props.onRetain}
            />
            <ActionButton label="Cancel" onPress={props.onCancelRetain} />
          </View>
        </View>
      ) : (
        <View className="flex-row flex-wrap gap-2">
          <ActionButton
            disabled={!props.bankAvailable || !props.allowed.retain}
            label="Retain a note…"
            icon={<IconPlus size={18} color={String(iconColor)} />}
            onPress={props.onOpenRetain}
          />
          <ActionButton
            disabled={!props.bankAvailable || props.isReflecting || !props.allowed.reflect}
            label={props.isReflecting ? "Reflecting…" : "Reflect now"}
            icon={<IconBrain size={18} color={String(iconColor)} />}
            onPress={props.onReflect}
          />
        </View>
      )}
    </View>
  );
}

function ChipButton(props: {
  readonly label: string;
  readonly selected: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ selected: props.selected }}
      onPress={props.onPress}
      className={
        props.selected
          ? "min-h-11 justify-center rounded-full bg-subtle-strong px-4"
          : "min-h-11 justify-center rounded-full bg-subtle px-4"
      }
    >
      <Text
        className={
          props.selected
            ? "text-sm font-t3-semibold text-foreground"
            : "text-sm text-foreground-muted"
        }
        numberOfLines={1}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

function ActionButton(props: {
  readonly label: string;
  readonly icon?: React.ReactNode;
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={props.disabled}
      onPress={props.onPress}
      className={
        props.disabled
          ? "min-h-11 flex-row items-center justify-center gap-2 rounded-full bg-subtle px-4 opacity-50"
          : "min-h-11 flex-row items-center justify-center gap-2 rounded-full bg-subtle px-4"
      }
    >
      {props.icon}
      <Text className="text-sm font-t3-semibold text-foreground">{props.label}</Text>
    </Pressable>
  );
}

function CompactAction(props: {
  readonly label: string;
  readonly icon: React.ReactNode;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={props.disabled}
      onPress={props.onPress}
      className={
        props.disabled
          ? "min-h-11 grow flex-row items-center justify-center gap-2 rounded-full px-2 py-1 opacity-50"
          : "min-h-11 grow flex-row items-center justify-center gap-2 rounded-full px-2 py-1"
      }
    >
      {props.icon}
      <Text className="shrink text-center text-sm font-t3-medium text-foreground">
        {props.label}
      </Text>
    </Pressable>
  );
}

function NoticeText({ text }: { readonly text: string }) {
  return (
    <Text className="mb-3 rounded-[16px] bg-subtle px-4 py-3 text-sm text-foreground-muted">
      {text}
    </Text>
  );
}

function CenteredState(props: {
  readonly title: string;
  readonly description: string;
  readonly actionLabel?: string | undefined;
  readonly onAction?: (() => void) | undefined;
  /** Extra actions, shown before the retry. */
  readonly children?: React.ReactNode;
}) {
  const iconColor = useUniwindTheme()["--color-icon"];
  return (
    <View className="flex-1 items-center justify-center gap-3 px-8 py-16">
      <Text className="text-center text-lg font-t3-semibold text-foreground">{props.title}</Text>
      <Text className="text-center text-sm leading-5 text-foreground-muted">
        {props.description}
      </Text>
      {props.children}
      {props.actionLabel && props.onAction ? (
        <ActionButton
          label={props.actionLabel}
          icon={<IconRefresh size={18} color={String(iconColor)} />}
          onPress={props.onAction}
        />
      ) : null}
    </View>
  );
}
