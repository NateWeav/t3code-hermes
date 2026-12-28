import {
  describeHermesJobStatus,
  describeHermesJobSummary,
  describeHermesRunDelivery,
  formatHermesRunDuration,
  formatHermesTimestamp,
  HERMES_NEW_TASK_TEMPLATE,
} from "@t3tools/client-runtime/state/hermes-cron";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  HermesCronJob,
  HermesCronJobId,
  HermesCronRun,
  HermesCronRunOutput,
} from "@t3tools/contracts/hermesCron";
import { msg } from "gt-i18n";
import { memo, useEffect, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useHermesCron } from "../../state/hermes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, copyText } from "../../ui/uikit.ts";
import { ListMessage, TextButton } from "../forge/ForgeUI.tsx";
import { Markdown } from "../markdown/Markdown.tsx";
import { ActionRow, Note, SettingsPage } from "../settings/controls.tsx";
import {
  DisclosureButton,
  HermesCard,
  type HermesTabProps,
  ToneChip,
  useOpenIds,
} from "./parts.tsx";

const NO_OPEN_RUNS: ReadonlySet<string> = new Set();

type ChangeTask = (label: string, change: Promise<boolean>) => void;

const changeTask: ChangeTask = (label, change) =>
  void change.then((accepted) => {
    if (accepted) return;
    alert(`${label} failed`, "The environment did not accept that change. Try again.");
  });

export function HermesTasksTab({ environmentId, offline }: HermesTabProps) {
  const m = useMessages();
  const { page, error, store } = useHermesCron(environmentId);
  const [openJobs, toggleJob] = useOpenIds<HermesCronJobId>();
  const [openRuns, toggleRun] = useOpenIds<string>();
  const { jobs, emptyState } = page;
  if (offline !== null && jobs.length === 0) {
    return (
      <>
        <NavigationBar itemStyle="standard" />
        {offline}
      </>
    );
  }
  return (
    <>
      <NavigationBar itemStyle="standard" />
      <SettingsPage lazy gap={12}>
        {page.runHistoryUnavailable ? (
          <Note key="history">
            Run history is unavailable, so only the latest outcome is shown.
          </Note>
        ) : null}
        {error !== null ? (
          <ListMessage
            key="error"
            icon="exclamationmark.triangle"
            title="Hermes tasks are unavailable"
            detail={error}
            actionLabel={m(msg("Try again"))}
            onAction={store.refresh}
          />
        ) : page.isPending ? (
          <ListMessage
            key="loading"
            icon="clock"
            title="Loading tasks"
            detail="Reading Hermes's scheduled work…"
          />
        ) : emptyState !== null ? (
          <ListMessage
            key="empty"
            icon="clock"
            title={emptyState.title}
            detail={emptyState.description}
          />
        ) : null}
        {jobs.map((job) => {
          const expanded = openJobs.has(job.id);
          return (
            <TaskCard
              key={job.id}
              environmentId={environmentId}
              job={job}
              expanded={expanded}
              pending={page.pendingJobIds.has(job.id)}
              openRuns={expanded ? openRuns : NO_OPEN_RUNS}
              onToggle={toggleJob}
              onToggleRun={toggleRun}
              setEnabled={store.setEnabled}
              setMuted={store.setMuted}
            />
          );
        })}
        <GroupedSection
          key="new"
          footer="Tasks are written by Hermes itself. Describe the schedule you want in chat."
        >
          <ActionRow
            icon="plus"
            title="New task…"
            onPress={() => {
              copyText(HERMES_NEW_TASK_TEMPLATE);
              alert(
                "Template copied",
                "Open a Hermes chat and paste it into the composer to describe the schedule you want.",
              );
            }}
          />
        </GroupedSection>
      </SettingsPage>
    </>
  );
}

const TaskCard = memo(function TaskCard(props: {
  readonly environmentId: EnvironmentId;
  readonly job: HermesCronJob;
  readonly expanded: boolean;
  readonly pending: boolean;
  readonly openRuns: ReadonlySet<string>;
  readonly onToggle: (id: HermesCronJobId) => void;
  readonly onToggleRun: (id: string) => void;
  readonly setEnabled: (id: HermesCronJobId, enabled: boolean) => Promise<boolean>;
  readonly setMuted: (id: HermesCronJobId, muted: boolean) => Promise<boolean>;
}) {
  const theme = useTheme();
  const { job, expanded } = props;
  const status = describeHermesJobStatus(job);
  return (
    <HermesCard>
      <Pressable
        onPress={() => props.onToggle(job.id)}
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          minHeight: 64,
          paddingLeft: 16,
          paddingRight: 16,
          paddingTop: 12,
          paddingBottom: 12,
        }}
      >
        <Icon
          name={expanded ? "chevron.down" : "chevron.right"}
          size={14}
          color={theme.iconMuted}
        />
        <View layout={{ flex: 1, gap: 2 }}>
          <Text fontSize={17} fontWeight="semibold" color={theme.foreground} numberOfLines={1}>
            {job.name}
          </Text>
          <Text fontSize={14} color={theme.muted} numberOfLines={2}>
            {describeHermesJobSummary(job)}
          </Text>
        </View>
        <ToneChip tone={status.tone} label={status.label} />
      </Pressable>
      <View layout={{ height: 1 }} style={{ background: theme.separator }} />
      <View layout={{ flexDirection: "row" }}>
        <TaskAction
          icon={job.enabled ? "pause" : "play"}
          label={job.enabled ? "Pause" : "Resume"}
          disabled={props.pending}
          onPress={() =>
            changeTask(job.enabled ? "Pause" : "Resume", props.setEnabled(job.id, !job.enabled))
          }
        />
        <TaskAction
          icon={job.muted ? "bell.slash" : "bell"}
          label={job.muted ? "Unmute" : "Mute"}
          disabled={props.pending}
          onPress={() =>
            changeTask(job.muted ? "Unmute" : "Mute", props.setMuted(job.id, !job.muted))
          }
        />
      </View>
      {expanded ? (
        <>
          <View layout={{ height: 1 }} style={{ background: theme.separator }} />
          <View layout={{ gap: 10, padding: 16 }}>
            {job.deliver.length === 0 ? null : (
              <Text fontSize={14} color={theme.muted} numberOfLines={0}>
                {`Delivers to ${job.deliver.join(", ")}`}
              </Text>
            )}
            {job.lastError === null ? null : (
              <Text fontSize={13} color={theme.danger} numberOfLines={0}>
                {job.lastError}
              </Text>
            )}
            {job.runs.length === 0 ? (
              <Text fontSize={14} color={theme.muted}>
                No recorded runs yet.
              </Text>
            ) : (
              job.runs.map((run) => (
                <RunRow
                  key={run.id}
                  environmentId={props.environmentId}
                  run={run}
                  open={props.openRuns.has(run.id)}
                  onToggle={() => props.onToggleRun(run.id)}
                />
              ))
            )}
          </View>
        </>
      ) : null}
    </HermesCard>
  );
});

function TaskAction(props: {
  readonly icon: string;
  readonly label: string;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      disabled={props.disabled}
      layout={{
        flex: 1,
        height: 44,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 8,
      }}
      style={{ opacity: props.disabled ? 0.5 : 1 }}
    >
      <Icon name={props.icon} size={16} color={theme.icon} />
      <Text fontSize={15} fontWeight="medium" color={theme.foreground}>
        {props.label}
      </Text>
    </Pressable>
  );
}

function RunRow(props: {
  readonly environmentId: EnvironmentId;
  readonly run: HermesCronRun;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  const theme = useTheme();
  const { run, open } = props;
  const { delivery } = run;
  const summary = describeHermesRunDelivery(run);
  const when = formatHermesTimestamp(run.finishedAt ?? run.startedAt ?? run.claimedAt);
  const duration = formatHermesRunDuration(run.durationMs);
  return (
    <View layout={{ gap: 4 }}>
      <View layout={{ height: 1, marginBottom: 6 }} style={{ background: theme.separator }} />
      <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <Text
          fontSize={14}
          fontWeight="semibold"
          color={run.status === "failed" ? theme.danger : theme.muted}
        >
          {run.status}
        </Text>
        <Text fontSize={13} color={theme.muted}>
          {[when, duration].filter((part) => part !== null).join(" · ")}
        </Text>
      </View>
      {run.error === null ? null : (
        <Text fontSize={13} color={theme.danger} numberOfLines={4}>
          {run.error}
        </Text>
      )}
      {delivery === undefined ? null : (
        <>
          <Text fontSize={13} color={summary.failed ? theme.danger : theme.muted}>
            {`Delivery: ${summary.status}`}
          </Text>
          {delivery.targets.length === 0 ? null : (
            <Text fontSize={13} color={theme.muted} numberOfLines={0}>
              {`Targets: ${delivery.targets.join(", ")}`}
            </Text>
          )}
          {delivery.error ? (
            <Text fontSize={13} color={theme.danger} numberOfLines={0}>
              {delivery.error}
            </Text>
          ) : null}
          {!open && delivery.preview ? (
            <Text fontSize={14} color={theme.foreground} numberOfLines={3}>
              {delivery.preview}
            </Text>
          ) : null}
          {!open && delivery.truncated ? (
            <Text fontSize={13} color={theme.muted}>
              Preview shortened.
            </Text>
          ) : null}
        </>
      )}
      {summary.outputAvailable ? (
        <>
          <DisclosureButton
            label={open ? "Hide output" : "Show output"}
            expanded={open}
            onPress={props.onToggle}
          />
          {open ? <RunOutput environmentId={props.environmentId} run={run} /> : null}
        </>
      ) : (
        <Text fontSize={13} color={theme.muted}>
          {summary.missingOutput}
        </Text>
      )}
    </View>
  );
}

type OutputState = "pending" | "error" | HermesCronRunOutput;

interface RunOutputProps {
  readonly environmentId: EnvironmentId;
  readonly run: HermesCronRun;
}

function RunOutput(props: RunOutputProps) {
  const [attempt, setAttempt] = useState(0);
  return (
    <RunOutputRead key={attempt} {...props} onRetry={() => setAttempt((current) => current + 1)} />
  );
}

/** Mounted only while its run is open, so a task list never asks for full messages. */
function RunOutputRead(props: RunOutputProps & { readonly onRetry: () => void }) {
  const theme = useTheme();
  const m = useMessages();
  const { environmentId } = props;
  const { jobId, id: runId } = props.run;
  const [output, setOutput] = useState<OutputState>("pending");
  useEffect(() => {
    let active = true;
    void runAtomCommand(
      appAtomRegistry,
      serverEnvironment.hermesCronGetRunOutput,
      { environmentId, input: { jobId, runId } },
      { reportFailure: false },
    ).then((result) => {
      if (active) setOutput(result._tag === "Success" ? result.value : "error");
    });
    return () => {
      active = false;
    };
  }, [environmentId, jobId, runId]);

  if (output === "pending") {
    return (
      <Text fontSize={14} color={theme.muted}>
        Loading output…
      </Text>
    );
  }
  if (output === "error" || !output.content) {
    return (
      <View>
        <Text fontSize={14} color={theme.muted} numberOfLines={0}>
          {output === "error" ? "Could not load run output." : "Output is no longer available."}
        </Text>
        <TextButton label={m(msg("Try again"))} onPress={props.onRetry} />
      </View>
    );
  }
  return (
    <View layout={{ gap: 8, alignItems: "stretch" }}>
      {output.source ? (
        <Text fontSize={13} color={theme.muted}>
          {`Source: ${output.source === "session" ? "session output" : "delivery output"}`}
        </Text>
      ) : null}
      <Markdown text={output.content} />
      {output.truncated ? (
        <Text fontSize={13} color={theme.muted} numberOfLines={0}>
          Output shortened because it exceeds the display limit.
        </Text>
      ) : null}
    </View>
  );
}
