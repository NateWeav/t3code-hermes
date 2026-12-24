import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import {
  assertAllRuntimeRequestsResolved,
  assertAssistantTextIncludes,
  assertBaseProjection,
  assertReplayLabelPrefixCount,
  assertRuntimeRequestCounts,
  assertRuntimeRequestKinds,
  assertSemanticProjectionIntegrity,
  assertUserMessagesInclude,
  assertVisibleTurnItemsMirrorLocalTurnItems,
  forScenario,
  projectionFor,
} from "../shared.ts";
import { HERMES_TOOL_CALL_DENIED_WRITE_PROMPT } from "../hermes_tool_call_denied_write/input.ts";
import { TOOL_CALL_DENIED_WRITE_PROMPT } from "./input.ts";

export function assertToolCallDeniedWriteOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["completed"] });

  const projection = projectionFor(result, transcript.scenario);
  assertSemanticProjectionIntegrity(projection);
  assertVisibleTurnItemsMirrorLocalTurnItems(projection);
  assertUserMessagesInclude(projection, [
    forScenario(transcript, {
      tool_call_denied_write: TOOL_CALL_DENIED_WRITE_PROMPT,
      hermes_tool_call_denied_write: HERMES_TOOL_CALL_DENIED_WRITE_PROMPT,
    }),
  ]);
  assertAssistantTextIncludes(projection, "write permission denied");

  assertRuntimeRequestCounts(projection, { total: 1, resolved: 1 });
  assertRuntimeRequestKinds(projection, ["file-change"]);
  assertAllRuntimeRequestsResolved(projection);
  assert.deepEqual(
    projection.runtimeRequests.map((request) => request.decision),
    ["decline"],
  );
  if (transcript.provider === "claudeAgent") {
    assertReplayLabelPrefixCount(transcript, "permission.request:", 1);
    assertReplayLabelPrefixCount(transcript, "permission.response:", 1);
  }

  const writes = projection.turnItems.filter((item) => item.type === "file_change");
  assert.lengthOf(writes, 1);
  assert.equal(writes[0]?.status, "failed");
}
