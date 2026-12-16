import { describe, expect, it } from "vite-plus/test";

import {
  resolveUsageAlert,
  usageAlertAppliesToThread,
  usageAlertRuleMatches,
  usageAlertThresholds,
} from "./usageAlerts";

const rule = (
  scope: "provider" | "model",
  targets: string[],
  thresholds: Record<string, number>,
  id = "r",
) => ({ id, scope, targets, thresholds });

const window = (kind: string, remainingPercent: number, id = kind) => ({
  id,
  kind,
  label: kind,
  remainingPercent,
});

describe("usageAlertRuleMatches", () => {
  it("matches a provider rule by driver kind", () => {
    const r = rule("provider", ["claudeAgent"], {});
    expect(usageAlertRuleMatches(r, { driver: "claudeAgent", model: null })).toBe(true);
    expect(usageAlertRuleMatches(r, { driver: "codex", model: "claude-opus-5" })).toBe(false);
  });

  it("matches a model rule on the bare slug, ignoring hub prefixes", () => {
    const r = rule("model", ["claude-opus-5-5"], {});
    expect(
      usageAlertRuleMatches(r, { driver: "hermes", model: "custom:cliproxy:claude-opus-5-5" }),
    ).toBe(true);
    expect(usageAlertRuleMatches(r, { driver: "hermes", model: "claude-sonnet-5" })).toBe(false);
    expect(usageAlertRuleMatches(r, { driver: "hermes", model: null })).toBe(false);
  });

  it("matches nothing while the rule has no targets", () => {
    expect(usageAlertRuleMatches(rule("provider", [], {}), { driver: "codex", model: null })).toBe(
      false,
    );
  });
});

describe("usageAlertThresholds", () => {
  it("keeps the earliest-warning threshold per window and skips zeros", () => {
    const thresholds = usageAlertThresholds(
      [
        rule("provider", ["claudeAgent"], { session: 25, weekly: 0 }, "a"),
        rule("model", ["claude-opus-5-5"], { session: 40, weekly: 10 }, "b"),
        rule("provider", ["codex"], { session: 90 }, "c"),
      ],
      { driver: "claudeAgent", model: "claude-opus-5-5" },
    );
    expect(Object.fromEntries(thresholds)).toEqual({ session: 40, weekly: 10 });
  });
});

describe("resolveUsageAlert", () => {
  const thresholds = new Map([
    ["session", 25],
    ["weekly", 10],
  ]);

  it("stays quiet above every threshold", () => {
    expect(resolveUsageAlert([window("session", 26), window("weekly", 11)], thresholds)).toBeNull();
  });

  it("warns at the threshold itself", () => {
    const alert = resolveUsageAlert([window("session", 25), window("weekly", 60)], thresholds);
    expect(alert?.level).toBe("low");
    expect(alert?.windows.map((w) => w.kind)).toEqual(["session"]);
  });

  it("turns red once a window is spent and lists the emptiest first", () => {
    const alert = resolveUsageAlert([window("session", 12), window("weekly", 0)], thresholds);
    expect(alert?.level).toBe("out");
    expect(alert?.windows.map((w) => w.kind)).toEqual(["weekly", "session"]);
  });

  it("ignores windows with no threshold", () => {
    expect(resolveUsageAlert([window("monthly", 0)], thresholds)).toBeNull();
  });
});

describe("usageAlertAppliesToThread", () => {
  it("rings every matched thread by default, or only running ones", () => {
    expect(usageAlertAppliesToThread({ threads: "all" }, false)).toBe(true);
    expect(usageAlertAppliesToThread({ threads: "running" }, false)).toBe(false);
    expect(usageAlertAppliesToThread({ threads: "running" }, true)).toBe(true);
  });
});
