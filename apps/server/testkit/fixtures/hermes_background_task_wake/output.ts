import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";
import * as Schema from "effect/Schema";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { backgroundNotifications, firstBackgroundRosterTask, projectionFor } from "../shared.ts";

const BACKGROUND_COMMAND = "sleep 8 && echo BG_DONE";

/** The `proc_…` ids Hermes's background `terminal` results gave the agent, in start order. */
function hermesBackgroundProcessIds(transcript: ProviderReplayTranscript): ReadonlyArray<string> {
  return transcript.entries.flatMap((entry) => {
    if (entry.type !== "emit_inbound") return [];
    const match = /- \*\*session_id:\*\* (proc_[0-9a-f]+)/.exec(JSON.stringify(entry.frame));
    return match === null ? [] : [match[1]!];
  });
}

const isHermesProcessExit = Schema.is(
  Schema.Struct({
    method: Schema.Literal("_hermes/process"),
    params: Schema.Struct({
      processId: Schema.String,
      status: Schema.Literal("exited"),
      exitCode: Schema.Number,
    }),
  }),
);

/** The exit code Hermes reported for one process, matched by its `proc_…` id. */
export function hermesReportedExitCode(
  transcript: ProviderReplayTranscript,
  processId: string,
): number | undefined {
  for (const entry of transcript.entries) {
    if (entry.type !== "emit_inbound" || !isHermesProcessExit(entry.frame)) continue;
    if (entry.frame.params.processId === processId) return entry.frame.params.exitCode;
  }
  return undefined;
}

/** The roster lists the command under the `proc_…` id Hermes's terminal gave the agent. */
export function assertHermesRosterListsBackgroundProcess(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const [backgroundTaskId] = hermesBackgroundProcessIds(transcript);
  assert.isDefined(backgroundTaskId, "Hermes must start the command as a background process");
  assert.equal(firstBackgroundRosterTask(result).task.taskId, backgroundTaskId);
}

/**
 * The roster carries the `proc_…` id and the command (Hermes's terminal takes no description).
 * Hermes's wake turn reaches ACP viewers without the completion notice it answers, so the wake's
 * outcome is unknown unless Hermes reported that process's exit.
 */
export function assertHermesBackgroundTaskWakeDetails(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const [backgroundTaskId] = hermesBackgroundProcessIds(transcript);
  assert.isDefined(backgroundTaskId, "Hermes must start the command as a background process");
  assert.deepEqual(firstBackgroundRosterTask(result).task, {
    taskId: backgroundTaskId,
    description: BACKGROUND_COMMAND,
    kind: "command",
  });
  const exitCode = hermesReportedExitCode(transcript, backgroundTaskId);
  assert.deepEqual(backgroundNotifications(projectionFor(result, transcript.scenario)), [
    {
      summary: `Command "${BACKGROUND_COMMAND}" finished${exitCode === undefined ? "" : " (exit 0)"}`,
      outcome: exitCode === undefined ? "unknown" : "completed",
      source: { kind: "command", commandCount: 1 },
    },
  ]);
}
