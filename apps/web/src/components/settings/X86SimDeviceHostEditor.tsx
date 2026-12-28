import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import { type M, T, useGT, useMessages } from "gt-react";
import { useId, useRef, useState } from "react";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DeviceX86SimStatus, X86SimDeviceHostConfig } from "@t3tools/contracts/device";
import {
  isSecretReference,
  type SettingsSecretValue,
} from "@t3tools/contracts/settingsSecretValue";
import { XIcon } from "lucide-react";

import { deviceEnvironment, deviceX86SimStatusCheck } from "../../state/device";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import {
  parseX86SimShareUrl,
  x86simDeviceHostProblem,
} from "@t3tools/client-runtime/device/x86sim-device-hosts";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";

const failureMessage = (cause: Cause.Cause<unknown>, m: M) => {
  const error = Cause.squash(cause);
  return error instanceof Error ? (thrownErrorMessage(error, m) ?? error.message) : String(error);
};

const NO_CHECK = Atom.make(AsyncResult.initial()).pipe(Atom.withLabel("x86sim-status:none"));

type HubCheck =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "connected"; info: DeviceX86SimStatus }
  | { status: "failed"; error: string };

export function X86SimDeviceHostEditor(props: {
  environmentId: EnvironmentId;
  host: X86SimDeviceHostConfig;
  isNew: boolean;
  /** Another client or an agent removed the host being edited, and saving would add it back. */
  removed: boolean;
  busy: boolean;
  onSave: (host: X86SimDeviceHostConfig) => void;
  onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const check = useAtomCommand(deviceEnvironment.x86simStatus, { reportFailure: false });
  const [draft, setDraft] = useState(props.host);
  const tokenId = useId();
  const secretSources = useSecretSources(props.environmentId);
  const [tokenValid, setTokenValid] = useState(true);
  const [tokenInputKey, setTokenInputKey] = useState(0);
  // A saved token arrives redacted; only a replacement or a clear changes it.
  const [token, setToken] = useState<
    { kind: "saved" } | { kind: "new"; value: SettingsSecretValue } | { kind: "cleared" }
  >(props.host.token ? { kind: "saved" } : { kind: "cleared" });
  const initialHubUrl = props.host.hubUrl.trim();
  const openCheck = useAtomValue(
    props.isNew || !initialHubUrl
      ? NO_CHECK
      : deviceX86SimStatusCheck({
          environmentId: props.environmentId,
          input: {
            hubUrl: initialHubUrl,
            ...(props.host.token ? { hostId: props.host.id } : { token: "" }),
          },
        }),
  );
  const [checked, setStatus] = useState<HubCheck | null>(null);
  const hubCheck: HubCheck =
    checked ??
    (props.isNew || !initialHubUrl
      ? { status: "idle" }
      : openCheck._tag === "Initial" || openCheck.waiting
        ? { status: "checking" }
        : openCheck._tag === "Success"
          ? { status: "connected", info: openCheck.value }
          : { status: "failed", error: failureMessage(openCheck.cause, m) });

  const next: X86SimDeviceHostConfig = {
    ...draft,
    label: draft.label.trim(),
    hubUrl: draft.hubUrl.trim().replace(/\/$/, ""),
    token:
      token.kind === "saved"
        ? props.host.token
        : token.kind === "new"
          ? typeof token.value === "string"
            ? token.value.trim()
            : token.value
          : "",
  };
  const draftProblem = x86simDeviceHostProblem(next, m);
  const problem = !tokenValid ? gt`Enter a valid secret reference.` : draftProblem;
  const canTest =
    !props.busy && tokenValid && draftProblem === null && hubCheck.status !== "checking";

  const latestCheck = useRef(0);
  const resetStatus = () => {
    latestCheck.current++;
    setStatus({ status: "idle" });
  };
  const requestCheck = async () => {
    const run = ++latestCheck.current;
    const result = await check({
      environmentId: props.environmentId,
      input: {
        hubUrl: next.hubUrl,
        ...(token.kind === "saved" && !props.isNew ? { hostId: props.host.id } : {}),
        ...(token.kind === "new"
          ? { token: next.token }
          : token.kind === "cleared"
            ? { token: "" }
            : {}),
      },
    });
    if (run !== latestCheck.current) return;
    setStatus(
      result._tag === "Success"
        ? { status: "connected", info: result.value }
        : { status: "failed", error: failureMessage(result.cause, m) },
    );
  };
  const testConnection = () => {
    setStatus({ status: "checking" });
    void requestCheck();
  };

  const statusText =
    hubCheck.status === "connected"
      ? hubCheck.info.role === "view"
        ? gt`Connected to x86Sim ${{ version: hubCheck.info.version }} (view only). Starting, stopping, and touch input need a control token.`
        : hubCheck.info.phone
          ? gt`Connected to x86Sim ${{ version: hubCheck.info.version }} (control, ${{ phone: hubCheck.info.phone }}).`
          : gt`Connected to x86Sim ${{ version: hubCheck.info.version }} (control).`
      : hubCheck.status === "failed"
        ? hubCheck.error
        : hubCheck.status === "checking"
          ? gt`Checking the x86Sim hub…`
          : gt`Test connection to verify this x86Sim hub.`;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !props.busy) props.onClose();
      }}
    >
      <DialogPopup showCloseButton={!props.busy}>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (problem === null && !props.busy && !props.removed) props.onSave(next);
          }}
        >
          <DialogHeader>
            <DialogTitle>{props.isNew ? gt`Add x86Sim host` : gt`Edit x86Sim host`}</DialogTitle>
            <DialogDescription>
              <T>
                Connect to an x86Sim hub running on Linux (<code>x86sim serve --bg</code>) to list,
                boot, and control its iOS Simulators in the Device panel.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <label className="block space-y-1.5 text-sm">
              <span>
                <T>Name</T>
              </span>
              <Input
                autoFocus
                required
                value={draft.label}
                disabled={props.busy}
                onChange={(event) => {
                  const label = event.target.value;
                  setDraft((current) => ({ ...current, label }));
                }}
              />
            </label>
            <label className="block space-y-1.5 text-sm">
              <span>
                <T>Hub URL</T>
              </span>
              <Input
                required
                type="url"
                placeholder="http://127.0.0.1:7380"
                value={draft.hubUrl}
                disabled={props.busy}
                onChange={(event) => {
                  const raw = event.target.value;
                  const share = parseX86SimShareUrl(raw);
                  if (share) {
                    setDraft((current) => ({ ...current, hubUrl: share.hubUrl }));
                    setToken({ kind: "new", value: share.token });
                    setTokenValid(true);
                    setTokenInputKey((key) => key + 1);
                  } else {
                    setDraft((current) => ({ ...current, hubUrl: raw }));
                  }
                  resetStatus();
                }}
              />
            </label>
            <div className="space-y-1.5 text-sm">
              <label htmlFor={tokenId} className="block">
                <T>Hub token</T>
              </label>
              <div className="flex items-center gap-2">
                <SecretSourceInput
                  key={tokenInputKey}
                  id={tokenId}
                  aria-label={gt`Hub token`}
                  className="min-w-0 flex-1"
                  configured={token.kind === "saved" && typeof props.host.token === "string"}
                  value={
                    token.kind === "new"
                      ? token.value
                      : token.kind === "saved" && isSecretReference(props.host.token)
                        ? props.host.token
                        : ""
                  }
                  sources={secretSources}
                  environmentId={props.environmentId}
                  onValidityChange={(valid) => {
                    setTokenValid(valid);
                    resetStatus();
                  }}
                  onSecretChange={(secret) => {
                    setToken(secret ? { kind: "new", value: secret } : { kind: "cleared" });
                    resetStatus();
                  }}
                  disabled={props.busy}
                  placeholder={gt`Optional`}
                  onChange={(event) => {
                    const value = event.target.value;
                    // Emptying the field is not clearing the saved token; the Clear button is.
                    setToken(
                      value
                        ? { kind: "new", value }
                        : props.host.token
                          ? { kind: "saved" }
                          : { kind: "cleared" },
                    );
                    resetStatus();
                  }}
                />
                {token.kind !== "cleared" ? (
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost-destructive"
                    aria-label={gt`Clear hub token`}
                    disabled={props.busy}
                    onClick={() => {
                      setToken({ kind: "cleared" });
                      setTokenValid(true);
                      setTokenInputKey((key) => key + 1);
                      resetStatus();
                    }}
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                ) : null}
              </div>
              <p className="text-xs text-muted-foreground">
                <T>
                  Optional on loopback or your own Tailscale network. Paste a link from{" "}
                  <code>x86sim serve status</code> or <code>x86sim serve link --control</code> into
                  Hub URL to fill both fields.
                </T>
              </p>
            </div>
            <div className="flex items-center justify-between gap-3 rounded-lg border border-border/60 px-3 py-2.5">
              <p
                role="status"
                className={
                  hubCheck.status === "failed"
                    ? "min-w-0 text-xs text-destructive"
                    : "min-w-0 text-xs text-muted-foreground"
                }
              >
                {statusText}
              </p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!canTest}
                onClick={testConnection}
              >
                {hubCheck.status === "checking" ? <Spinner size="xs" /> : null}{" "}
                <T>Test connection</T>
              </Button>
            </div>
            {problem === null || !draft.hubUrl ? null : (
              <p className="text-xs text-destructive" role="alert">
                {problem}
              </p>
            )}
            {props.removed ? (
              <p className="text-xs text-destructive" role="alert">
                <T>This device host no longer exists.</T>
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={props.busy} onClick={props.onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={props.busy || problem !== null || props.removed}>
              {props.busy ? <Spinner size="xs" /> : null} <T>Save host</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
