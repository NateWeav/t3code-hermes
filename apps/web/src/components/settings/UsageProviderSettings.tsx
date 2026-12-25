import { useAtomValue } from "@effect/atom-react";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { supportsSharedSettingsSync } from "@t3tools/client-runtime/state/shared-settings";
import {
  listUsageLimitSources,
  planUsageLimitSourceAdd,
  planUsageLimitSourceEdit,
  planUsageLimitSourceEnabled,
  planUsageLimitSourceRemoval,
  type UsageLimitSourceTarget,
  type UsageLimitSourceWrite,
} from "@t3tools/client-runtime/state/usage-limit-sources";
import {
  type UsageSourceKind,
  usageSourceKindLabel,
  usageSourceName,
} from "@t3tools/client-runtime/usage-sources";
import { AuthProvidersManageScope, sessionGrantsScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, useMessages, Var } from "gt-react";
import { LinkIcon, NetworkIcon, PlusIcon } from "lucide-react";
import { useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useServerConfigs } from "../../state/entities";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { environmentSessionStatesAtom } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { toastManager } from "../ui/toast";
import { UsageLimitSourceDialog, type UsageSourceTarget } from "./AddUsageLimitSourceDialog";
import {
  RemoveSettingsItemDialog,
  SettingsItemRow,
  useSaveEnvironmentSettings,
} from "./SettingsItemRow";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsRow, SettingsSection } from "./settingsLayout";

const KIND_ICONS = { cliproxy: NetworkIcon, http: LinkIcon };

/** Connected environments whose hubs this connection may change. */
function useUsageLimitSourceTargets(): ReadonlyArray<UsageLimitSourceTarget<EnvironmentId>> {
  const { environments } = useEnvironments();
  const candidates = environments.filter(
    (environment) =>
      supportsSharedSettingsSync(environment) &&
      environment.serverConfig?.environment.capabilities.usageLimitSources === true,
  );
  const sessions = useAtomValue(
    environmentSessionStatesAtom(environmentIdsKey(candidates.map((entry) => entry.environmentId))),
  );
  return candidates.flatMap((environment, index) => {
    const result = sessions[index];
    const session =
      result === undefined || result._tag === "Failure"
        ? null
        : AsyncResult.getOrElse(result, () => null);
    return session !== null && sessionGrantsScope(session, AuthProvidersManageScope)
      ? [
          {
            environmentId: environment.environmentId,
            label: environment.label,
            sources: environment.serverConfig?.settings.usageLimitSources ?? {},
          },
        ]
      : [];
  });
}

const HUB_REMOVAL_DESCRIPTION =
  "The hub's management key is deleted from every environment you manage. Its accounts leave the Limits view and limited threads stop getting its reset times; the hub itself is untouched. Add it again with the URL and key to bring them back.";

/**
 * Rows that list, add, edit, and remove the places usage limits are read from. A hub is saved on
 * every environment you manage; an HTTP source answers for one environment's providers.
 */
export function UsageProviderSettings({
  environmentId,
  environmentLabel,
  sources,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly sources: UnifiedSettings["usageLimitSources"];
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const saveSettings = useSaveEnvironmentSettings(environmentId);
  const readings = useServerConfigs().get(environmentId)?.usageLimitSources;
  const targets = useUsageLimitSourceTargets();
  const manageable = new Set(targets.map((target) => target.environmentId));
  const hubs = listUsageLimitSources(
    manageable.has(environmentId)
      ? targets
      : [...targets, { environmentId, label: environmentLabel, sources }],
  );
  // Environments save the same hub under different IDs, so the dialog knows it by its URL.
  const hubSources = Object.fromEntries(
    hubs.map((hub) => [UsageLimitSourceId.make(hub.url), hub.cells[0]!.source]),
  );
  const httpSources = Object.entries(sources).filter(([, source]) => source.kind === "http");
  const persistHubs = useAtomCommand(serverEnvironment.updateSettings, {
    label: "hub settings update",
    reportFailure: false,
  });
  const writeHubs = async (writes: ReadonlyArray<UsageLimitSourceWrite<EnvironmentId>>) => {
    const outcomes = await Promise.all(
      writes.map(async ({ environmentId: target, patch }) => ({
        label: targets.find((entry) => entry.environmentId === target)?.label ?? target,
        result: await persistHubs({ environmentId: target, input: { patch } }),
      })),
    );
    const failed = outcomes.filter(({ result }) => result._tag === "Failure");
    const reported = failed.filter(({ result }) => !isAtomCommandInterrupted(result));
    const saved = outcomes.length - failed.length;
    if (reported.length > 0) {
      toastManager.add({
        type: "error",
        title: saved === 0 ? "Hub not saved" : "Hub saved on some environments",
        description: `Could not save on ${reported.map(({ label }) => label).join(", ")}. Try again once they reconnect.`,
      });
    }
    return { saved, failed: failed.length };
  };
  const [editing, setEditing] = useState<UsageSourceTarget | null>(null);
  const [removing, setRemoving] = useState<{
    readonly kind: UsageSourceKind;
    readonly id: UsageLimitSourceId;
    readonly name: string;
  } | null>(null);
  const kinds: ReadonlyArray<{ readonly kind: UsageSourceKind; readonly description: string }> = [
    ...(targets.length > 0
      ? [{ kind: "cliproxy" as const, description: gt`Limits of every account a hub pools` }]
      : []),
    ...(readOnly
      ? []
      : [{ kind: "http" as const, description: gt`Limits your own endpoint reports as JSON` }]),
  ];

  const httpRemovalDescription = (
    <T>
      Its limits no longer show in Usage. Any key stored on <Var>{environmentLabel}</Var> is
      deleted.
    </T>
  );

  return (
    <>
      <SettingsSection
        {...searchableSetting("usage-providers")}
        description={gt`Other places to read subscription limits from. They show in Usage → Limits.`}
        headerAction={
          kinds.length > 0 ? (
            <Menu>
              <MenuTrigger render={<Button size="xs" variant="outline" />}>
                <PlusIcon className="size-3" aria-hidden />
                <T>Add source</T>
              </MenuTrigger>
              <MenuPopup align="end">
                {kinds.map(({ kind, description }) => {
                  const Icon = KIND_ICONS[kind];
                  return (
                    <MenuItem key={kind} onClick={() => setEditing({ kind, saved: null })}>
                      <Icon aria-hidden />
                      <span className="grid py-0.5">
                        <span>{usageSourceKindLabel(kind, m)}</span>
                        <span className="text-xs text-muted-foreground">{description}</span>
                      </span>
                    </MenuItem>
                  );
                })}
              </MenuPopup>
            </Menu>
          ) : null
        }
      >
        {hubs.length === 0 && httpSources.length === 0 ? (
          <SettingsRow title={gt`No usage sources yet`} />
        ) : null}
        {hubs.map((hub) => {
          const id = UsageLimitSourceId.make(hub.url);
          const here = hub.cells.find((cell) => cell.environmentId === environmentId);
          const cell = here ?? hub.cells[0]!;
          const name = usageSourceName({
            label: hub.label === hub.url ? undefined : hub.label,
            url: hub.url,
          });
          const missingFrom = hub.missingFrom.filter((target) =>
            manageable.has(target.environmentId),
          );
          const problems = [
            here?.source.enabled
              ? readings?.find((reading) => reading.id === here.id)?.error
              : undefined,
            missingFrom.length > 0
              ? `Not saved on ${missingFrom.map(({ label }) => label).join(", ")}. Edit it and enter its key to add it there.`
              : undefined,
          ].filter((problem) => problem !== undefined);
          return (
            <SettingsItemRow
              key={id}
              environmentId={cell.environmentId}
              settingPath={`usageLimitSources.${cell.id}`}
              icon={<NetworkIcon aria-hidden />}
              name={name}
              detail={
                <>
                  {usageSourceKindLabel("cliproxy", m)} · <bdi dir="ltr">{hub.url}</bdi>
                </>
              }
              problem={problems.length > 0 ? problems.join(" ") : undefined}
              enabled={hub.enabled}
              readOnly={!hub.cells.some((entry) => manageable.has(entry.environmentId))}
              onEnabledChange={(enabled) =>
                void writeHubs(planUsageLimitSourceEnabled(targets, hub.url, enabled))
              }
              onEdit={() =>
                setEditing({ kind: "cliproxy", saved: { id, source: hub.cells[0]!.source } })
              }
              onRemove={() => setRemoving({ kind: "cliproxy", id, name })}
            />
          );
        })}
        {httpSources.map(([key, source]) => {
          const id = UsageLimitSourceId.make(key);
          const name = usageSourceName(source);
          const Icon = KIND_ICONS[source.kind];
          return (
            <SettingsItemRow
              key={id}
              environmentId={environmentId}
              settingPath={`usageLimitSources.${id}`}
              icon={<Icon aria-hidden />}
              name={name}
              detail={
                <>
                  {usageSourceKindLabel(source.kind, m)} · <bdi dir="ltr">{source.url}</bdi>
                </>
              }
              problem={
                source.enabled ? readings?.find((reading) => reading.id === id)?.error : undefined
              }
              enabled={source.enabled}
              readOnly={readOnly}
              onEnabledChange={(enabled) =>
                updateSettings({ usageLimitSources: { [id]: { ...source, enabled } } })
              }
              onEdit={() => setEditing({ kind: source.kind, saved: { id, source } })}
              onRemove={() => setRemoving({ kind: source.kind, id, name })}
            />
          );
        })}
      </SettingsSection>
      {editing !== null && kinds.some(({ kind }) => kind === editing.kind) ? (
        <UsageLimitSourceDialog
          target={editing}
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          sources={editing.kind === "cliproxy" ? hubSources : sources}
          saveHub={async (hub) => {
            const { saved } = await writeHubs(
              editing.saved === null
                ? planUsageLimitSourceAdd(targets, hub)
                : planUsageLimitSourceEdit(targets, editing.saved.source, hub),
            );
            // The row names the environments that failed, and saving again there needs an edit.
            return saved > 0;
          }}
          // A save that finishes after another dialog opened leaves that one open.
          onClose={() => setEditing((current) => (current === editing ? null : current))}
        />
      ) : null}
      {removing !== null && kinds.some(({ kind }) => kind === removing.kind) ? (
        <RemoveSettingsItemDialog
          name={removing.name}
          description={
            removing.kind === "cliproxy" ? HUB_REMOVAL_DESCRIPTION : httpRemovalDescription
          }
          onRemove={async () =>
            removing.kind === "cliproxy"
              ? (await writeHubs(planUsageLimitSourceRemoval(targets, removing.id))).failed === 0
              : saveSettings({ usageLimitSources: { [removing.id]: null } })
          }
          onClose={() => setRemoving((current) => (current === removing ? null : current))}
        />
      ) : null}
    </>
  );
}
