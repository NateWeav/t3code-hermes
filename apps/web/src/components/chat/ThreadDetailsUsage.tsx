import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadOwnTokenUsage,
  type OrchestrationV2ThreadTokenUsage,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
  type ThreadId,
  type UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import {
  type LimitPace,
  type LimitPoolWindow,
  paceOf,
  paceRemainingPercent,
  remainingPercent,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import { formatDuration, limitsNotice } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import { msg, part, plural, useGT, useLocale, useMessages } from "gt-react";
import { Fragment, useId, useState, type ReactNode } from "react";

import { useClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { threadTokenUsage } from "../../state/orchestration";
import { useEnvironmentQuery } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { formatContextWindowTokens } from "../../lib/contextWindow";
import { cn } from "../../lib/utils";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { UsageAccessDialog } from "../usage/UsageAccessDialog";
import { readUsagePagePreferences, saveUsagePagePreferences } from "../usage/usagePagePreferences";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import {
  nextPoolReset,
  poolSources,
  resolveThreadUsageGroups,
  type ThreadUsageGroup,
} from "./ThreadDetailsUsage.logic";

const PACE_LABEL: Record<LimitPace, string> = {
  ahead: msg("Ahead of pace"),
  on: msg("On pace"),
  under: msg("Under pace"),
};

export interface ThreadDetailsUsageInput {
  readonly providerInstanceId: ProviderInstanceId | null;
  readonly model: string | null;
  /** The thread's subagents; their providers' limits show beside the thread's own. */
  readonly subagents: readonly OrchestrationV2Subagent[];
  readonly providers: readonly ServerProvider[];
  readonly sources: UsageLimitSourceSnapshots;
  readonly contextWindow: ContextWindowSnapshot | null;
}

export type UsageTone = "error" | "warning" | null;

function limitTone(left: number): UsageTone {
  if (left <= 10) return "error";
  if (left <= 20) return "warning";
  return null;
}

/**
 * The thread's provider limit windows, plus those of any other provider its subagents ran on.
 * Each row reads as room left and opens the usage page.
 */
export function ThreadDetailsUsage({
  environmentId,
  providerInstanceId,
  model,
  subagents,
  providers,
  sources,
}: Omit<ThreadDetailsUsageInput, "contextWindow"> & { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const groups = resolveThreadUsageGroups({
    providerInstanceId,
    model,
    subagents,
    providers,
    sources,
    now,
  });
  if (groups.length === 0) return null;
  const labeled = groups.length > 1 || groups[0]?.primary !== true;

  return (
    <ThreadDetailsSection
      headingId="thread-details-usage-heading"
      title={gt`Usage limits`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        {groups.map((group) => (
          <Fragment key={group.key}>
            {labeled ? (
              <span className="col-span-3 truncate px-2.5 pt-1.5 pb-0.5 text-muted-foreground/80 first:pt-0">
                {group.primary ? gt`${{ label: group.label }} (this thread)` : group.label}
              </span>
            ) : null}
            <GroupRows
              group={group}
              now={now}
              environmentId={environmentId}
              providers={providers}
            />
          </Fragment>
        ))}
      </div>
    </ThreadDetailsSection>
  );
}

function GroupRows({
  group,
  now,
  environmentId,
  providers,
}: {
  readonly group: ThreadUsageGroup;
  readonly now: number;
  readonly environmentId: EnvironmentId;
  readonly providers: readonly ServerProvider[];
}) {
  const { limits, quotas } = group;
  return (
    <>
      {limits?.kind === "pool" ? (
        limits.windows.map((window) => <PoolRow key={window.id} window={window} now={now} />)
      ) : limits?.limits.needsUsageAccess ? (
        <UsageAccessRow
          environmentId={environmentId}
          instanceId={group.instanceId}
          providers={providers}
        />
      ) : (
        limits &&
        (quotas.length === 0 || limitsNotice(limits.limits) === null) && (
          <InstanceRows limits={limits.limits} now={now} />
        )
      )}
      {quotas.map(({ key, accountLabel, window }) => (
        <LimitRow key={key} window={window} now={now} accountLabel={accountLabel} />
      ))}
    </>
  );
}

function InstanceRows({
  limits,
  now,
}: {
  readonly limits: ServerProviderUsageLimits;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const notice = limitsNotice(limits, m);
  if (notice) {
    return (
      <UsageRow
        label={gt({ context: "usage limits row label" })`Limits`}
        fill={null}
        tone={null}
        value={gt`Unavailable`}
        description={[notice]}
        tooltip={<span className="text-foreground">{notice}</span>}
        opensUsage
      />
    );
  }
  return limits.windows.map((window) => <LimitRow key={window.id} window={window} now={now} />);
}

/** Limits that need T3 to read the agent's sign-in, which the user has not allowed yet. */
function UsageAccessRow({
  environmentId,
  instanceId,
  providers,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly providers: readonly ServerProvider[];
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const canAnswer = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const provider = providers.find((entry) => entry.instanceId === instanceId);
  if (provider === undefined) return null;
  return (
    <>
      <div className="col-span-3 grid h-6 grid-cols-subgrid items-center px-2.5">
        <span className="text-muted-foreground">
          {gt({ context: "usage limits row label" })`Limits`}
        </span>
        <span className="col-span-2 text-end">
          {canAnswer ? (
            <Button size="micro" variant="outline" onClick={() => setOpen(true)}>
              {gt({ context: "allow reading an agent's usage limits" })`Set up`}
            </Button>
          ) : (
            <span className="text-muted-foreground">{gt`Unavailable`}</span>
          )}
        </span>
      </div>
      {open ? (
        <UsageAccessDialog
          prompts={[
            {
              environmentId,
              environmentLabel: "",
              instanceId,
              driver: provider.driver,
            },
          ]}
          onOpenChange={setOpen}
        />
      ) : null}
    </>
  );
}

/**
 * The thread's context window, then the tokens the thread and its subagents used. The bar fills as
 * context is used; the tick marks auto-compaction.
 */
export function ThreadDetailsContext({
  usage,
  environmentId,
  threadId,
}: {
  readonly usage: ContextWindowSnapshot | null;
  /** Null for a thread the server has not created yet. */
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId;
}) {
  const gt = useGT();
  const tokens = useEnvironmentQuery<OrchestrationV2ThreadTokenUsage, unknown>(
    environmentId === null ? null : threadTokenUsage({ environmentId, input: { threadId } }),
  ).data;
  const threadTokens = tokens === null ? null : tokens.thread;
  const showsThread =
    threadTokens !== null &&
    (threadTotalTokens(threadTokens) > 0 || threadTokens.unreportedTurns > 0);
  if (usage === null && !showsThread && tokens?.subagents == null) return null;
  return (
    <ThreadDetailsSection
      headingId="thread-details-context-heading"
      title={gt`Context window`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        {usage !== null ? <ContextRow usage={usage} /> : null}
        {showsThread ? <ThreadTokensRow usage={threadTokens} /> : null}
        {tokens?.subagents ? <SubagentTokensRow usage={tokens.subagents} /> : null}
      </div>
    </ThreadDetailsSection>
  );
}

function threadTotalTokens(usage: OrchestrationV2ThreadOwnTokenUsage): number {
  return usage.inputTokens + usage.outputTokens + usage.otherTokens;
}

function ContextRow({ usage }: { readonly usage: ContextWindowSnapshot }) {
  const maxTokens = usage.maxTokens != null && usage.maxTokens > 0 ? usage.maxTokens : null;
  const used =
    maxTokens !== null && usage.usedPercentage !== null
      ? Math.round(Math.max(0, Math.min(100, usage.usedPercentage)))
      : null;
  const threshold = usage.autoCompactThreshold ?? null;
  const { inputTokens = null, cachedInputTokens = null, outputTokens = null } = usage;
  const tick =
    maxTokens !== null && threshold !== null && threshold > 0 && threshold < maxTokens
      ? (threshold / maxTokens) * 100
      : null;
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const usedTokens = formatContextWindowTokens(usage.usedTokens, locale);
  return (
    <UsageRow
      label={gt({ context: "context window row label" })`Context`}
      fill={used}
      tone={used === null ? null : used >= 90 ? "error" : used >= 80 ? "warning" : null}
      tick={tick}
      muted
      value={
        maxTokens !== null
          ? `${usedTokens} / ${formatContextWindowTokens(maxTokens, locale)}`
          : usedTokens
      }
      ariaValue={used !== null ? gt`${{ used }}% used` : gt`${{ usedTokens }} tokens used`}
      tooltip={
        <>
          <span className="text-foreground">
            {used !== null
              ? gt`Context: ${{ used }}% used`
              : gt`Context: ${{ usedTokens }} tokens used`}
          </span>
          {maxTokens !== null ? (
            <span className="text-muted-foreground">
              {gt`${{ used: usage.usedTokens.toLocaleString(locale) }} of ${{ max: maxTokens.toLocaleString(locale) }} tokens`}
            </span>
          ) : null}
          {inputTokens !== null ? (
            <span className="text-muted-foreground">
              {cachedInputTokens !== null && cachedInputTokens > 0
                ? gt`Input: ${{ tokens: inputTokens.toLocaleString(locale) }}, ${{ cached: cachedInputTokens.toLocaleString(locale) }} cached`
                : gt`Input: ${{ tokens: inputTokens.toLocaleString(locale) }}`}
            </span>
          ) : null}
          {outputTokens !== null ? (
            <span className="text-muted-foreground">
              {gt`Output: ${{ tokens: outputTokens.toLocaleString(locale) }}`}
            </span>
          ) : null}
          {threshold !== null && threshold > 0 ? (
            <span className="text-muted-foreground">
              {formatContextWindowCompactionMessage(threshold, m, locale)}
            </span>
          ) : null}
        </>
      }
    />
  );
}

function ThreadTokensRow({ usage }: { readonly usage: OrchestrationV2ThreadOwnTokenUsage }) {
  const gt = useGT();
  const locale = useLocale();
  const formattingLocale = useFormattingLocale();
  const total = threadTotalTokens(usage);
  const count = (value: number) => value.toLocaleString(locale);
  return (
    <UsageRow
      label={gt({ context: "tokens this thread used, row label" })`Tokens`}
      fill={null}
      tone={null}
      value={total > 0 ? formatContextWindowTokens(total, formattingLocale) : gt`Unavailable`}
      ariaValue={gt`${{ total: count(total) }} tokens`}
      tooltip={
        <>
          <span className="text-foreground">
            {gt`This thread: ${{ total: count(total) }} tokens`}
          </span>
          <span className="text-muted-foreground">
            {usage.cachedInputTokens > 0
              ? gt`Input: ${{ input: count(usage.inputTokens) }} (${{ cached: count(usage.cachedInputTokens) }} cached)`
              : gt`Input: ${{ input: count(usage.inputTokens) }}`}
          </span>
          <span className="text-muted-foreground">
            {usage.reasoningTokens > 0
              ? gt`Output: ${{ output: count(usage.outputTokens) }} (${{ reasoning: count(usage.reasoningTokens) }} reasoning)`
              : gt`Output: ${{ output: count(usage.outputTokens) }}`}
          </span>
          {usage.otherTokens > 0 ? (
            <span className="text-muted-foreground">
              {gt`Compaction and other work: ${{ other: count(usage.otherTokens) }}`}
            </span>
          ) : null}
          {usage.unreportedTurns > 0 ? (
            <span className="text-muted-foreground">
              {gt`${plural(
                { count: usage.unreportedTurns },
                {
                  one: part`${{ count: usage.unreportedTurns }} turn reported no usage`,
                  other: part`${{ count: usage.unreportedTurns }} turns reported no usage`,
                },
              )}`}
            </span>
          ) : null}
        </>
      }
    />
  );
}

function SubagentTokensRow({
  usage,
}: {
  readonly usage: NonNullable<OrchestrationV2ThreadTokenUsage["subagents"]>;
}) {
  const gt = useGT();
  const locale = useLocale();
  const formattingLocale = useFormattingLocale();
  const total = usage.totalTokens.toLocaleString(locale);
  const reported = usage.totalTokens > 0;
  return (
    <UsageRow
      label={gt({ context: "tokens this thread's subagents used, row label" })`Subagents`}
      fill={null}
      tone={null}
      value={
        reported ? formatContextWindowTokens(usage.totalTokens, formattingLocale) : gt`Unavailable`
      }
      {...(reported ? { ariaValue: gt`${{ total }} tokens` } : {})}
      tooltip={
        <span className="text-foreground">
          {reported
            ? gt`${plural(
                { count: usage.count },
                {
                  one: part`${{ count: usage.count }} subagent: ${{ total }} tokens`,
                  other: part`${{ count: usage.count }} subagents: ${{ total }} tokens`,
                },
              )}`
            : gt`${plural(
                { count: usage.count },
                {
                  one: part`${{ count: usage.count }} subagent reported no usage`,
                  other: part`${{ count: usage.count }} subagents reported no usage`,
                },
              )}`}
        </span>
      }
    />
  );
}

function LimitRow({
  window,
  now,
  accountLabel,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly now: number;
  readonly accountLabel?: string;
}) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const left = remainingPercent(window);
  const displayed = usageLimitDisplayPercent(left, showUsed);
  const pace = paceOf(window, now);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsAt = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  const details = [
    accountLabel || null,
    pace && timeLeft !== null
      ? `${m(PACE_LABEL[pace])} · ${gt`${{ timeLeft }}% of the window left`}`
      : null,
    window.resetsAt && resetsAt > now
      ? gt`Resets in ${{ duration: formatDuration(resetsAt - now, m) }} · ${{ time: formatUpcomingTimestamp(window.resetsAt, timestampFormat, now, undefined, m) }}`
      : null,
  ].filter((detail) => detail !== null);
  return (
    <UsageRow
      label={window.label}
      fill={displayed}
      tone={limitTone(left)}
      tick={timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed)}
      value={`${displayed}%`}
      ariaValue={showUsed ? gt`${{ used: displayed }}% used` : gt`${{ left }}% left`}
      description={details}
      opensUsage
      tooltip={
        <>
          <span className="text-foreground">
            {showUsed
              ? gt`${{ label: window.label }}: ${{ used: displayed }}% used`
              : gt`${{ label: window.label }}: ${{ left }}% left`}
          </span>
          {details.map((detail) => (
            <span key={detail} className="text-muted-foreground">
              {detail}
            </span>
          ))}
        </>
      }
    />
  );
}

function PoolRow({ window, now }: { readonly window: LimitPoolWindow; readonly now: number }) {
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const left = window.remainingPercent;
  const displayed = usageLimitDisplayPercent(left, showUsed);
  const accounts = window.members.length;
  const from = poolSources(window);
  const sourceLabels = [...from.hubs, ...(from.signedIn ? [gt`Signed-in accounts`] : [])];
  const next = nextPoolReset(window, now);
  const resetsAt = next?.member.window.resetsAt;
  const reset =
    next && resetsAt
      ? {
          duration: formatDuration(next.at - now, m),
          time: formatUpcomingTimestamp(resetsAt, timestampFormat, now, undefined, m),
        }
      : null;
  const details = [
    window.pace ? m(PACE_LABEL[window.pace]) : null,
    next && reset
      ? accounts > 1
        ? gt`+${{ percent: next.restoresPercent }}% in ${{ duration: reset.duration }} · ${{ time: reset.time }}`
        : gt`Resets in ${{ duration: reset.duration }} · ${{ time: reset.time }}`
      : null,
    sourceLabels.length > 0 ? gt`From ${{ sources: sourceLabels.join(", ") }}` : null,
  ].filter((detail) => detail !== null);
  return (
    <UsageRow
      label={window.label}
      fill={displayed}
      tone={limitTone(left)}
      tick={
        window.paceRemainingPercent === null
          ? null
          : usageLimitDisplayPercent(window.paceRemainingPercent, showUsed)
      }
      value={`${displayed}%`}
      ariaValue={showUsed ? gt`${{ used: displayed }}% used` : gt`${{ left }}% left`}
      description={details}
      opensUsage
      tooltip={
        <>
          <span className="text-foreground">
            {showUsed
              ? accounts > 1
                ? gt`${{ label: window.label }}: ${{ used: displayed }}% used across ${{ accounts }} accounts`
                : gt`${{ label: window.label }}: ${{ used: displayed }}% used`
              : accounts > 1
                ? gt`${{ label: window.label }}: ${{ left }}% left across ${{ accounts }} accounts`
                : gt`${{ label: window.label }}: ${{ left }}% left`}
          </span>
          {details.map((detail) => (
            <span key={detail} className="text-muted-foreground">
              {detail}
            </span>
          ))}
        </>
      }
    />
  );
}

/** One label, hairline, and value row; the whole row opens the details tooltip. With `opensUsage` it links to the usage page. */
export function UsageRow({
  label,
  fill,
  tone,
  tick = null,
  value,
  ariaValue = value,
  description = [],
  tooltip,
  muted = false,
  opensUsage = false,
}: {
  readonly label: string;
  /** Bar fill from 0 to 100. Null hides the bar. */
  readonly fill: number | null;
  readonly tone: UsageTone;
  /** A marker on the bar, from 0 to 100. */
  readonly tick?: number | null;
  readonly value: string;
  readonly ariaValue?: string;
  /** Tooltip details a screen reader announces after the row's name. */
  readonly description?: readonly string[];
  readonly tooltip: ReactNode;
  readonly muted?: boolean;
  readonly opensUsage?: boolean;
}) {
  const gt = useGT();
  const descriptionId = useId();
  const rowProps = {
    "aria-label": gt`${{ label }}: ${{ value: ariaValue }}`,
    "aria-describedby": description.length > 0 ? descriptionId : undefined,
    className: cn(
      "col-span-3 grid h-6 grid-cols-subgrid items-center rounded-lg px-2.5 outline-none hover:bg-black/[0.035] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-popup-open:bg-black/[0.035] dark:hover:bg-white/[0.08] dark:data-popup-open:bg-white/[0.08]",
      opensUsage
        ? "group cursor-pointer active:bg-black/[0.06] dark:active:bg-white/[0.12]"
        : "cursor-default",
    ),
  };
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          opensUsage ? (
            <Link
              to="/usage"
              onClick={() =>
                saveUsagePagePreferences({ ...readUsagePagePreferences(), metric: "limits" })
              }
              {...rowProps}
            />
          ) : (
            <div tabIndex={0} {...rowProps} />
          )
        }
      >
        <span className="max-w-28 truncate text-muted-foreground group-hover:text-foreground">
          {label}
        </span>
        {fill !== null ? (
          <span className="relative h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20 forced-colors:outline">
            {fill > 0 ? (
              <span
                className={cn(
                  "absolute inset-y-0 left-0 rounded-full",
                  "forced-colors:bg-[Highlight]",
                  tone === "error"
                    ? "bg-error"
                    : tone === "warning"
                      ? "bg-warning"
                      : muted
                        ? "bg-muted-foreground"
                        : "bg-foreground/80",
                )}
                style={{ width: `max(${fill}%, 6px)` }}
              />
            ) : null}
            {tick !== null ? (
              <span
                aria-hidden
                className="absolute -top-[3px] h-[9px] w-px -translate-x-1/2 bg-foreground/75"
                style={{ left: `clamp(0.5px, ${tick}%, calc(100% - 0.5px))` }}
              />
            ) : null}
          </span>
        ) : null}
        <span
          className={cn(
            // Text-only rows span the bar column so they never widen the shared value column.
            "text-end font-medium whitespace-nowrap tabular-nums",
            fill === null && "col-span-2",
            tone === "error"
              ? "text-error-foreground"
              : tone === "warning"
                ? "text-warning-foreground"
                : fill === null
                  ? "text-muted-foreground"
                  : "text-foreground/80",
          )}
        >
          {value}
        </span>
        {description.length > 0 ? (
          <span id={descriptionId} hidden>
            {description.join(". ")}
          </span>
        ) : null}
      </TooltipTrigger>
      {/* Rows sit 8px inside the card; clear its edge instead of overlapping it. */}
      <TooltipPopup side="left" sideOffset={16}>
        <div className="flex flex-col gap-0.5">
          {tooltip}
          {opensUsage ? <span className="text-muted-foreground">{gt`Open usage`}</span> : null}
        </div>
      </TooltipPopup>
    </Tooltip>
  );
}
