import { msg, useGT, useMessages } from "gt-react";
import { PauseIcon, TriangleAlertIcon } from "lucide-react";

import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import type { UsageAlert } from "../../usageAlerts";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ComposerBanner } from "./ComposerBanner";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

/**
 * Fork: the usage alert above the composer. Its meters copy the thread details Usage card's
 * pills, and Pause is the composer's own Stop.
 */
export function usageAlertBannerItem(
  {
    alert,
    providerLabel,
    showUsed,
    canPause,
    onPause,
    onDismiss,
  }: {
    readonly alert: UsageAlert;
    readonly providerLabel: string;
    readonly showUsed: boolean;
    readonly canPause: boolean;
    readonly onPause: () => void;
    readonly onDismiss: () => void;
  },
  resolve: MessageResolver,
): ComposerBannerStackItem {
  const out = alert.level === "out";
  return {
    id: `usage-alert:${alert.level}:${alert.windows.map((window) => window.id).join(",")}`,
    variant: out ? "error" : "warning",
    icon: <TriangleAlertIcon />,
    title: out
      ? resolve(msg`${{ provider: providerLabel }} is out of usage`)
      : resolve(msg`${{ provider: providerLabel }} is running low on usage`),
    description: resolve(
      out
        ? msg("Nothing more runs on this limit until it resets.")
        : msg("Pause now to keep what's left for later."),
    ),
    actions: canPause ? (
      <Button size="xs" variant="ghost" onClick={onPause}>
        <PauseIcon aria-hidden />
        {resolve(msg("Pause"))}
      </Button>
    ) : undefined,
    dismissLabel: resolve(msg("Dismiss usage alert")),
    onDismiss,
    children: <UsageAlertMeters alert={alert} showUsed={showUsed} />,
  };
}

function UsageAlertMeters({
  alert,
  showUsed,
}: {
  readonly alert: UsageAlert;
  readonly showUsed: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <ComposerBanner.Body className="flex flex-wrap gap-x-3 gap-y-1 pt-1 pb-1.5 pe-2 text-xs">
      {alert.windows.map((window) => {
        const displayed = showUsed ? 100 - window.left : window.left;
        const tone = window.left <= 0 ? "error" : "warning";
        const label = showUsed
          ? gt`${{ label: window.label }}: ${{ used: displayed }}% used`
          : gt`${{ label: window.label }}: ${{ left: displayed }}% left`;
        return (
          <SharedTooltipTrigger
            key={window.id}
            label={m(msg`Alerts at ${{ threshold: window.threshold }}% left`)}
            render={
              <span
                role="meter"
                aria-label={label}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={displayed}
                className="relative isolate flex min-h-8 min-w-[min(7rem,100%)] grow basis-[45%] items-center justify-between gap-1 rounded-md px-2 py-1 text-foreground/80"
              >
                <span
                  aria-hidden
                  className="pointer-events-none absolute inset-0 -z-10 overflow-hidden rounded-[inherit] bg-foreground/[0.035] dark:bg-foreground/[0.055]"
                >
                  <span
                    className={cn(
                      "absolute inset-y-0 start-0",
                      tone === "error" ? "bg-error/15" : "bg-warning/15",
                    )}
                    style={{ width: `${displayed}%` }}
                  />
                </span>
                <span className="min-w-0 truncate">{window.label}</span>
                <span
                  className={cn(
                    "inline-flex shrink-0 items-center font-medium tabular-nums light:brightness-85",
                    tone === "error" ? "text-error-foreground" : "text-warning-foreground",
                  )}
                >
                  {displayed}%
                </span>
              </span>
            }
          />
        );
      })}
    </ComposerBanner.Body>
  );
}
