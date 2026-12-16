import type { CSSProperties } from "react";
import { T, msg, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, PlusIcon, Trash2Icon } from "lucide-react";
import {
  DEFAULT_UNIFIED_SETTINGS,
  type UsageAlertRule,
  type UsageAlerts,
} from "@t3tools/contracts/settings";
import * as Equal from "effect/Equal";

import { randomUUID } from "../../lib/utils";
import { useEnvironmentProviders } from "../../state/environments";
import {
  newUsageAlertRule,
  USAGE_ALERT_WINDOW_KINDS,
  type UsageAlertWindowKind,
} from "../../usageAlerts";
import { Button } from "../ui/button";
import { Menu, MenuCheckboxItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { providerClients } from "./providerDriverMeta";
import { SettingResetButton, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const WINDOW_LABELS: Record<UsageAlertWindowKind, string> = {
  session: msg("Session"),
  weekly: msg("Weekly"),
  monthly: msg("Monthly"),
  other: msg("Other limits"),
};

function sliderStyle(value: number): CSSProperties {
  const ratio = value / 100;
  return {
    "--settings-slider-progress": `${ratio * 100}%`,
    "--settings-slider-fill-offset": `${0.5 - ratio}rem`,
  } as CSSProperties;
}

interface TargetOption {
  readonly value: string;
  readonly label: string;
  readonly detail?: string;
}

/** Every provider kind and model the connected environments offer, for the scope pickers. */
function useTargetOptions(): {
  readonly providers: readonly TargetOption[];
  readonly models: readonly TargetOption[];
} {
  const providersByEnvironment = useEnvironmentProviders();
  const providers = new Map<string, TargetOption>();
  const models = new Map<string, TargetOption>();
  for (const list of providersByEnvironment.values()) {
    for (const provider of list) {
      const driverLabel = providerClients.get(provider.driver)?.label ?? String(provider.driver);
      providers.set(provider.driver, { value: provider.driver, label: driverLabel });
      for (const model of provider.models) {
        if (models.has(model.slug)) continue;
        models.set(model.slug, { value: model.slug, label: model.name, detail: driverLabel });
      }
    }
  }
  const byLabel = (a: TargetOption, b: TargetOption) => a.label.localeCompare(b.label);
  return {
    providers: [...providers.values()].sort(byLabel),
    models: [...models.values()].sort(byLabel),
  };
}

/** Fork: warn on threads whose provider or model is close to a usage limit. */
export function UsageAlertsSection(props: {
  readonly usageAlerts: UsageAlerts;
  readonly onChange: (usageAlerts: UsageAlerts) => void;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const alerts = props.usageAlerts;
  const defaults = DEFAULT_UNIFIED_SETTINGS.usageAlerts;
  const update = (patch: Partial<UsageAlerts>) => props.onChange({ ...alerts, ...patch });
  const updateRule = (id: string, patch: Partial<UsageAlertRule>) =>
    update({ rules: alerts.rules.map((rule) => (rule.id === id ? { ...rule, ...patch } : rule)) });
  const options = useTargetOptions();

  return (
    <SettingsSection id="usage-alerts" title={gt`Usage alerts`}>
      <SettingsRow
        {...searchableSetting("usage-alerts")}
        devicePreference
        description={gt`Ring threads in the sidebar and show a banner with a Pause button when a provider or model nears a usage limit. Orange past your threshold, pulsing faster once the limit is spent.`}
        resetAction={
          Equal.equals(alerts, defaults) ? null : (
            <SettingResetButton
              ariaLabel={gt`Reset usage alerts to default`}
              onClick={() => props.onChange(defaults)}
            />
          )
        }
        control={
          <Switch
            checked={alerts.enabled}
            onCheckedChange={(checked) =>
              update({
                enabled: Boolean(checked),
                // The first switch-on starts with one entry to fill in.
                rules:
                  checked && alerts.rules.length === 0
                    ? [newUsageAlertRule(randomUUID())]
                    : alerts.rules,
              })
            }
            aria-label={gt`Usage alerts`}
          />
        }
      />
      {alerts.enabled ? (
        <>
          <SettingsRow
            title={gt`Threads to warn`}
            description={gt`Every thread on a matching provider or model, or only the ones running on it now.`}
            control={
              <Select
                value={alerts.threads}
                onValueChange={(value) => {
                  if (value === "all" || value === "running") update({ threads: value });
                }}
              >
                <SelectTrigger
                  size="sm"
                  className="w-full sm:w-44"
                  aria-label={gt`Threads to warn`}
                >
                  <SelectValue>
                    {alerts.threads === "all" ? gt`All matching threads` : gt`Running threads only`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  <SelectItem hideIndicator value="all">
                    <T>All matching threads</T>
                  </SelectItem>
                  <SelectItem hideIndicator value="running">
                    <T>Running threads only</T>
                  </SelectItem>
                </SelectPopup>
              </Select>
            }
          />
          {alerts.rules.map((rule, index) => (
            <UsageAlertRuleRow
              key={rule.id}
              index={index}
              rule={rule}
              options={rule.scope === "provider" ? options.providers : options.models}
              onChange={(patch) => updateRule(rule.id, patch)}
              onRemove={() =>
                update({ rules: alerts.rules.filter((entry) => entry.id !== rule.id) })
              }
            />
          ))}
          <div className="px-4 py-3 sm:px-5">
            <Button
              size="sm"
              variant="outline"
              onClick={() => update({ rules: [...alerts.rules, newUsageAlertRule(randomUUID())] })}
            >
              <PlusIcon aria-hidden />
              <T>Add alert</T>
            </Button>
          </div>
        </>
      ) : null}
    </SettingsSection>
  );
}

function UsageAlertRuleRow(props: {
  readonly index: number;
  readonly rule: UsageAlertRule;
  readonly options: readonly TargetOption[];
  readonly onChange: (patch: Partial<UsageAlertRule>) => void;
  readonly onRemove: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { rule } = props;
  const known = new Map(props.options.map((option) => [option.value, option]));
  // A saved target that no connected environment offers right now still shows, so it can be removed.
  const options = [
    ...props.options,
    ...rule.targets
      .filter((target) => !known.has(target))
      .map((target) => ({ value: target, label: target, detail: gt`Not connected` })),
  ];
  const selectedLabels = rule.targets.map((target) => known.get(target)?.label ?? target);
  const summary =
    selectedLabels.length === 0
      ? rule.scope === "provider"
        ? gt`Choose providers`
        : gt`Choose models`
      : selectedLabels.length <= 2
        ? selectedLabels.join(", ")
        : gt`${{ first: selectedLabels[0] }} and ${{ count: selectedLabels.length - 1 }} more`;
  const toggle = (value: string) =>
    props.onChange({
      targets: rule.targets.includes(value)
        ? rule.targets.filter((target) => target !== value)
        : [...rule.targets, value],
    });

  return (
    <SettingsRow
      title={gt`Alert ${{ number: props.index + 1 }}`}
      description={
        rule.targets.length === 0
          ? gt`Pick at least one ${{ kind: rule.scope === "provider" ? gt`provider` : gt`model` }}; until then this alert stays quiet.`
          : undefined
      }
      control={
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:justify-end">
          <Select
            value={rule.scope}
            onValueChange={(value) => {
              // Provider kinds and model slugs never overlap, so a scope switch clears the list.
              if ((value === "provider" || value === "model") && value !== rule.scope) {
                props.onChange({ scope: value, targets: [] });
              }
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-28"
              aria-label={gt`Alert ${{ number: props.index + 1 }} scope`}
            >
              <SelectValue>{rule.scope === "provider" ? gt`Providers` : gt`Models`}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem hideIndicator value="provider">
                <T>Providers</T>
              </SelectItem>
              <SelectItem hideIndicator value="model">
                <T>Models</T>
              </SelectItem>
            </SelectPopup>
          </Select>
          <Menu>
            <MenuTrigger
              render={<Button variant="outline" size="sm" />}
              className="max-w-56 justify-between"
              aria-label={gt`Alert ${{ number: props.index + 1 }} targets`}
            >
              <span className="min-w-0 truncate">{summary}</span>
              <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            </MenuTrigger>
            <MenuPopup align="end" className="max-h-72 overflow-y-auto">
              {options.length === 0 ? (
                <span className="block px-2 py-1.5 text-sm text-muted-foreground">
                  <T>Nothing connected to choose from yet.</T>
                </span>
              ) : (
                options.map((option) => (
                  <MenuCheckboxItem
                    key={option.value}
                    checked={rule.targets.includes(option.value)}
                    onCheckedChange={() => toggle(option.value)}
                    closeOnClick={false}
                  >
                    <span className="flex min-w-0 items-baseline gap-2">
                      <span className="truncate">{option.label}</span>
                      {option.detail ? (
                        <span className="truncate text-xs text-muted-foreground">
                          {option.detail}
                        </span>
                      ) : null}
                    </span>
                  </MenuCheckboxItem>
                ))
              )}
            </MenuPopup>
          </Menu>
          <Button
            size="icon-sm"
            variant="ghost"
            onClick={props.onRemove}
            aria-label={gt`Remove alert ${{ number: props.index + 1 }}`}
          >
            <Trash2Icon aria-hidden />
          </Button>
        </div>
      }
    >
      <div className="mt-2 mb-1 flex flex-col gap-2 border-l-2 border-border/60 ps-3">
        {USAGE_ALERT_WINDOW_KINDS.map((kind) => {
          const value = rule.thresholds[kind] ?? 0;
          const id = `usage-alert-${rule.id}-${kind}`;
          const label = m(WINDOW_LABELS[kind]);
          return (
            <div key={kind} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
              <label htmlFor={id} className="text-sm text-foreground/80">
                {label}
              </label>
              <div className="flex w-full items-center gap-3 sm:w-64">
                <output
                  className="min-w-20 rounded-md bg-muted px-2 py-1 text-center font-mono text-xs font-medium tabular-nums text-foreground"
                  htmlFor={id}
                >
                  {value === 0
                    ? gt({ context: "usage alert threshold" })`Off`
                    : gt`${{ value }}% left`}
                </output>
                <input
                  aria-label={gt`${{ window: label }} alert threshold, percent left`}
                  className="settings-slider min-w-0 flex-1"
                  id={id}
                  max={100}
                  min={0}
                  step={5}
                  style={sliderStyle(value)}
                  type="range"
                  value={value}
                  onChange={(event) => {
                    const next = Number(event.currentTarget.value);
                    if (!Number.isInteger(next) || next < 0 || next > 100) return;
                    props.onChange({ thresholds: { ...rule.thresholds, [kind]: next } });
                  }}
                />
              </div>
            </div>
          );
        })}
      </div>
    </SettingsRow>
  );
}
