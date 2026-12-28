import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { projectionFor } from "../shared.ts";

/** Hermes reports each todo change as a tool call and as a plan; only the plan shows. */
export function assertHermesTodoListDetails(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const { turnItems } = projectionFor(result, transcript.scenario);
  assert.isNotEmpty(turnItems.filter((item) => item.type === "todo_list"));
  assert.isEmpty(
    turnItems.filter(
      (item) => item.type === "dynamic_tool" && item.toolName?.startsWith("todo_list"),
    ),
  );
}
