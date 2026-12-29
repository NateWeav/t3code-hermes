import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { projectionFor } from "../shared.ts";

/** `/compress` leaves the context meter its window, with the size the reply states. */
export function assertHermesCompactAfterPeerTurnDetails(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const { providerThreads } = projectionFor(result, transcript.scenario);
  assert.deepEqual(
    providerThreads.map((thread) => thread.contextUsage),
    [{ usedTokens: 4_629, maxTokens: 200_000 }],
  );
}
