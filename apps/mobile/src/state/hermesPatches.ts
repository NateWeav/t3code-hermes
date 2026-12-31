import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { createHermesPatchesStore } from "@t3tools/client-runtime/state/hermes-stores";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useMessages } from "gt-react-native";
import { useContext, useState } from "react";

import { formatEnvironmentQueryError } from "./query";
import { serverEnvironment } from "./server";

/** The Hermes screen keys each tab by its environment, so the store never changes environments. */
export function useHermesPatches(environmentId: EnvironmentId) {
  const registry = useContext(RegistryContext);
  const [store] = useState(() =>
    createHermesPatchesStore(registry, serverEnvironment, environmentId),
  );
  const page = useAtomValue(store.pageAtom);
  const resolve = useMessages();

  return {
    ...page,
    error: page.failure === null ? null : formatEnvironmentQueryError(page.failure, resolve),
    refresh: store.refresh,
    change: store.change,
    applyAll: store.applyAll,
    updateHermes: () => store.updateHermes(resolve),
    restartGateway: store.restartGateway,
  };
}
