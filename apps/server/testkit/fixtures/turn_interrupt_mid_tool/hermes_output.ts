import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { projectionFor } from "../shared.ts";

/** Stop lands while the one command runs, and nothing under the run keeps running. */
export function assertHermesTurnInterruptMidToolDetails(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const projection = projectionFor(result, transcript.scenario);
  const commands = projection.turnItems.filter((item) => item.type === "command_execution");
  assert.lengthOf(commands, 1);
  assert.isNotNull(commands[0]!.completedAt);
  assert.deepEqual(
    projection.providerTurns.map((turn) => turn.status),
    ["interrupted"],
  );
  for (const node of projection.nodes) {
    assert.notEqual(node.status, "running", `${node.kind} node must settle when the run stops`);
    assert.isNotNull(node.completedAt);
  }
}
