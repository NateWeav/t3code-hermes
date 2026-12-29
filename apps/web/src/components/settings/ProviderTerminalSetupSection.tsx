import type { ProviderTerminalSetup } from "@t3tools/client-runtime/provider-terminal-setup";
import { AuthOrchestrationReadScope, AuthTerminalOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { T, useGT } from "gt-react";
import { ExternalLinkIcon, TerminalIcon } from "lucide-react";
import { useState } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { CommandBlock } from "../CommandBlock";
import {
  AgentSetupTerminal,
  type AgentSetupTerminalSession,
} from "../onboarding/AgentSetupTerminal";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { SettingsRow } from "./settingsLayout";

/**
 * The next command that sets a provider up, for one T3 Code can't install or sign in itself. Keeps
 * its terminal open once the command worked, since the installer goes on to sign in.
 */
export function ProviderTerminalSetupSection({
  environmentId,
  environmentLabel,
  instanceId,
  name,
  setup,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly name: string;
  /** Null once nothing is left to run. */
  readonly setup: ProviderTerminalSetup | null;
}) {
  const gt = useGT();
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const canRefresh = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    label: "Refresh provider status",
  });
  const [session, setSession] = useState<AgentSetupTerminalSession | null>(null);
  const [checking, setChecking] = useState(false);

  const check = async () => {
    setChecking(true);
    await refreshProviders({ environmentId, input: { instanceId } });
    setChecking(false);
  };
  const openTerminal = (command: string) => {
    const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
    if (config === null) return;
    setSession({
      environmentId,
      providerInstanceId: instanceId,
      agent: name,
      cwd: config.cwd,
      command,
      keybindings: config.keybindings,
    });
  };

  if (setup === null && session === null) return null;
  return (
    <>
      {setup === null ? null : (
        <SettingsRow title={setup.title} description={setup.description}>
          <div className="grid gap-3 pt-3 pb-3">
            <CommandBlock command={setup.command} />
            <div className="flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                disabled={!canOperateTerminal || session?.command === setup.command}
                onClick={() => openTerminal(setup.command)}
              >
                <TerminalIcon />
                <T>Open in terminal</T>
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={!canRefresh || checking}
                onClick={() => void check()}
              >
                <RefreshIcon refreshing={checking} />
                <T>Check again</T>
              </Button>
              <Button
                size="sm"
                variant="ghost-muted"
                render={
                  <a href={setup.documentationUrl} target="_blank" rel="noopener noreferrer" />
                }
              >
                <ExternalLinkIcon />
                <T>Docs</T>
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              {canOperateTerminal
                ? gt`Runs on ${{ environment: environmentLabel }}.`
                : gt`This connection cannot control terminals. Run the command on ${{ environment: environmentLabel }}.`}
            </p>
          </div>
        </SettingsRow>
      )}
      {session === null ? null : (
        <div className="px-3 pb-4 sm:px-4">
          <AgentSetupTerminal
            key={session.command}
            session={session}
            onCommandFinished={() => void check()}
            onClose={() => {
              setSession(null);
              void check();
            }}
          />
        </div>
      )}
    </>
  );
}
