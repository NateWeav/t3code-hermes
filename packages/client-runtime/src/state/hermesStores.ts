/**
 * What the mobile clients' Hermes pages do, without rendering: each store reads one environment's
 * Hermes data and tracks the changes an open page has in flight. Create one per mounted page; its
 * atoms go away with it, except patch changes, which run on.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HermesCronJob, HermesCronJobId } from "@t3tools/contracts/hermesCron";
import type {
  HermesMemoryMutateInput,
  HermesMemorySnapshot,
  HermesMemoryTarget,
} from "@t3tools/contracts/hermesMemory";
import type { HermesPatchesSnapshot, HermesPatchId } from "@t3tools/contracts/hermesPatches";
import type { M } from "gt-i18n";
import type { ServerProvider } from "@t3tools/contracts/server";
import type * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { describeHermesCronEmptyState, type HermesCronEmptyState } from "./hermesCron.ts";
import {
  applyEveryFittingHermesPatch,
  describeHermesPatchFailure,
  describeHermesUpdateResult,
} from "./hermesPatches.ts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";

type ServerAtoms<Key extends keyof ReturnType<typeof createServerEnvironmentAtoms>> = Pick<
  ReturnType<typeof createServerEnvironmentAtoms>,
  Key
>;

/** Pages say what went wrong themselves, in their own alert or beside the draft. */
const QUIET = { reportFailure: false } as const;

export interface HermesEnvironmentOption {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/** The environments whose Hermes provider is on. Hermes is built in, so every one lists it. */
export function hermesEnvironmentOptions(
  configs: ReadonlyMap<
    EnvironmentId,
    {
      readonly environment: { readonly label: string };
      readonly providers: ReadonlyArray<Pick<ServerProvider, "driver" | "enabled">>;
    }
  >,
): ReadonlyArray<HermesEnvironmentOption> {
  const options: HermesEnvironmentOption[] = [];
  for (const [environmentId, config] of configs) {
    if (config.providers.some((provider) => provider.driver === "hermes" && provider.enabled)) {
      options.push({ environmentId, label: config.environment.label });
    }
  }
  return options.sort((left, right) => left.label.localeCompare(right.label));
}

const NO_JOBS: ReadonlyArray<HermesCronJob> = [];
const NO_JOB_IDS: ReadonlySet<HermesCronJobId> = new Set();

/** What this session may change; each flag follows its own command. */
type Allowed<Action extends string> = { readonly [K in Action]: boolean };

export interface HermesCronPage {
  readonly jobs: ReadonlyArray<HermesCronJob>;
  readonly runHistoryUnavailable: boolean;
  readonly pendingJobIds: ReadonlySet<HermesCronJobId>;
  readonly isPending: boolean;
  /** Why the tasks could not be read, while there is no earlier answer to show. */
  readonly failure: Cause.Cause<unknown> | null;
  readonly emptyState: HermesCronEmptyState | null;
  readonly allowed: Allowed<"setEnabled" | "setMuted">;
}

export function createHermesCronStore(
  registry: AtomRegistry.AtomRegistry,
  server: ServerAtoms<"hermesCron" | "hermesCronSetEnabled" | "hermesCronSetMuted">,
  environmentId: EnvironmentId,
) {
  const queryAtom = server.hermesCron({ environmentId, input: {} });
  const pendingJobIdsAtom = Atom.make(NO_JOB_IDS).pipe(Atom.withLabel("hermes-cron:pending"));
  const pageAtom = Atom.make((get): HermesCronPage => {
    const result = get(queryAtom);
    const snapshot = AsyncResult.getOrElse(result, () => null)?.snapshot ?? null;
    return {
      jobs: snapshot?.jobs ?? NO_JOBS,
      runHistoryUnavailable: snapshot?.runHistoryAvailable === false && snapshot.jobs.length > 0,
      pendingJobIds: get(pendingJobIdsAtom),
      isPending: result.waiting && snapshot === null,
      failure: snapshot === null && result._tag === "Failure" ? result.cause : null,
      emptyState: describeHermesCronEmptyState(snapshot),
      allowed: {
        setEnabled: get(server.hermesCronSetEnabled.permissionAtom(environmentId)),
        setMuted: get(server.hermesCronSetMuted.permissionAtom(environmentId)),
      },
    };
  }).pipe(Atom.withLabel("hermes-cron:page"));

  /** Resolves whether the environment accepted the change. */
  const change = async (
    jobId: HermesCronJobId,
    run: () => Promise<AtomCommandResult<unknown, unknown>>,
  ): Promise<boolean> => {
    registry.update(pendingJobIdsAtom, (current) => new Set(current).add(jobId));
    const result = await run();
    registry.update(
      pendingJobIdsAtom,
      (current) => new Set([...current].filter((id) => id !== jobId)),
    );
    return result._tag === "Success";
  };

  return {
    pageAtom,
    refresh: () => registry.refresh(queryAtom),
    setEnabled: (jobId: HermesCronJobId, enabled: boolean) =>
      change(jobId, () =>
        runAtomCommand(
          registry,
          server.hermesCronSetEnabled,
          { environmentId, input: { jobId, enabled } },
          QUIET,
        ),
      ),
    setMuted: (jobId: HermesCronJobId, muted: boolean) =>
      change(jobId, () =>
        runAtomCommand(
          registry,
          server.hermesCronSetMuted,
          { environmentId, input: { jobId, muted } },
          QUIET,
        ),
      ),
  };
}

export interface HermesMemoryPage {
  readonly snapshot: HermesMemorySnapshot | null;
  readonly failure: Cause.Cause<unknown> | null;
  readonly pendingTarget: HermesMemoryTarget | null;
  readonly allowed: Allowed<"mutate">;
}

export function createHermesMemoryStore(
  registry: AtomRegistry.AtomRegistry,
  server: ServerAtoms<"hermesMemory" | "hermesMemoryMutate">,
  environmentId: EnvironmentId,
) {
  const queryAtom = server.hermesMemory({ environmentId, input: {} });
  const pendingTargetAtom = Atom.make<HermesMemoryTarget | null>(null).pipe(
    Atom.withLabel("hermes-memory:pending"),
  );
  const pageAtom = Atom.make((get): HermesMemoryPage => {
    const result = get(queryAtom);
    return {
      snapshot: AsyncResult.getOrElse(result, () => null),
      failure: result._tag === "Failure" ? result.cause : null,
      pendingTarget: get(pendingTargetAtom),
      allowed: { mutate: get(server.hermesMemoryMutate.permissionAtom(environmentId)) },
    };
  }).pipe(Atom.withLabel("hermes-memory:page"));

  return {
    pageAtom,
    refresh: () => registry.refresh(queryAtom),
    /** Resolves to null once saved, or the reason for the editor, which keeps its draft. */
    mutate: async (input: HermesMemoryMutateInput): Promise<string | null> => {
      if (registry.get(pendingTargetAtom) !== null) {
        return "Wait for the current memory change to finish.";
      }
      registry.set(pendingTargetAtom, input.target);
      const result = await runAtomCommand(
        registry,
        server.hermesMemoryMutate,
        { environmentId, input },
        QUIET,
      );
      registry.set(pendingTargetAtom, null);
      registry.refresh(queryAtom);
      if (result._tag === "Success") return null;
      if (isAtomCommandInterrupted(result)) {
        return "The request was interrupted. Your draft has been kept.";
      }
      const error = squashAtomCommandFailure(result);
      return error instanceof Error ? error.message : "The environment could not save this change.";
    },
  };
}

interface HermesPatchWork {
  readonly changingPatchId: HermesPatchId | null;
  readonly applyingAll: boolean;
  readonly updating: boolean;
  readonly requestingRestart: boolean;
  /** What the last Update Hermes did. */
  readonly updateSummary: string | null;
}

const NO_PATCH_WORK: HermesPatchWork = {
  changingPatchId: null,
  applyingAll: false,
  updating: false,
  requestingRestart: false,
  updateSummary: null,
};

/** Kept alive per environment: an update outlives the page that started it, which must show it again. */
const patchWorkAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make(NO_PATCH_WORK).pipe(
    Atom.keepAlive,
    Atom.withLabel(`hermes-patches:work:${environmentId}`),
  ),
);

export interface HermesPatchesPage extends HermesPatchWork {
  readonly snapshot: HermesPatchesSnapshot | null;
  readonly isPending: boolean;
  readonly failure: Cause.Cause<unknown> | null;
  /** The checkout is changing, so nothing else may change it. */
  readonly busy: boolean;
  readonly restarting: boolean;
  readonly updateProgress: string | null;
  readonly allowed: Allowed<"apply" | "remove" | "updateHermes" | "restartGateway">;
}

type HermesPatchCommands =
  | "hermesPatchApply"
  | "hermesPatchRevert"
  | "hermesPatchUpdateHermes"
  | "hermesGatewayRestart";

export function hermesPatchPermissions(
  get: Atom.AtomContext,
  server: ServerAtoms<HermesPatchCommands>,
  environmentId: EnvironmentId | null,
) {
  return {
    apply: get(server.hermesPatchApply.permissionAtom(environmentId)),
    remove: get(server.hermesPatchRevert.permissionAtom(environmentId)),
    updateHermes: get(server.hermesPatchUpdateHermes.permissionAtom(environmentId)),
    restartGateway: get(server.hermesGatewayRestart.permissionAtom(environmentId)),
  };
}

/**
 * Every action resolves to null on success, or the reason to show when it failed. The checkout is
 * the source of truth, so each one reads it again however it ended.
 */
export function createHermesPatchesStore(
  registry: AtomRegistry.AtomRegistry,
  server: ServerAtoms<"hermesPatches" | "hermesUpdateProgressAtom" | HermesPatchCommands>,
  environmentId: EnvironmentId,
) {
  const queryAtom = server.hermesPatches({ environmentId, input: {} });
  const workAtom = patchWorkAtom(environmentId);
  const pageAtom = Atom.make((get): HermesPatchesPage => {
    const result = get(queryAtom);
    const snapshot = AsyncResult.getOrElse(result, () => null);
    const work = get(workAtom);
    const updateProgress = get(server.hermesUpdateProgressAtom(environmentId));
    const updating = work.updating || updateProgress !== null;
    return {
      ...work,
      updating,
      updateProgress,
      snapshot,
      isPending: result.waiting && snapshot === null,
      failure: snapshot === null && result._tag === "Failure" ? result.cause : null,
      busy: work.changingPatchId !== null || work.applyingAll || updating,
      restarting: snapshot?.gateway?.state === "restarting",
      allowed: hermesPatchPermissions(get, server, environmentId),
    };
  }).pipe(Atom.withLabel("hermes-patches:page"));

  const refresh = () => registry.refresh(queryAtom);
  const track = (patch: Partial<HermesPatchWork>) =>
    registry.update(workAtom, (work) => ({ ...work, ...patch }));
  const failureText = (result: AtomCommandResult<unknown, unknown>, fallback: string) =>
    result._tag === "Success" || isAtomCommandInterrupted(result)
      ? null
      : describeHermesPatchFailure(squashAtomCommandFailure(result), fallback);
  const CHANGE_FAILED = "The Hermes checkout could not be changed.";

  return {
    pageAtom,
    refresh,
    change: async (patchId: HermesPatchId, direction: "apply" | "remove") => {
      if (registry.get(pageAtom).busy) return null;
      track({ changingPatchId: patchId });
      const result = await runAtomCommand(
        registry,
        direction === "apply" ? server.hermesPatchApply : server.hermesPatchRevert,
        { environmentId, input: { patchId } },
        QUIET,
      );
      track({ changingPatchId: null });
      refresh();
      return failureText(result, CHANGE_FAILED);
    },
    applyAll: async () => {
      const page = registry.get(pageAtom);
      if (page.busy) return null;
      track({ applyingAll: true });
      // Each apply answers with the checkout as it now stands, which picks the next patch.
      let latest = page.snapshot;
      const { failed } = await applyEveryFittingHermesPatch({
        read: () => latest,
        apply: async (patch) => {
          track({ changingPatchId: patch.id });
          const result = await runAtomCommand(
            registry,
            server.hermesPatchApply,
            { environmentId, input: { patchId: patch.id } },
            QUIET,
          );
          track({ changingPatchId: null });
          if (result._tag !== "Success") return result;
          latest = result.value;
          // So each row shows Applied as it lands, not only once the run ends.
          refresh();
          return null;
        },
      });
      track({ applyingAll: false });
      refresh();
      const reason = failed === null ? null : failureText(failed.failure, CHANGE_FAILED);
      return failed === null || reason === null ? null : `${failed.patch.title}: ${reason}`;
    },
    /** A finished update leaves what it did in `updateSummary`. */
    updateHermes: async (resolve: M) => {
      if (registry.get(pageAtom).busy) return null;
      track({ updating: true, updateSummary: null });
      const result = await runAtomCommand(
        registry,
        server.hermesPatchUpdateHermes,
        { environmentId, input: {} },
        QUIET,
      );
      track({
        updating: false,
        updateSummary:
          result._tag === "Success" ? describeHermesUpdateResult(result.value, resolve) : null,
      });
      refresh();
      return failureText(result, "Hermes could not be updated.");
    },
    /** Resolves once the restart started. The query re-reads itself when it ends. */
    restartGateway: async () => {
      const page = registry.get(pageAtom);
      if (page.busy || page.requestingRestart || page.restarting) return null;
      track({ requestingRestart: true });
      const result = await runAtomCommand(
        registry,
        server.hermesGatewayRestart,
        { environmentId, input: {} },
        QUIET,
      );
      track({ requestingRestart: false });
      refresh();
      return failureText(result, "The Hermes gateway could not be restarted.");
    },
  };
}
