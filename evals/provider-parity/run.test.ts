import { assert, describe, it } from "@effect/vitest";

import { parseReplayReport } from "./collect.ts";
import { buildFeatureMatrix, featureRegressions, type ProviderFacts } from "./features.ts";
import { computeProviderMetrics, type ItemRow, type RunRow } from "./metrics.ts";
import type { ParityScenario } from "./scenarios.ts";
import {
  buildScorecard,
  capabilityRank,
  compareLatency,
  diffCapabilities,
  latencyScore,
  reliabilityScore,
  scoreScenario,
  stats,
  type Inventory,
  type LiveReport,
  type ProviderMetrics,
} from "./score.ts";

const variant = (driver: string, assertionId: number, transcriptExists = true) => ({
  driver,
  model: "m",
  assertionId,
  assertionName: `assert${assertionId}`,
  transcriptExists,
});

const facts = (driver: string, overrides: Partial<ProviderFacts> = {}): ProviderFacts => ({
  driver,
  displayName: driver,
  bundled: false,
  snapshot: {},
  allowsRollback: true,
  emitsProposedPlan: true,
  hasAuthController: false,
  listsSkills: false,
  investigatesCheckout: false,
  keepsViewedSessions: false,
  importsSessions: false,
  discoversMcpServers: false,
  classifiesUsageLimits: false,
  readsUsageHistory: false,
  respectsUsagePermission: null,
  generatesText: true,
  textGenerationReadsOptions: null,
  textGenerationNote: null,
  ...overrides,
});
const providers = ["hermes", "codex", "claudeAgent", "antigravity"].map((driver) => facts(driver));

const inventory: Inventory = {
  scenarios: [
    {
      name: "shared",
      variants: [variant("codex", 1), variant("claudeAgent", 2), variant("hermes", 1)],
    },
    { name: "own", variants: [variant("codex", 1), variant("hermes", 3)] },
    { name: "broken", variants: [variant("codex", 1), variant("hermes", 1)] },
    { name: "unrecorded", variants: [variant("codex", 1)] },
    { name: "unwritten", variants: [variant("hermes", 1, false), variant("codex", 1)] },
    { name: "claude_only_tool", variants: [variant("claudeAgent", 4)] },
    { name: "hermes_only_tool", variants: [variant("hermes", 4)] },
    { name: "orphan", variants: [variant("cursor", 1), variant("hermes", 1)] },
  ],
  capabilities: {},
  providers,
};

const replay = new Map([
  ["shared/hermes", { passed: true }],
  ["own/hermes", { passed: true }],
  ["broken/hermes", { passed: false, failure: "AssertionError: runs differ\nstack" }],
  ["hermes_only_tool/hermes", { passed: true }],
]);

const liveReport = (scenario: string, passed: boolean): LiveReport => ({
  driver: "hermes",
  scenario,
  passed,
  assertion: passed ? "codex" : null,
  failure: passed ? null : "codex: no",
  sessionOpenMs: [1000],
  turns: [{ firstActivityMs: 10, firstTextMs: 20, terminalMs: 30 }],
  interruptMs: [],
  stuckItems: 0,
});

describe("scoreScenario", () => {
  const scenario = (name: string, hermes: ParityScenario["hermes"]): ParityScenario => ({
    name,
    facet: "turns",
    hermes,
  });
  const applicable = { kind: "applicable" } as const;

  it.each([
    ["shared", applicable, "parity", 1],
    ["own", applicable, "divergent", 0.5],
    ["broken", applicable, "failing", 0],
    ["unrecorded", applicable, "missing", 0],
    ["unwritten", applicable, "missing", 0],
    ["claude_only_tool", { kind: "twin", reason: "r" }, "twin-missing", 0],
    ["claude_only_tool", { kind: "twin", reason: "r", twin: "hermes_only_tool" }, "parity", 1],
    ["orphan", applicable, "no-reference", null],
    ["shared", { kind: "na", reason: "r" }, "na", null],
  ] as const)("%s (%o) scores %s", (name, hermes, status, points) => {
    const score = scoreScenario({ scenario: scenario(name, hermes), inventory, replay, live: [] });
    assert.equal(score.status, status);
    assert.equal(score.points, points);
  });

  it("carries the replay failure and live samples", () => {
    const score = scoreScenario({
      scenario: scenario("broken", applicable),
      inventory,
      replay,
      live: [liveReport("broken", true), liveReport("broken", false)],
    });
    assert.include(score.failure ?? "", "runs differ");
    assert.deepEqual(score.live, {
      samples: 2,
      passed: 1,
      assertion: "codex",
      failure: "codex: no",
    });
  });
});

describe("capabilities", () => {
  it("ranks flags by what is better for the user", () => {
    assert.equal(capabilityRank("turns.supportsInterrupt", true), 1);
    assert.equal(capabilityRank("approvals.approvalCallbacksAreLiveOnly", true), 0);
    assert.equal(capabilityRank("turns.activeSteeringInterruptsTools", undefined), 1);
    assert.isAbove(
      capabilityRank("identity.nativeItemIds", "strong")!,
      capabilityRank("identity.nativeItemIds", "weak")!,
    );
    assert.equal(capabilityRank("runtimePolicy.enforcement", "native"), 1);
    assert.equal(capabilityRank("context.maxRecommendedHandoffChars", null), 1);
  });

  it("lists gaps against each reference and skips quirks of steering Hermes cannot do", () => {
    const { behind, ahead } = diffCapabilities({
      hermes: {
        turns: { supportsActiveSteering: false, supportsInterrupt: true },
        streaming: { streamsToolOutput: true },
      },
      claudeAgent: {
        turns: {
          supportsActiveSteering: true,
          activeSteeringInterruptsTools: true,
          supportsInterrupt: true,
        },
        streaming: { streamsToolOutput: false },
      },
      codex: {
        turns: { supportsActiveSteering: true, supportsInterrupt: true },
        streaming: { streamsToolOutput: true },
      },
    });
    assert.deepEqual(
      behind.map((gap) => `${gap.vs}:${gap.path}`),
      ["claudeAgent:turns.supportsActiveSteering", "codex:turns.supportsActiveSteering"],
    );
    assert.deepEqual(
      ahead.map((gap) => `${gap.vs}:${gap.path}`),
      ["claudeAgent:streaming.streamsToolOutput"],
    );
  });
});

describe("features", () => {
  const cells = (matrix: ReturnType<typeof buildFeatureMatrix>, id: string) =>
    matrix.features.find((feature) => feature.id === id)!.cells;

  it("scores what a reference has, and leaves n/a and unknown out", () => {
    const matrix = buildFeatureMatrix([
      facts("kiro", { listsSkills: true, importsSessions: true }),
      facts("hermes", { snapshot: { supportsConversationRollback: false } }),
      facts("codex", { listsSkills: true, textGenerationReadsOptions: true }),
      facts("claudeAgent"),
      facts("antigravity"),
    ]);
    assert.deepEqual(
      matrix.providers.map((provider) => provider.driver),
      ["claudeAgent", "codex", "antigravity", "hermes", "kiro"],
    );
    assert.equal(cells(matrix, "textGenerationOptions").hermes?.status, "unknown");
    assert.equal(cells(matrix, "usagePermission").hermes?.status, "na");
    // Only Kiro imports sessions here, so it is shown and not scored.
    assert.isFalse(matrix.features.find((feature) => feature.id === "sessionImport")?.scored);
    assert.deepEqual(
      matrix.gaps.map(({ id, references }) => [id, references]),
      [
        ["rewind", ["claudeAgent", "codex", "antigravity"]],
        ["skills", ["codex"]],
      ],
    );
    // Plan mode and text generation, out of those plus rewind and skills.
    assert.equal(matrix.providers.find(({ driver }) => driver === "hermes")?.score, 50);
    assert.deepEqual(matrix.contradictions, [
      { driver: "hermes", claim: "conversation rollback", actual: true, told: false },
    ]);
  });

  it("reports lost cells, features and providers against a baseline", () => {
    const before = buildFeatureMatrix([
      ...providers.filter(({ driver }) => driver !== "codex"),
      facts("codex", { listsSkills: true }),
      facts("kiro", { listsSkills: true }),
    ]);
    const now = buildFeatureMatrix(providers);
    const after = {
      ...now,
      features: now.features.filter((feature) => feature.id !== "sessionImport"),
    };
    const lost = featureRegressions(after, before);
    assert.include(lost, "Skills in the composer, `codex`: yes → no");
    assert.include(lost, "Skills in the composer, `kiro`: yes → no longer a built-in provider");
    assert.include(lost, "Imports existing sessions: no longer compared");
  });
});

describe("computeProviderMetrics", () => {
  const run = (overrides: Partial<RunRow> & Pick<RunRow, "runId" | "ordinal">): RunRow => ({
    threadId: "t1",
    provider: "hermes",
    status: "completed",
    requestedAt: "2026-01-01T00:00:00.000Z",
    startedAt: "2026-01-01T00:00:02.000Z",
    completedAt: "2026-01-01T00:00:10.000Z",
    ...overrides,
  });
  const item = (runId: string, type: string, at: string, status = "completed"): ItemRow => ({
    runId,
    type,
    status,
    startedAt: at,
  });

  it("splits cold and warm starts and leaves out runs queued behind another", () => {
    const metrics = computeProviderMetrics(
      [
        run({ runId: "r1", ordinal: 1 }),
        // Sent after r1 finished: a warm start.
        run({
          runId: "r2",
          ordinal: 2,
          requestedAt: "2026-01-01T00:00:20.000Z",
          startedAt: "2026-01-01T00:00:20.500Z",
          completedAt: "2026-01-01T00:00:30.000Z",
        }),
        // Sent while r2 ran: its wait is the queue, not the provider.
        run({
          runId: "r3",
          ordinal: 3,
          status: "failed",
          requestedAt: "2026-01-01T00:00:25.000Z",
          startedAt: "2026-01-01T00:00:30.000Z",
          completedAt: "2026-01-01T00:00:31.000Z",
        }),
      ],
      [
        item("r1", "command_execution", "2026-01-01T00:00:03.000Z"),
        item("r1", "assistant_message", "2026-01-01T00:00:05.000Z"),
        item("r1", "dynamic_tool", "2026-01-01T00:00:04.000Z", "running"),
        item("r2", "reasoning", "2026-01-01T00:00:21.000Z"),
        item("r2", "assistant_message", "2026-01-01T00:00:22.000Z"),
      ],
    );
    assert.deepEqual(metrics.coldStartMs, stats([2000]));
    assert.deepEqual(metrics.warmStartMs, stats([500]));
    assert.deepEqual(metrics.coldFirstActivityMs, stats([3000]));
    assert.deepEqual(metrics.warmFirstTextMs, stats([2000]));
    assert.equal(metrics.failed, 1);
    assert.equal(metrics.stuckItems, 1);
    assert.equal(metrics.typedToolShare, 0.5);
    assert.equal(metrics.reasoningPerAssistantMessage, 0.5);
  });
});

describe("latency", () => {
  const metrics = (p50: number): ProviderMetrics => {
    const one = { n: 1, p50, p90: p50 };
    return {
      runs: 1,
      completed: 1,
      failed: 0,
      cancelled: 0,
      interrupted: 0,
      coldStartMs: one,
      warmStartMs: one,
      coldFirstActivityMs: one,
      warmFirstActivityMs: one,
      coldFirstTextMs: one,
      warmFirstTextMs: one,
      runMs: one,
      reasoningPerAssistantMessage: null,
      typedToolShare: null,
      errorItemsPerRun: null,
      stuckItems: 0,
    };
  };

  it("scores Hermes against the reference, capped at as fast", () => {
    assert.equal(latencyScore(compareLatency(metrics(4000), metrics(1000))), 25);
    assert.equal(latencyScore(compareLatency(metrics(500), metrics(1000))), 100);
    assert.isNull(latencyScore(compareLatency(undefined, metrics(1000))));
  });
});

describe("reliability", () => {
  it("counts a scenario that never passes, and ignores single samples", () => {
    const live = (samples: number, passed: number) => ({
      samples,
      passed,
      assertion: null,
      failure: null,
    });
    assert.equal(
      reliabilityScore({ live: [live(2, 2), live(2, 0), live(1, 0)], stack: undefined }),
      50,
    );
  });
});

describe("parseReplayReport", () => {
  it("reads scenario and driver from the replay test titles, and drops skipped ones", () => {
    const results = parseReplayReport({
      testResults: [
        {
          assertionResults: [
            {
              title: "runs simple/hermes through OrchestratorV2 using deterministic replay",
              status: "passed",
            },
            {
              title:
                "runs thread_rollback/claudeAgent through OrchestratorV2 using deterministic replay",
              status: "failed",
              failureMessages: ["boom"],
            },
            {
              title: "runs simple/claudeAgent through OrchestratorV2 using deterministic replay",
              status: "skipped",
            },
            { title: "something else", status: "passed" },
          ],
        },
      ],
    });
    assert.deepEqual(
      [...results.entries()],
      [
        ["simple/hermes", { passed: true }],
        ["thread_rollback/claudeAgent", { passed: false, failure: "boom" }],
      ],
    );
  });
});

describe("buildScorecard", () => {
  it("does not call an undeclared capability a gap once a scenario at parity shows it", () => {
    const turns = (declared: boolean) => ({
      turns: { supportsActiveSteering: declared, supportsQueuedMessages: declared },
    });
    const { capabilities } = buildScorecard({
      manifest: [
        {
          name: "shared",
          facet: "control",
          hermes: { kind: "applicable" },
          exercises: ["turns.supportsActiveSteering"],
        },
        {
          name: "own",
          facet: "control",
          hermes: { kind: "applicable" },
          exercises: ["turns.supportsQueuedMessages"],
        },
      ],
      inventory: { ...inventory, capabilities: { hermes: turns(false), codex: turns(true) } },
      replay,
      live: [],
      stack: null,
      field: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    assert.deepEqual(
      capabilities.behind.map((gap) => gap.path),
      ["turns.supportsQueuedMessages"],
    );
    assert.deepEqual(capabilities.undeclared, [
      { path: "turns.supportsActiveSteering", scenario: "shared" },
    ]);
  });

  it("puts a live pass waiting to be recorded ahead of fixes worth the same", () => {
    const card = buildScorecard({
      manifest: [
        { name: "shared", facet: "turns", hermes: { kind: "applicable" } },
        { name: "unrecorded", facet: "turns", hermes: { kind: "applicable" } },
        { name: "broken", facet: "turns", hermes: { kind: "applicable" } },
        { name: "claude_only_tool", facet: "turns", hermes: { kind: "applicable" } },
      ],
      inventory,
      replay,
      live: [liveReport("unrecorded", true)],
      stack: null,
      field: null,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    // One live sample says nothing about reliability, so only turns (1/4) is scored.
    assert.deepEqual(card.headline, { parity: 25, facets: ["turns"] });
    // The feature score has its own field and leaves the headline alone.
    assert.isNumber(card.features?.providers[0]?.score);
    assert.deepEqual(card.claudeParity, { passed: 1, covered: 2 });
    assert.deepEqual(
      card.nextSteps.map((step) => step.scenario),
      ["unrecorded", "broken", "claude_only_tool"],
    );
  });
});
