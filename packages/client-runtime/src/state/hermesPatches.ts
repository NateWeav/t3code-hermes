/**
 * Wording for the Hermes Patches tab, shared by web and mobile.
 *
 * @module state/hermesPatches
 */
import {
  describeParkedHermesEdits,
  type HermesGatewayStatus,
  type HermesPatch,
  type HermesPatchMisfitReason,
  type HermesPatchState,
  type HermesPatchesSnapshot,
  type HermesPatchUpdateHermesResult,
} from "@t3tools/contracts/hermesPatches";
import type { ServerProvider, ServerProviderPatchAdvisory } from "@t3tools/contracts/server";
import { type M, mSource, msg, part, plural } from "gt-i18n";

import type { HermesCronStatusTone } from "./hermesCron.ts";
import { isProviderUpdateActive } from "../providerUpdate.ts";

export const HERMES_PATCH_STATE_LABELS: Record<HermesPatchState, string> = {
  applied: "Applied",
  notApplied: "Not applied",
  doesNotApply: "Doesn't apply",
};

/** The chip tone of each state, in the scheduled tasks' own tones. */
export const HERMES_PATCH_STATE_TONES: Record<HermesPatchState, HermesCronStatusTone> = {
  applied: "ok",
  notApplied: "idle",
  doesNotApply: "paused",
};

/** One line under a patch saying what its state means for the user. */
export const HERMES_PATCH_STATE_HINTS: Record<HermesPatchState, string> = {
  applied: "Hermes has this change. New Hermes sessions use it.",
  notApplied: "Applies cleanly. Hermes does not have this change yet.",
  doesNotApply:
    "Made for a different Hermes version. Update Hermes; if it still doesn't apply, the patch needs a rebase in T3 Code.",
};

/** Why a patch doesn't apply, replacing the generic hint when the server says. */
export const HERMES_PATCH_REASON_HINTS: Record<HermesPatchMisfitReason, string> = {
  hermesTooOld: "Hermes is older than this patch. Update Hermes to apply it.",
  awaitingPatchUpdate:
    "Waiting for a T3 Code update. Hermes has moved past this patch, so it needs a rebased version.",
  localChanges:
    "Local changes in the files this patch touches. Commit or discard them in the Hermes checkout.",
  needsEarlierPatches: "Builds on patches listed before it. Apply those first, or use Apply all.",
};

const ADVISORY_TITLES_SHOWN = 3;

/**
 * The notice shown where someone uses a Hermes that lacks its patches. `action` is the label of the
 * one button that fixes it (`hermesPatchRestore`), or null when nothing in T3 Code can yet; only
 * then is hiding it for now enough, since a fix may still arrive. `failureTitle` heads the error
 * when that button fails.
 */
export function describeHermesPatchAdvisory(
  advisory: ServerProviderPatchAdvisory,
  resolve: M = mSource,
): {
  readonly title: string;
  readonly message: string;
  readonly action: string | null;
  readonly failureTitle: string;
} {
  const count = advisory.missing.length;
  const shown = advisory.missing.slice(0, ADVISORY_TITLES_SHOWN).join(", ");
  const features =
    count > ADVISORY_TITLES_SHOWN ? `${shown} +${count - ADVISORY_TITLES_SHOWN}` : shown;
  const title = resolve(
    msg`Hermes is missing ${plural({ count }, { one: part`${{ count }} T3 Code patch`, other: part`${{ count }} T3 Code patches` })}`,
  );
  // The update itself may have worked, so this does not say that it failed.
  const failureTitle =
    advisory.remedy === "updateHermes"
      ? resolve(msg("Hermes update not finished"))
      : resolve(msg("Hermes patches not applied"));
  switch (advisory.remedy) {
    case "apply":
      return {
        title,
        failureTitle,
        message: resolve(
          msg`Limited until fixed: ${{ features }}. Applying restarts the Hermes gateway once its current work is done.`,
        ),
        action: resolve(msg("Apply patches")),
      };
    case "updateHermes":
      return {
        title,
        failureTitle,
        message: resolve(
          msg`Limited until fixed: ${{ features }}. This needs a newer Hermes. Updating restarts the Hermes gateway once its current work is done.`,
        ),
        action: resolve(msg("Update Hermes")),
      };
    case "localChanges":
      return {
        title,
        failureTitle,
        message: resolve(
          msg`Limited until fixed: ${{ features }}. Your own edits are in the same files. Commit or discard them in the Hermes checkout.`,
        ),
        action: null,
      };
    case "t3Update":
      return {
        title,
        failureTitle,
        message: resolve(
          msg`Limited until fixed: ${{ features }}. Hermes has moved past these patches. A T3 Code update will bring ones that fit.`,
        ),
        action: null,
      };
  }
}

/**
 * Shown beside "Don't show again", which takes one tap and has no undo of its own. For clients that
 * have the Patches page.
 */
export const describeHermesPatchDismissal = (resolve: M = mSource): string =>
  resolve(
    msg(
      "“Don't show again” leaves these patches off. You can still apply them in Settings → Hermes.",
    ),
  );

/** Identifies one advisory, so hiding it lasts until what is missing changes. */
export const hermesPatchAdvisoryKey = (instanceId: string, advisory: ServerProviderPatchAdvisory) =>
  [instanceId, "patches", advisory.remedy, ...advisory.missing].join("\u0000");

/** What is left to do by hand after a restore, or null: a gateway T3 Code cannot restart. */
export const describeHermesRestoreFollowUp = (snapshot: HermesPatchesSnapshot) =>
  snapshot.gateway?.state === "outdated" && !snapshot.gateway.canRestart
    ? (describeHermesGateway(snapshot.gateway, null)?.text ?? null)
    : null;

/** What the patch is for, or that current Hermes no longer needs it. */
export function describeHermesPatchNeed(patch: HermesPatch): string {
  return patch.retired === true
    ? "No longer needed: current Hermes handles this itself."
    : `Needed for ${patch.neededFor}`;
}

/** The line under a patch: its reason when it doesn't apply and the server gave one. */
export function describeHermesPatchHint(patch: HermesPatch): string {
  if (patch.retired === true) return "Remove it, or Update Hermes, which takes it off for good.";
  return patch.state === "doesNotApply" && patch.reason !== undefined
    ? HERMES_PATCH_REASON_HINTS[patch.reason]
    : HERMES_PATCH_STATE_HINTS[patch.state];
}

/**
 * Apply all: every patch that fits, one at a time in stack order. Applying one can make the next
 * fit, so each pick comes from a fresh read. The first failure stops the run.
 */
export async function applyEveryFittingHermesPatch<Failure>(options: {
  readonly read: () => HermesPatchesSnapshot | null;
  /** Null on success. */
  readonly apply: (patch: HermesPatch) => Promise<Failure | null>;
}): Promise<{
  readonly applied: ReadonlyArray<HermesPatch>;
  readonly failed: { readonly patch: HermesPatch; readonly failure: Failure } | null;
}> {
  const applied: HermesPatch[] = [];
  for (;;) {
    const next = options
      .read()
      ?.patches.find(
        (patch) => patch.state === "notApplied" && !applied.some((done) => done.id === patch.id),
      );
    if (next === undefined) return { applied, failed: null };
    const failure = await options.apply(next);
    if (failure !== null) return { applied, failed: { patch: next, failure } };
    applied.push(next);
  }
}

/** Whether to offer Update Hermes: it can run, and it would make a patch fit or retire one. */
export function shouldOfferHermesUpdate(snapshot: HermesPatchesSnapshot): boolean {
  return (
    snapshot.canUpdateHermes === true &&
    snapshot.patches.some((patch) => patch.reason === "hermesTooOld" || patch.retired === true)
  );
}

export const HERMES_UPDATE_LABEL = "Update Hermes";
export const HERMES_UPDATE_PENDING_LABEL = "Updating Hermes…";
export const HERMES_UPDATE_DESCRIPTION =
  "Removes T3 Code's patches, updates Hermes, then puts back each one that fits. Your own edits to the checkout are carried over.";

/** The step a Hermes update is at, whichever client or page started it, or null when none runs. */
export function describeHermesUpdateProgress(
  providers: ReadonlyArray<ServerProvider> | null,
): string | null {
  const updating = providers?.find(
    (provider) => provider.driver === "hermes" && isProviderUpdateActive(provider),
  );
  return updating === undefined
    ? null
    : (updating.updateState?.message ?? HERMES_UPDATE_PENDING_LABEL);
}

/** One line saying what Update Hermes did, built from the server's summary. */
export function describeHermesUpdateResult(
  result: HermesPatchUpdateHermesResult,
  resolve: M = mSource,
): string {
  const titleOf = (id: string) =>
    result.snapshot.patches.find((patch) => patch.id === id)?.title ?? id;
  const list = (ids: ReadonlyArray<string>) => ids.map(titleOf).join(", ");
  const parts: string[] = [];
  if (result.updateFailed) {
    const lastLine = result.failureOutput
      ?.split("\n")
      .map((line) => line.trim())
      .findLast((line) => line.length > 0);
    parts.push(
      lastLine === undefined
        ? "Hermes could not be updated."
        : `Hermes could not be updated: ${lastLine.replace(/[.:]$/, "")}.`,
    );
  } else if (
    result.previousHeadCommit !== null &&
    result.previousHeadCommit === result.snapshot.headCommit
  ) {
    parts.push("Hermes was already up to date.");
  } else {
    parts.push(
      result.snapshot.headCommit === undefined
        ? "Hermes updated."
        : `Hermes updated to ${result.snapshot.headCommit}.`,
    );
  }
  if (result.reapplied.length > 0) parts.push(`Reapplied: ${list(result.reapplied)}.`);
  if (result.awaitingPatchUpdate.length > 0) {
    parts.push(`Waiting for a T3 Code update: ${list(result.awaitingPatchUpdate)}.`);
  }
  if (result.notReapplied.length > 0) parts.push(`Not reapplied: ${list(result.notReapplied)}.`);
  if (result.parkedLocalChanges !== undefined) {
    parts.push(describeParkedHermesEdits(result.parkedLocalChanges));
  }
  if (result.fullUpdateReason !== undefined) {
    parts.push(`${resolve(msg("Used Hermes's slower full update."))} ${result.fullUpdateReason}`);
  }
  return parts.join(" ");
}

/** Why there is nothing to show, or null when the checkout was read. */
export function describeHermesPatchesUnavailable(
  snapshot: HermesPatchesSnapshot,
): { readonly title: string; readonly description: string } | null {
  switch (snapshot.availability) {
    case "ready":
      return null;
    case "providerDisabled":
      return {
        title: "Hermes is not enabled",
        description: "Enable the Hermes provider in this environment to manage its patches.",
      };
    case "hermesNotFound":
      return {
        title: "Hermes was not found",
        description: "The Hermes binary configured for this environment could not be found.",
      };
    case "notGitCheckout":
      return {
        title: "Hermes is not a git checkout",
        description:
          "Patches apply to a git checkout of Hermes. This install came from a package manager or image, so its patches have to come from there.",
      };
  }
}

/**
 * What to say about the Hermes gateway, or null when there is nothing to do:
 * no gateway is running, or it already runs the current code. `restart` says
 * whether to offer the restart button.
 */
export function describeHermesGateway(
  gateway: HermesGatewayStatus | null,
  restartFailure: string | null,
): { readonly tone: "warning" | "info"; readonly text: string; readonly restart: boolean } | null {
  if (gateway === null) {
    // A restart that stopped the gateway and never brought it back. There is
    // nothing left to restart, so the failure itself says how to start it.
    return restartFailure === null
      ? null
      : { tone: "warning", text: `The gateway restart failed: ${restartFailure}`, restart: false };
  }
  if (gateway.state === "restarting") {
    return {
      tone: "info",
      text: "Restarting the Hermes gateway. It finishes the chats, tasks, and webhook runs it is working on first.",
      restart: false,
    };
  }
  if (restartFailure !== null) {
    return {
      tone: "warning",
      text: `The gateway restart failed: ${restartFailure}`,
      restart: gateway.canRestart,
    };
  }
  if (gateway.state === "upToDate") return null;
  if (!gateway.canRestart) {
    return {
      tone: "warning",
      text: "The Hermes gateway is running code from before these changes. It does not run as a service, so restart it where it was started.",
      restart: false,
    };
  }
  return {
    tone: "warning",
    text: "The Hermes gateway is running code from before these changes. Restart it so messaging, scheduled tasks, and webhooks use them.",
    restart: true,
  };
}

/** The server's reason when it gave one, else a generic line. */
export function describeHermesPatchFailure(failure: unknown, fallback: string): string {
  if (
    typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    failure._tag === "HermesPatchError" &&
    "detail" in failure &&
    typeof failure.detail === "string"
  ) {
    return failure.detail;
  }
  return fallback;
}
