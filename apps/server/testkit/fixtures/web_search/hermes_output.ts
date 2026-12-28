import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts/orchestrationV2";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { projectionFor } from "../shared.ts";

/**
 * The row lists the pages in Hermes's result text, never the query as a page. Hermes cuts that text
 * at 5,000 characters, which here leaves the first of five.
 */
export function assertHermesWebSearchDetails(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  const searches = projectionFor(result, transcript.scenario).turnItems.filter(
    (item) => item.type === "web_search",
  );
  assert.lengthOf(searches, 1);
  assert.deepEqual(searches[0]?.patterns, ["FIFA World Cup ticket pricing"]);
  assert.lengthOf(searches[0]?.results ?? [], 1);
  const page = searches[0]?.results?.[0];
  assert.match(page?.url ?? "", /^https:\/\/espn\.com\/\S+$/u);
  assert.match(page?.title ?? "", /^World Cup sticker shock: .* - ESPN$/u);
  assert.match(page?.snippet ?? "", /^On FIFA's resale marketplace/u);
}
