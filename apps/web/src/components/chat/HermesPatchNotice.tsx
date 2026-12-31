import {
  describeHermesPatchAdvisory,
  describeHermesPatchDismissal,
  describeHermesPatchFailure,
  describeHermesRestoreFollowUp,
} from "@t3tools/client-runtime/state/hermes-patches";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderPatchAdvisory } from "@t3tools/contracts/server";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { InfoIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { useEnvironmentConnected } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button, InlineButton } from "../ui/button";
import { toastManager } from "../ui/toast";

/** Says a Hermes lacks its T3 Code patches, with the one button that fixes it. */
export function HermesPatchNotice(props: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly advisory: ServerProviderPatchAdvisory;
  readonly onHide: () => void;
}) {
  const { environmentId, instanceId } = props;
  const gt = useGT();
  const navigate = useNavigate();
  const m = useMessages();
  const { title, message, action, failureTitle } = describeHermesPatchAdvisory(props.advisory, m);
  const canChange = useAtomValue(
    serverEnvironment.hermesPatchRestore.permissionAtom(environmentId),
  );
  const restore = useAtomCommand(serverEnvironment.hermesPatchRestore, { reportFailure: false });
  const dismiss = useAtomCommand(serverEnvironment.hermesPatchDismiss, { reportFailure: false });
  const connected = useEnvironmentConnected(environmentId);
  const [busy, setBusy] = useState(false);
  const [dismissing, setDismissing] = useState(false);

  const fix = async () => {
    setBusy(true);
    const result = await restore({ environmentId, input: { instanceId } });
    setBusy(false);
    if (result._tag === "Success") {
      const followUp = describeHermesRestoreFollowUp(result.value);
      if (followUp !== null) toastManager.add({ type: "warning", title: followUp });
    } else if (!isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title: failureTitle,
        description: describeHermesPatchFailure(
          squashAtomCommandFailure(result),
          gt`The Hermes checkout could not be changed.`,
        ),
      });
    }
  };

  const hideForGood = async () => {
    setDismissing(true);
    const result = await dismiss({ environmentId, input: { instanceId } });
    setDismissing(false);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    toastManager.add({
      type: "error",
      title: gt`Don't show again`,
      description: describeHermesPatchFailure(
        squashAtomCommandFailure(result),
        gt`The Hermes checkout could not be changed.`,
      ),
    });
  };

  return (
    <div className="pointer-events-auto mx-auto w-fit max-w-[calc(100%-2rem)] pt-3">
      <Alert variant="warning" role="status" surface="glass" controlAlignment="first-line">
        <InfoIcon />
        <AlertTitle>{title}</AlertTitle>
        <AlertDescription>
          <div className="flex flex-col gap-2">
            <span>{message}</span>
            {action !== null && canChange ? <span>{describeHermesPatchDismissal(m)}</span> : null}
            <div className="flex flex-wrap items-center justify-end gap-3">
              {action !== null && canChange ? (
                <InlineButton
                  disabled={busy || dismissing || !connected}
                  onClick={() => void hideForGood()}
                >
                  {dismissing ? gt`Saving…` : <T>Don't show again</T>}
                </InlineButton>
              ) : null}
              <InlineButton
                onClick={() =>
                  void navigate({ to: "/settings/hermes", search: { machine: environmentId } })
                }
              >
                <T>See patches</T>
              </InlineButton>
              {action !== null && canChange ? (
                <Button
                  size="xs"
                  disabled={busy || dismissing || !connected}
                  onClick={() => void fix()}
                >
                  {busy ? gt`Applying…` : action}
                </Button>
              ) : null}
            </div>
          </div>
        </AlertDescription>
        <AlertAction>
          <Button
            aria-label={gt`Hide for now`}
            disabled={dismissing}
            onClick={props.onHide}
            size="icon-xs"
            variant="ghost-muted"
          >
            <XIcon />
          </Button>
        </AlertAction>
      </Alert>
    </div>
  );
}
