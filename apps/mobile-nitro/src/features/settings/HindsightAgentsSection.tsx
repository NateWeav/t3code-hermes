import { useAtomValue } from "@effect/atom-react";
import {
  type HindsightSharedWrite,
  planHindsightKey,
} from "@t3tools/client-runtime/state/hindsight";
import {
  createHindsightMachinesStore,
  describeHindsightMachine,
  hindsightServerUnsaved,
} from "@t3tools/client-runtime/state/hindsight-stores";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { type Dispatch, type SetStateAction, useState } from "react";

import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { ActionRow, FieldRow, TextBlock, ToggleRow } from "./controls.tsx";
import type { HindsightSettingsDraft } from "./HindsightSettingsSection.tsx";

/**
 * apps/mobile's Hindsight for every agent: one switch over every connected environment. Each one
 * wires its own agents; one that has no Hindsight server yet is handed the shared one.
 */
export function HindsightAgentsSection(props: {
  /** Held by the page, whose list unmounts this section once it scrolls away. */
  readonly draft: HindsightSettingsDraft;
  readonly onChangeDraft: Dispatch<SetStateAction<HindsightSettingsDraft>>;
}) {
  const { url, apiKey } = props.draft;
  const [store] = useState(() =>
    createHindsightMachinesStore(
      appAtomRegistry,
      serverEnvironment,
      environmentSession.sessionStateAtom,
      environmentPresentations.presentationsAtom,
    ),
  );
  const page = useAtomValue(store.pageAtom);
  const { shared } = page;
  // The inputs hold their own text, so a write remounts them with what is saved now.
  const [revision, setRevision] = useState(0);
  const locked = !page.editable;
  const [problem, setProblem] = useState<string | null>(null);
  /** `saved` is the part of the draft this change writes; the rest stays, as does all of it on a failure. */
  const write = async (
    change: HindsightSharedWrite,
    saved: Partial<HindsightSettingsDraft> = {},
  ) => {
    setProblem(null);
    // A key typed for a server that is being reset must not outlive it, even if only some machines
    // take the reset.
    if (change.kind === "server" && change.url === "") {
      props.onChangeDraft((current) => ({ ...current, apiKey: "" }));
      setRevision((current) => current + 1);
    }
    const failure = await store.write(change);
    setProblem(failure);
    if (failure !== null) return;
    props.onChangeDraft((current) => ({ ...current, ...saved }));
    setRevision((current) => current + 1);
  };
  const key = planHindsightKey(page.writable, page.machines, url);
  return (
    <GroupedSection
      title="Memory"
      separated
      problem={problem ?? undefined}
      footer="Gives Claude Code, Codex, and Hermes on every connected environment long-term memory in one Hindsight server. Turning it off removes only what T3 Code added."
    >
      <ToggleRow
        title="Hindsight for every agent"
        {...(page.statusLabel === null ? {} : { description: page.statusLabel })}
        value={page.checked}
        disabled={!page.canSwitch}
        onChange={(on) => void write({ kind: "switch", agentMemory: on || page.mixed })}
      />
      {page.machines.map((machine) => (
        <TextBlock
          key={machine.environmentId}
          title={machine.label}
          lines={[describeHindsightMachine(machine)]}
          {...(machine.summary.tone === "attention" && machine.writable
            ? { tone: "danger" as const }
            : {})}
        />
      ))}
      <FieldRow
        key={`url:${revision}:${shared.url}`}
        label="Server URL"
        placeholder={page.urlPlaceholder}
        defaultValue={url ?? shared.url}
        verbatim
        disabled={locked}
        onChange={(text) => props.onChangeDraft((current) => ({ ...current, url: text }))}
      />
      {url === null || !hindsightServerUnsaved(page, url) ? null : (
        <ActionRow
          key="save-url"
          icon="checkmark"
          title="Save server"
          disabled={locked}
          onPress={() => void write({ kind: "server", url: url.trim() }, { url: null })}
        />
      )}
      {shared.hasOverride ? (
        <ActionRow
          key="own-server"
          icon="arrow.uturn.backward"
          title="Use each machine's own server"
          disabled={locked}
          onPress={() => void write({ kind: "server", url: "" }, { url: null })}
        />
      ) : null}
      <FieldRow
        key={`key:${revision}`}
        label="API key"
        placeholder={page.keyPlaceholder}
        defaultValue={apiKey}
        secret
        disabled={locked}
        onChange={(text) => props.onChangeDraft((current) => ({ ...current, apiKey: text }))}
      />
      {apiKey.trim() === "" ? null : <TextBlock key="key-server" lines={[key.note]} />}
      {apiKey.trim() !== "" ? (
        <ActionRow
          key="save-key"
          icon="checkmark"
          title="Save API key"
          disabled={locked || key.server === null}
          onPress={() => {
            if (key.server === null) return;
            void write({ kind: "apiKey", apiKey: apiKey.trim(), url: key.server }, { apiKey: "" });
          }}
        />
      ) : shared.hasKey || shared.keysElsewhere ? (
        <ActionRow
          key="remove-key"
          icon="trash"
          title={shared.keysElsewhere ? "Remove API key everywhere" : "Remove API key"}
          destructive
          disabled={locked}
          onPress={() => void write({ kind: "clearKeys" })}
        />
      ) : null}
      {page.retryable.map((machine) => (
        <ActionRow
          key={`retry:${machine.environmentId}`}
          icon="arrow.clockwise"
          title={`Retry on ${machine.label}`}
          busyTitle="Applying…"
          busy={machine.state?.applying === true}
          spinner
          disabled={page.busy || !machine.canApply}
          onPress={() =>
            void runAtomCommand(
              appAtomRegistry,
              serverEnvironment.applyHindsightAgentMemory,
              { environmentId: machine.environmentId, input: {} },
              { label: "apply Hindsight agent memory" },
            )
          }
        />
      ))}
    </GroupedSection>
  );
}
