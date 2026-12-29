import { useAtomValue } from "@effect/atom-react";
import { mSource } from "gt-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HermesMemoryMutateInput } from "@t3tools/contracts/hermesMemory";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";

import { formatEnvironmentQueryError, useEnvironmentQuery } from "./query";
import { serverEnvironment } from "./server";
import { useAtomCommand } from "./use-atom-command";

/** Native Hermes notes use the environment connection, never a client-local file path. */
export function useHermesMemory(environmentId: EnvironmentId | null) {
  const query = useEnvironmentQuery(
    environmentId === null ? null : serverEnvironment.hermesMemory({ environmentId, input: {} }),
  );
  const command = useAtomCommand(serverEnvironment.hermesMemoryMutate, { reportFailure: false });
  const refresh = query.refresh;

  // The caller supplies the revision captured when its editor opened, not the
  // latest subscription revision: a live update must not authorize overwriting it.
  const mutate = async (input: HermesMemoryMutateInput): Promise<string | null> => {
    if (environmentId === null) return "Enable Hermes in this environment to edit memory.";
    const result = await command({ environmentId, input });
    if (result._tag !== "Success") {
      if (isAtomCommandInterrupted(result)) {
        return "The request was interrupted. Your draft has been kept.";
      }
      refresh();
      return formatEnvironmentQueryError(result.cause, mSource);
    }
    refresh();
    return null;
  };

  const canMutate = useAtomValue(
    serverEnvironment.hermesMemoryMutate.permissionAtom(environmentId),
  );
  return { ...query, mutate, canMutate };
}
