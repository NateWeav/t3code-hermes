/**
 * What the clients' Hindsight page and settings do, without rendering. Create one store per
 * mounted page; its atoms go away with it.
 */
import {
  type AuthSessionState,
  AuthSettingsWriteScope,
  sessionGrantsScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  HindsightAgentMemoryState,
  HindsightBank,
  HindsightBankId,
  HindsightBanksResult,
  HindsightBankStats,
  HindsightMemory,
  HindsightPathwayFilter,
  HindsightStatus,
} from "@t3tools/contracts/hindsight";
import type { HindsightSettings } from "@t3tools/contracts/settings";
import type * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  describeHindsightAgentMemory,
  describeHindsightConnection,
  describeHindsightKeyWait,
  HINDSIGHT_DEFAULT_REFLECT_QUERY,
  type HindsightAgentMemorySummary,
  type HindsightConnectionSummary,
  type HindsightHandoffMachine,
  hindsightSharedPatch,
  isOnHindsightServer,
  type HindsightSharedWrite,
  planHindsightServerHandoff,
  summarizeHindsightMachines,
  summarizeHindsightSharedSettings,
} from "./hindsight.ts";
import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { runAtomCommand } from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";

type ServerAtoms<Key extends keyof ReturnType<typeof createServerEnvironmentAtoms>> = Pick<
  ReturnType<typeof createServerEnvironmentAtoms>,
  Key
>;

interface HindsightPageState {
  readonly selectedBank: HindsightBankId | null;
  readonly pathway: HindsightPathwayFilter;
  readonly submittedQuery: string;
  readonly reflection: string | null;
  readonly isReflecting: boolean;
  readonly isRetaining: boolean;
}

const INITIAL_PAGE_STATE: HindsightPageState = {
  selectedBank: null,
  pathway: "all",
  submittedQuery: "",
  reflection: null,
  isReflecting: false,
  isRetaining: false,
};
const NO_BANKS: ReadonlyArray<HindsightBank> = [];
const NO_MEMORIES: ReadonlyArray<HindsightMemory> = [];

export interface HindsightPage extends Omit<HindsightPageState, "selectedBank"> {
  readonly status: HindsightStatus | null;
  readonly banks: ReadonlyArray<HindsightBank>;
  readonly bank: HindsightBankId | null;
  readonly memories: ReadonlyArray<HindsightMemory>;
  readonly hasMore: boolean;
  /** Bank counts, or null when unread or unreadable. Never zeroes for unknown. */
  readonly stats: HindsightBankStats | null;
  readonly isStatsPending: boolean;
  readonly isPending: boolean;
  readonly failure: Cause.Cause<unknown> | null;
  /** What this session may change; each flag follows its own command. */
  readonly allowed: { readonly retain: boolean; readonly reflect: boolean };
}

type HindsightSelection = Pick<HindsightPageState, "selectedBank" | "pathway" | "submittedQuery">;

export function createHindsightQueries(
  registry: AtomRegistry.AtomRegistry,
  server: ServerAtoms<"hindsightBanks" | "hindsightBrowse" | "hindsightRecall" | "hindsightStats">,
  environmentId: EnvironmentId,
) {
  const banksAtom = server.hindsightBanks({ environmentId, input: {} });
  const statsAtom = (bank: HindsightBankId) =>
    server.hindsightStats({ environmentId, input: { bank } });
  // With a query typed the page recalls by meaning; without one it browses the newest.
  const memoriesAtom = (bank: HindsightBankId, state: HindsightSelection) =>
    state.submittedQuery === ""
      ? server.hindsightBrowse({ environmentId, input: { bank, pathway: state.pathway } })
      : server.hindsightRecall({
          environmentId,
          input: { bank, pathway: state.pathway, query: state.submittedQuery },
        });

  const bankFor = (data: HindsightBanksResult | null, selected: HindsightBankId | null) =>
    selected !== null && data?.banks.some((bank) => bank.id === selected)
      ? selected
      : (data?.defaultBank ?? data?.banks[0]?.id ?? null);

  let stopAwaitingBanks = () => {};
  const refresh = (bank: HindsightBankId | null, currentSelection: () => HindsightSelection) => {
    stopAwaitingBanks();
    const refreshContents = (found: HindsightBankId) => {
      registry.refresh(memoriesAtom(found, currentSelection()));
      registry.refresh(statsAtom(found));
    };
    registry.refresh(banksAtom);
    if (bank !== null) return refreshContents(bank);
    // After the banks recover, the selected bank's cached list and counts can still be offline.
    stopAwaitingBanks = registry.subscribe(banksAtom, (result) => {
      if (result.waiting) return;
      stopAwaitingBanks();
      const found = bankFor(
        AsyncResult.getOrElse(result, () => null),
        currentSelection().selectedBank,
      );
      if (found !== null) refreshContents(found);
    });
  };

  return { banksAtom, bankFor, memoriesAtom, statsAtom, refresh };
}

export function createHindsightStore(
  registry: AtomRegistry.AtomRegistry,
  server: ServerAtoms<
    | "hindsightBanks"
    | "hindsightBrowse"
    | "hindsightRecall"
    | "hindsightStats"
    | "hindsightRetain"
    | "hindsightReflect"
  >,
  environmentId: EnvironmentId,
) {
  const stateAtom = Atom.make(INITIAL_PAGE_STATE).pipe(Atom.withLabel("hindsight:state"));
  const update = (patch: Partial<HindsightPageState>) =>
    registry.update(stateAtom, (state) => ({ ...state, ...patch }));
  const { banksAtom, bankFor, memoriesAtom, statsAtom, refresh } = createHindsightQueries(
    registry,
    server,
    environmentId,
  );

  const pageAtom = Atom.make((get): HindsightPage => {
    const { selectedBank, ...state } = get(stateAtom);
    const banksResult = get(banksAtom);
    const banksData = AsyncResult.getOrElse(banksResult, () => null);
    const banks = banksData?.banks ?? NO_BANKS;
    const bank = bankFor(banksData, selectedBank);
    const memoriesResult =
      bank === null ? null : get(memoriesAtom(bank, { ...state, selectedBank }));
    const memories =
      memoriesResult === null ? null : AsyncResult.getOrElse(memoriesResult, () => null);
    // Counts belong to the bank, not the query, so browse and recall leave them be.
    const statsResult = bank === null ? null : get(statsAtom(bank));
    const stats = statsResult === null ? null : AsyncResult.getOrElse(statsResult, () => null);
    return {
      ...state,
      status: memories?.status ?? banksData?.status ?? null,
      banks,
      bank,
      memories: memories?.memories ?? NO_MEMORIES,
      hasMore: memories?.hasMore ?? false,
      // A failed read answers with `stats: null`: the counts go away and the list stays.
      stats: stats?.stats ?? null,
      isStatsPending: statsResult !== null && stats === null && statsResult._tag !== "Failure",
      isPending: (banksResult.waiting || memoriesResult?.waiting === true) && memories === null,
      failure:
        memoriesResult?._tag === "Failure"
          ? memoriesResult.cause
          : banksResult._tag === "Failure"
            ? banksResult.cause
            : null,
      allowed: {
        retain: get(server.hindsightRetain.permissionAtom(environmentId)),
        reflect: get(server.hindsightReflect.permissionAtom(environmentId)),
      },
    };
  }).pipe(Atom.withLabel("hindsight:page"));

  // Counted outside the atoms, so an answer that lands after the page closed still compares right.
  let bankPicks = 0;
  return {
    pageAtom,
    refresh: () => refresh(registry.get(pageAtom).bank, () => registry.get(stateAtom)),
    submitQuery: (query: string) => update({ submittedQuery: query.trim() }),
    selectPathway: (pathway: HindsightPathwayFilter) => update({ pathway }),
    selectBank: (selectedBank: HindsightBankId) => {
      bankPicks += 1;
      update({ selectedBank, reflection: null });
    },
    dismissReflection: () => update({ reflection: null }),
    /** How many memories the note became, or null when it was not saved. */
    retain: async (text: string): Promise<number | null> => {
      const { bank } = registry.get(pageAtom);
      const note = text.trim();
      if (bank === null || note === "") return null;
      update({ isRetaining: true });
      const result = await runAtomCommand(
        registry,
        server.hindsightRetain,
        { environmentId, input: { bank, text: note } },
        { reportFailure: false },
      );
      update({ isRetaining: false });
      if (result._tag !== "Success") return null;
      refresh(bank, () => registry.get(stateAtom));
      return result.value.itemsCount;
    },
    /** Resolves whether the answer is now in `reflection`. */
    reflect: async (): Promise<boolean> => {
      const { bank, isReflecting, submittedQuery } = registry.get(pageAtom);
      if (bank === null || isReflecting) return false;
      const askedAt = bankPicks;
      update({ isReflecting: true });
      const result = await runAtomCommand(
        registry,
        server.hindsightReflect,
        {
          environmentId,
          input: {
            bank,
            query: submittedQuery === "" ? HINDSIGHT_DEFAULT_REFLECT_QUERY : submittedQuery,
          },
        },
        { reportFailure: false },
      );
      update({ isReflecting: false });
      // The answer is about the bank it was asked of, which may not be the one shown any more.
      if (result._tag !== "Success" || askedAt !== bankPicks) return false;
      update({ reflection: result.value.text });
      // Reflecting writes mental models and can consolidate, so the counts move.
      registry.refresh(statsAtom(bank));
      return true;
    },
  };
}

export type HindsightSettingsPatch = {
  -readonly [K in keyof HindsightSettings]?: HindsightSettings[K];
};

export interface HindsightSettingsView {
  readonly summary: HindsightConnectionSummary;
  readonly note: string;
  readonly savedUrl: string;
  readonly savedBank: string;
  readonly hasSavedKey: boolean;
  readonly urlPlaceholder: string;
  readonly bankPlaceholder: string;
  readonly keyPlaceholder: string;
  /** Hands the server and bank back to Hermes; null while neither is overridden. */
  readonly resetLabel: string | null;
}

export const HINDSIGHT_URL_PLACEHOLDER = "http://127.0.0.1:8888";

/** One environment's Hindsight settings: each field overrides Hermes's own Hindsight config. */
export function describeHindsightSettings(
  saved: HindsightSettings,
  banks: HindsightBanksResult | null,
): HindsightSettingsView {
  const hermes = banks?.hermes ?? null;
  const savedUrl = saved.baseUrl ?? "";
  const savedBank = saved.defaultBank ?? "";
  const hasSavedKey = (saved.apiKey ?? "") !== "";
  return {
    summary: describeHindsightConnection(banks, { enabled: saved.enabled }),
    note:
      hermes === null
        ? "Hermes has no Hindsight config here. Enter the server this environment should use."
        : "Empty fields use Hermes' Hindsight config.",
    savedUrl,
    savedBank,
    hasSavedKey,
    urlPlaceholder: hermes?.baseUrl ?? HINDSIGHT_URL_PLACEHOLDER,
    bankPlaceholder: hermes?.bank ?? "Default bank",
    keyPlaceholder: hasSavedKey
      ? "Saved API key"
      : savedUrl === "" && hermes?.hasApiKey === true
        ? "Using Hermes' key"
        : "API key",
    resetLabel:
      savedUrl === "" && savedBank === ""
        ? null
        : hermes === null
          ? "Clear server and bank"
          : "Use Hermes' config",
  };
}

/** A connected environment, as the switch over all of them sees it. */
export interface HindsightMachine extends HindsightHandoffMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** Its connection is being read again; until then its server may be stale. */
  readonly refreshing: boolean;
  readonly writable: boolean;
  /** Whether this session may apply the wiring again, which saving settings does not cover. */
  readonly canApply: boolean;
  readonly state: HindsightAgentMemoryState | null;
  readonly summary: HindsightAgentMemorySummary;
  readonly unsupported: boolean;
}

export function createHindsightMachinesStore(
  registry: AtomRegistry.AtomRegistry,
  server: ServerAtoms<
    | "settingsValueAtom"
    | "hindsightBanks"
    | "hindsightAgentMemory"
    | "applyHindsightAgentMemory"
    | "updateSettings"
  >,
  sessionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<AuthSessionState, unknown>>,
  presentationsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, EnvironmentPresentation>>,
) {
  const savingAtom = Atom.make(false).pipe(Atom.withLabel("hindsight-machines:saving"));
  const banksAtom = (environmentId: EnvironmentId) =>
    server.hindsightBanks({ environmentId, input: {} });
  const machinesAtom = Atom.make((get): ReadonlyArray<HindsightMachine> =>
    [...get(presentationsAtom)].flatMap(([environmentId, presentation]) => {
      const { serverConfig } = presentation;
      if (presentation.connection.phase !== "connected" || serverConfig === null) return [];
      const sessionResult = get(sessionStateAtom(environmentId));
      const session = AsyncResult.getOrElse(sessionResult, () => null);
      const saved = (get(server.settingsValueAtom(environmentId)) ?? serverConfig.settings)
        .integrations.hindsight;
      const banksResult = get(banksAtom(environmentId));
      const connection = AsyncResult.getOrElse(banksResult, () => null)?.connection;
      const memoryResult = get(server.hindsightAgentMemory({ environmentId, input: {} }));
      const state = AsyncResult.getOrElse(memoryResult, () => null);
      return {
        environmentId,
        label: presentation.entry.target.label,
        writable:
          sessionResult._tag !== "Failure" &&
          session?.authenticated === true &&
          sessionGrantsScope(session, AuthSettingsWriteScope),
        canApply: get(server.applyHindsightAgentMemory.permissionAtom(environmentId)),
        enabled: saved.agentMemory,
        refreshing: banksResult.waiting,
        hasServer: connection === undefined ? null : connection !== null,
        serverUrl: connection?.baseUrl ?? null,
        savedUrl: saved.baseUrl ?? "",
        hasSavedKey: (saved.apiKey ?? "") !== "",
        serverHasKey: connection?.hasApiKey === true,
        state,
        summary: describeHindsightAgentMemory(state, { enabled: saved.agentMemory }),
        unsupported: state === null && memoryResult._tag === "Failure",
      };
    }),
  ).pipe(Atom.withLabel("hindsight-machines:machines"));

  const pageAtom = Atom.make((get) => {
    const machines = get(machinesAtom);
    const writable = machines.filter((machine) => machine.writable && !machine.unsupported);
    const overall = summarizeHindsightMachines(
      machines.map((machine) => ({
        enabled: machine.enabled,
        writable: machine.writable && !machine.unsupported,
        state: machine.state,
      })),
    );
    // The shared fields speak for every machine they write to.
    const shared = summarizeHindsightSharedSettings(writable);
    const handoff = planHindsightServerHandoff(
      { url: shared.url, hasKey: shared.hasKey },
      machines,
    );
    // Keys are routed by each machine's server, so nothing is written while one is stale.
    const busy =
      get(savingAtom) ||
      machines.some((machine) => machine.state?.applying === true || machine.refreshing);
    const editable = overall.canToggle && !busy;
    return {
      machines,
      writable,
      /** Also while switched off: cleanup that failed is retried the same way. */
      retryable: machines.filter((machine) => machine.summary.retryable),
      handoff,
      shared,
      busy,
      editable,
      checked: overall.checked,
      mixed: overall.mixed,
      canSwitch: editable && !writable.some((machine) => machine.hasServer === null),
      statusLabel: describeHindsightKeyWait(writable, handoff) ?? overall.label,
      urlPlaceholder: shared.urlsDiffer
        ? "Differs per machine"
        : (machines.find((machine) => machine.serverUrl !== null)?.serverUrl ??
          HINDSIGHT_URL_PLACEHOLDER),
      keyPlaceholder: shared.hasKey
        ? "Saved API key"
        : shared.keysElsewhere
          ? "Saved on some machines"
          : "API key (optional)",
    };
  }).pipe(Atom.withLabel("hindsight-machines:page"));

  return {
    pageAtom,
    /**
     * Makes one change on every machine this client may write to. A machine without a server is
     * handed the shared one, and a key entered here also finishes the machines that were waiting
     * for it. Each machine's server and key move together; see `hindsightSharedPatch`.
     * Resolves to null, or the machines it was not saved on.
     */
    write: async (write: HindsightSharedWrite): Promise<string | null> => {
      const { writable, handoff } = registry.get(pageAtom);
      if (
        write.kind === "apiKey" &&
        writable.every((machine) => hindsightSharedPatch(machine, handoff, write) === null)
      ) {
        return "No machine here uses that server, so the key was not saved.";
      }
      registry.set(savingAtom, true);
      const failed = await Promise.all(
        writable.map(async (machine) => {
          const patch = hindsightSharedPatch(machine, handoff, write);
          if (patch === null) return [];
          const result = await runAtomCommand(
            registry,
            server.updateSettings,
            {
              environmentId: machine.environmentId,
              input: { patch: { integrations: { hindsight: patch } } },
            },
            { label: "save Hindsight agent memory" },
          );
          return result._tag === "Success" ? [] : [machine.label];
        }),
      );
      // The server answers from its new settings on the next read; read now.
      for (const { environmentId } of writable) registry.refresh(banksAtom(environmentId));
      registry.set(savingAtom, false);
      const labels = failed.flat();
      return labels.length === 0 ? null : `Not saved on ${labels.join(", ")}. Try again.`;
    },
  };
}

/**
 * Whether a typed server URL still has to be saved: some machine is on another server, including
 * after a write that reached only some of them.
 */
export function hindsightServerUnsaved(
  page: {
    readonly shared: { readonly url: string };
    readonly writable: ReadonlyArray<Pick<HindsightMachine, "savedUrl" | "serverUrl">>;
  },
  draft: string | null,
): boolean {
  if (draft === null) return false;
  return draft.trim() === ""
    ? page.shared.url !== ""
    : page.writable.some((machine) => !isOnHindsightServer(machine, draft));
}

/** A machine's line under the switch. */
export function describeHindsightMachine(machine: HindsightMachine): string {
  if (!machine.writable && !machine.canApply) return "No access from this device";
  if (machine.unsupported) return "Update T3 Code on this machine";
  const { summary } = machine;
  if (summary.label !== null) {
    return summary.detail === null ? summary.label : `${summary.label} · ${summary.detail}`;
  }
  if (summary.agents.length === 0) return "Checking…";
  return summary.agents.map((agent) => agent.text).join(" · ");
}
