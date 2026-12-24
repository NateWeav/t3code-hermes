import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { createOrchestrationEnvironmentAtoms } from "@t3tools/client-runtime/state/orchestration";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "@t3tools/client-runtime/state/runtime";
import * as DateTime from "effect/DateTime";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentShell } from "./shell";
import { environmentThreadShells } from "./threads";

export const orchestrationEnvironment = createOrchestrationEnvironmentAtoms(connectionAtomRuntime, {
  shellState: environmentShell.stateValueAtom,
});

export const threadTitlesRead = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:orchestration:thread-titles-read",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadTitles,
});

// Read while the thread details show the context section; turns report usage when they finish.
export const threadTokenUsage = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:orchestration:thread-token-usage",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadTokenUsage,
  staleTimeMs: 0,
  idleTtlMs: 60_000,
  refreshTrigger: ({ environmentId, input }) => {
    const shell = environmentThreadShells.quietThreadShellAtom({
      environmentId,
      threadId: input.threadId,
    });
    return Atom.make((get) => {
      const completedAt = get(shell)?.source.latestRunCompletedAt;
      return completedAt == null ? null : DateTime.toEpochMillis(completedAt);
    });
  },
});
