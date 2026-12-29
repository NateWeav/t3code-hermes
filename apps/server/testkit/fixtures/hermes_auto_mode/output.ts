import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { assertReplayLabelPrefixCount } from "../shared.ts";

export function assertHermesAutoModeDetails(
  _result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertReplayLabelPrefixCount(transcript, "request:session/request_permission", 0);
  const calls = transcript.entries.filter(
    (entry) =>
      entry.type === "emit_inbound" && entry.label === "notification:session/update:tool_call",
  );
  assert.lengthOf(calls, 1);
  assert.nestedInclude(calls[0], {
    "frame.params.update.kind": "edit",
    "frame.params.update.content[0].path": "auto-mode-fixture.txt",
    "frame.params.update.content[0].newText": "auto mode fixture",
  });
}
