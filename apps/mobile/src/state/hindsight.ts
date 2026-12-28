import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { createHindsightStore } from "@t3tools/client-runtime/state/hindsight-stores";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react-native";
import { useContext, useState } from "react";

import { formatEnvironmentQueryError } from "./query";
import { serverEnvironment } from "./server";

/** The Hermes screen keys each tab by its environment, so the store never changes environments. */
export function useHindsightMemory(environmentId: EnvironmentId) {
  const registry = useContext(RegistryContext);
  const [store] = useState(() => createHindsightStore(registry, serverEnvironment, environmentId));
  const page = useAtomValue(store.pageAtom);
  const resolve = useMessages();
  return {
    ...page,
    error: page.failure === null ? null : formatEnvironmentQueryError(page.failure, resolve),
    retry: store.refresh,
    submitQuery: store.submitQuery,
    selectPathway: store.selectPathway,
    selectBank: store.selectBank,
    dismissReflection: store.dismissReflection,
    retain: store.retain,
    reflect: store.reflect,
  };
}
