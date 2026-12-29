import {
  type HermesEnvironmentOption,
  hermesEnvironmentOptions,
} from "@t3tools/client-runtime/state/hermes-stores";
import { useMemo } from "react";

import { useServerConfigs } from "../../state/entities";

export type { HermesEnvironmentOption };

export function useHermesEnvironmentOptions(): ReadonlyArray<HermesEnvironmentOption> {
  const configs = useServerConfigs();
  return useMemo(() => hermesEnvironmentOptions(configs), [configs]);
}

export function useHermesProviderPresent(): boolean {
  return useHermesEnvironmentOptions().length > 0;
}
