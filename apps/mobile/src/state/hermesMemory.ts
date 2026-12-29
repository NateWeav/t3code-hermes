import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { createHermesMemoryStore } from "@t3tools/client-runtime/state/hermes-stores";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react-native";
import { useContext, useState } from "react";

import { formatEnvironmentQueryError } from "./query";
import { serverEnvironment } from "./server";

/** The Hermes screen keys each tab by its environment, so the store never changes environments. */
export function useHermesMemory(environmentId: EnvironmentId) {
  const registry = useContext(RegistryContext);
  const [store] = useState(() =>
    createHermesMemoryStore(registry, serverEnvironment, environmentId),
  );
  const { snapshot, failure, pendingTarget, allowed } = useAtomValue(store.pageAtom);
  const resolve = useMessages();
  return {
    snapshot,
    error: failure === null ? null : formatEnvironmentQueryError(failure, resolve),
    pendingTarget,
    allowed,
    retry: store.refresh,
    mutate: store.mutate,
  };
}
