import { useAtomValue } from "@effect/atom-react";
import {
  createHermesCronStore,
  createHermesMemoryStore,
  createHermesPatchesStore,
  hermesEnvironmentOptions,
} from "@t3tools/client-runtime/state/hermes-stores";
import { createHindsightStore } from "@t3tools/client-runtime/state/hindsight-stores";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type * as Cause from "effect/Cause";
import * as Atom from "effect/reactivity/Atom";
import { useState } from "react";

import { useMessages } from "../i18n/messages.ts";
import { formatQueryError } from "./forge.ts";
import { appAtomRegistry } from "./registry.ts";
import { serverEnvironment } from "./server.ts";
import { environmentServerConfigsAtom } from "./threadList.ts";

/** The environments whose Hermes provider is on, for the Hermes page and its Settings row. */
export const hermesEnvironmentOptionsAtom = Atom.make((get) =>
  hermesEnvironmentOptions(get(environmentServerConfigsAtom)),
).pipe(Atom.withLabel("nitro:hermes-environments"));

function useFailureText(failure: Cause.Cause<unknown> | null): string | null {
  const m = useMessages();
  return failure === null ? null : formatQueryError(failure, m);
}

// The Hermes page keys each tab by its environment, so a store never changes environments.

export function useHermesCron(environmentId: EnvironmentId) {
  const [store] = useState(() =>
    createHermesCronStore(appAtomRegistry, serverEnvironment, environmentId),
  );
  const page = useAtomValue(store.pageAtom);
  return { page, error: useFailureText(page.failure), store };
}

export function useHermesMemory(environmentId: EnvironmentId) {
  const [store] = useState(() =>
    createHermesMemoryStore(appAtomRegistry, serverEnvironment, environmentId),
  );
  const page = useAtomValue(store.pageAtom);
  return { page, error: useFailureText(page.failure), store };
}

export function useHermesPatches(environmentId: EnvironmentId) {
  const [store] = useState(() =>
    createHermesPatchesStore(appAtomRegistry, serverEnvironment, environmentId),
  );
  const page = useAtomValue(store.pageAtom);
  return { page, error: useFailureText(page.failure), store };
}

export function useHindsight(environmentId: EnvironmentId) {
  const [store] = useState(() =>
    createHindsightStore(appAtomRegistry, serverEnvironment, environmentId),
  );
  const page = useAtomValue(store.pageAtom);
  return { page, error: useFailureText(page.failure), store };
}
