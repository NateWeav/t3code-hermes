import type { UsageSource } from "@t3tools/contracts/usage";
import { mSource, msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  formatRelativeHourShort as formatRelativeHourShortWith,
  formatUsd,
  usageSourceMessages as usageSourceMessagesWith,
} from "./usageFormat.ts";
import type { CostQuality, MirroredUsage, UsageContractMismatch } from "./usageMerge.ts";

/** @public */
export function formatCacheSavings(quality: CostQuality, resolve: M, locale: string): string {
  if (quality.cacheSavingsStatus === "unavailable") return resolve(msg("Unavailable"));
  const amount = formatUsd(quality.cacheSavingsUsd, locale);
  return quality.cacheSavingsStatus === "partial" ? resolve(msg`${{ amount }} (partial)`) : amount;
}

/** @public */
export function usageSourceMessages(
  sources: readonly UsageSource[],
  resolve: M = mSource,
): readonly string[] {
  return usageSourceMessagesWith(sources, (count) =>
    resolve(
      msg`${plural(
        { count },
        {
          one: part`${{ count }} malformed or inconsistent usage record was skipped; usage may be incomplete.`,
          other: part`${{ count }} malformed or inconsistent usage records were skipped; usage may be incomplete.`,
        },
      )}`,
    ),
  );
}

/** @public */
export function formatUsageContractMismatch(
  environmentLabel: string,
  mismatch: Pick<UsageContractMismatch, "direction">,
  resolve: M = mSource,
): string {
  return mismatch.direction === "serverBehind"
    ? resolve(
        msg`${{ environment: environmentLabel }} runs an older server version and is excluded from totals.`,
      )
    : resolve(
        msg`This client is older than the server on ${{ environment: environmentLabel }}; its usage is excluded from totals.`,
      );
}

/**
 * The note for a machine whose usage is the copy a linked environment keeps of it. The age is
 * the copy's when it was reported, which needs no clock.
 * @public
 */
export function formatUsageMirror(
  mirror: Pick<MirroredUsage, "label" | "syncedAt" | "readAt">,
  resolve: M = mSource,
): string {
  const environment = mirror.label;
  // A copy made seconds ago reads as a minute old rather than as "0 minutes".
  const minutes =
    Math.max(1, Math.floor((Date.parse(mirror.readAt) - Date.parse(mirror.syncedAt)) / 60_000)) ||
    1;
  if (minutes < 60) {
    return resolve(
      msg`Usage for ${{ environment }} is a saved copy from ${plural(
        { count: minutes },
        {
          one: part`${{ count: minutes }} minute`,
          other: part`${{ count: minutes }} minutes`,
        },
      )} ago.`,
    );
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 48) {
    return resolve(
      msg`Usage for ${{ environment }} is a saved copy from ${plural(
        { count: hours },
        {
          one: part`${{ count: hours }} hour`,
          other: part`${{ count: hours }} hours`,
        },
      )} ago.`,
    );
  }
  return resolve(
    msg`Usage for ${{ environment }} is a saved copy from ${plural(
      { count: Math.floor(hours / 24) },
      {
        one: part`${{ count: Math.floor(hours / 24) }} day`,
        other: part`${{ count: Math.floor(hours / 24) }} days`,
      },
    )} ago.`,
  );
}

/** @public */
export function formatRelativeHourShort(
  hourStart: string,
  relativeTo: string,
  timeZone?: string,
  hour12 = true,
  resolve: M = mSource,
  locale?: string,
): string {
  return formatRelativeHourShortWith(
    hourStart,
    relativeTo,
    timeZone,
    hour12,
    (hour, daysAgo) =>
      daysAgo === 0 ? resolve(msg`${{ hour }} today`) : resolve(msg`${{ hour }} yesterday`),
    locale,
  );
}
