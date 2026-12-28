import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { assertBaseProjection, projectionFor } from "../shared.ts";

function usageLimitFailure(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const error = projectionFor(result, transcript.scenario).turnItems.find(
    (item) => item.type === "error",
  );
  if (error?.type !== "error") throw new Error("expected an error turn item");
  return error.failure;
}

/** The provider refused the turn for a spent usage limit (HTTP 429). */
export function assertUsageLimitOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({ result, transcript, runCount: 1, runStatuses: ["failed"] });
  const failure = usageLimitFailure(result, transcript);
  assert.equal(failure.class, "usage_limit");
  assert.equal(failure.code, "api_error_429");
}

/** Recorded through a CLIProxyAPI hub with every account spent. */
export function assertClaudeUsageLimitDetails(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  // The hub drops the upstream rate-limit headers, so the CLI reports no reset time.
  assert.isNull(usageLimitFailure(result, transcript).resetAt);
}

/** Recorded against an endpoint that sends Anthropic's plan-window reset header. */
export function assertHermesUsageLimitDetails(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const reported = transcript.entries.flatMap((entry) =>
    entry.type === "emit_inbound" && entry.label === "response:session/prompt"
      ? [...JSON.stringify(entry.frame).matchAll(/"resetsAt":"([^"]+)"/gu)].map((match) => match[1])
      : [],
  );
  assert.lengthOf(reported, 1);
  assert.equal(usageLimitFailure(result, transcript).resetAt, reported[0]);
}
