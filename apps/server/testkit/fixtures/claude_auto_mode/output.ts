import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { HERMES_AUTO_MODE_PROMPT } from "../hermes_auto_mode/input.ts";
import {
  assertBaseProjection,
  assertRuntimeRequestCounts,
  assertSemanticProjectionIntegrity,
  assertUserMessagesInclude,
  assertVisibleTurnItemsMirrorLocalTurnItems,
  assistantTexts,
  forScenario,
  projectionFor,
} from "../shared.ts";
import { CLAUDE_AUTO_MODE_PROMPT } from "./input.ts";

export function assertAutoModeOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });

  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertVisibleTurnItemsMirrorLocalTurnItems(projection);
  assertUserMessagesInclude(projection, [
    forScenario(transcript, {
      claude_auto_mode: CLAUDE_AUTO_MODE_PROMPT,
      hermes_auto_mode: HERMES_AUTO_MODE_PROMPT,
    }),
  ]);
  assertRuntimeRequestCounts(projection, { total: 0, resolved: 0 });
  assert.lengthOf(
    projection.turnItems.filter((item) => item.type === "system_notice"),
    0,
  );
  const writes = projection.turnItems.filter((item) => item.type === "file_change");
  assert.lengthOf(writes, 1);
  assert.equal(writes[0]?.status, "completed");
  assert.match(writes[0]!.fileName, /(?:^|\/)auto-mode-fixture\.txt$/u);
  assert.deepEqual(
    assistantTexts(projection.turnItems).map((text) => text.trimStart()),
    ["auto mode fixture written"],
  );
}
