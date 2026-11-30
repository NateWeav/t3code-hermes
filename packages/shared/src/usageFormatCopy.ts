import type { UsageSource } from "@t3tools/contracts";
import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import {
  formatRelativeHourShort as formatRelativeHourShortWith,
  usageSourceMessages as usageSourceMessagesWith,
} from "./usageFormat.ts";
import type { MirroredUsage, UsageContractMismatch } from "./usageMerge.ts";

/** @public */
export function usageSourceMessages(
  sources: readonly UsageSource[],
  resolve: MFunctionType = mFallback,
): readonly string[] {
  return usageSourceMessagesWith(sources, (count) =>
    resolve(
      msg(
        "{count, plural, one {{count} malformed or inconsistent usage record was skipped; usage may be incomplete.} other {{count} malformed or inconsistent usage records were skipped; usage may be incomplete.}}",
        { count },
      ),
    ),
  );
}

/** @public */
export function formatUsageContractMismatch(
  environmentLabel: string,
  mismatch: Pick<UsageContractMismatch, "direction">,
  resolve: MFunctionType = mFallback,
): string {
  return mismatch.direction === "serverBehind"
    ? resolve(
        msg("{environment} runs an older server version and is excluded from totals.", {
          environment: environmentLabel,
        }),
      )
    : resolve(
        msg(
          "This client is older than the server on {environment}; its usage is excluded from totals.",
          { environment: environmentLabel },
        ),
      );
}

/**
 * The note for a machine whose usage is the copy a linked environment keeps of it. The age is
 * the copy's when it was reported, which needs no clock.
 * @public
 */
export function formatUsageMirror(
  mirror: Pick<MirroredUsage, "label" | "syncedAt" | "readAt">,
  resolve: MFunctionType = mFallback,
): string {
  const environment = mirror.label;
  // A copy made seconds ago reads as a minute old rather than as "0 minutes".
  const minutes =
    Math.max(1, Math.floor((Date.parse(mirror.readAt) - Date.parse(mirror.syncedAt)) / 60_000)) ||
    1;
  if (minutes < 60) {
    return resolve(
      msg(
        "Usage for {environment} is a saved copy from {count, plural, one {{count} minute} other {{count} minutes}} ago.",
        { environment, count: minutes },
      ),
    );
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 48) {
    return resolve(
      msg(
        "Usage for {environment} is a saved copy from {count, plural, one {{count} hour} other {{count} hours}} ago.",
        { environment, count: hours },
      ),
    );
  }
  return resolve(
    msg(
      "Usage for {environment} is a saved copy from {count, plural, one {{count} day} other {{count} days}} ago.",
      { environment, count: Math.floor(hours / 24) },
    ),
  );
}

/** @public */
export function formatRelativeHourShort(
  hourStart: string,
  relativeTo: string,
  timeZone?: string,
  hour12 = true,
  resolve: MFunctionType = mFallback,
  locale?: string,
): string {
  return formatRelativeHourShortWith(
    hourStart,
    relativeTo,
    timeZone,
    hour12,
    (hour, daysAgo) =>
      daysAgo === 0
        ? resolve(msg("{hour} today", { hour }))
        : resolve(msg("{hour} yesterday", { hour })),
    locale,
  );
}
