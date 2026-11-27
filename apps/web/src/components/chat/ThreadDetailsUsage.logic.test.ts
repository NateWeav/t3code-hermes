import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageLimits,
  type UsageLimitSourceSnapshot,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  poolSources,
  resolveThreadDetailsLimits,
  resolveThreadHttpQuotas,
  resolveThreadUsageGroups,
} from "./ThreadDetailsUsage.logic";

const now = Date.parse("2026-10-30T12:00:00.000Z");
const checkedAt = "2026-10-30T11:59:00.000Z";
const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("claudeAgent");

function limitsAt(usedPercent: number): ServerProviderUsageLimits {
  return {
    checkedAt,
    windows: [
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent,
        windowDurationMins: 300,
        resetsAt: "2026-10-30T13:17:00.000Z",
      },
    ],
  };
}

const unsupported: ServerProviderUsageLimits = {
  checkedAt,
  windows: [],
  unavailable: { reason: "unsupported" },
};

function claudeInstance(usageLimits: ServerProviderUsageLimits): ServerProvider {
  return {
    instanceId,
    driver: claude,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: {
      status: "authenticated",
      type: "customEndpoint",
      label: "Custom API endpoint",
      endpoint: "http://127.0.0.1:8317",
    },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits,
  };
}

interface HubAccountInput {
  readonly id: string;
  readonly driver?: ProviderDriverKind;
  readonly models?: readonly string[];
  readonly limits: ServerProviderUsageLimits;
}

function hub(
  label: string,
  accounts: readonly HubAccountInput[],
  origin = "http://127.0.0.1:8317",
): UsageLimitSourceSnapshot {
  return {
    id: UsageLimitSourceId.make(label),
    kind: "cliproxy",
    label,
    origin,
    checkedAt,
    accounts: accounts.map((account) => ({
      id: account.id,
      driver: account.driver ?? claude,
      ...(account.models ? { models: account.models } : {}),
      usageLimits: account.limits,
    })),
  };
}

function shown(
  own: ServerProviderUsageLimits,
  sources: readonly UsageLimitSourceSnapshot[],
  model: string | null,
) {
  const resolved = resolveThreadDetailsLimits(
    instanceId,
    model,
    [claudeInstance(own)],
    sources,
    now,
  );
  if (resolved?.kind !== "pool") return resolved;
  return {
    kind: resolved.kind,
    rows: resolved.windows.map((window) => ({
      label: window.label,
      left: window.remainingPercent,
      accounts: window.members.length,
      from: poolSources(window),
    })),
  };
}

describe("resolveThreadDetailsLimits", () => {
  it("keeps an instance's failed reading instead of a hub it is not sent to", () => {
    const failed: ServerProviderUsageLimits = {
      checkedAt,
      windows: [],
      unavailable: { reason: "probeFailed" },
    };
    const direct = { ...claudeInstance(failed), auth: { status: "authenticated" as const } };
    const elsewhere = claudeInstance(unsupported);
    const readableHub = hub("Hub", [{ id: "a.json", limits: limitsAt(20) }]);
    const otherHub = hub("Other", [{ id: "a.json", limits: limitsAt(20) }], "http://hub");
    expect(resolveThreadDetailsLimits(instanceId, null, [direct], [readableHub], now)).toEqual({
      kind: "instance",
      limits: failed,
    });
    expect(resolveThreadDetailsLimits(instanceId, null, [elsewhere], [otherHub], now)).toEqual({
      kind: "instance",
      limits: unsupported,
    });
  });

  it("pools only the accounts the hub routes the model to, even of another driver", () => {
    const sources = [
      hub("Hub", [
        { id: "a.json", models: ["claude-opus-5-5"], limits: limitsAt(10) },
        { id: "c.json", driver: codex, models: ["gpt-5.6-sol"], limits: limitsAt(30) },
      ]),
    ];
    expect(shown(unsupported, sources, "gpt-5.6-sol[1m]")).toEqual({
      kind: "pool",
      rows: [{ label: "Session", left: 70, accounts: 1, from: { hubs: ["Hub"], signedIn: false } }],
    });
  });

  it("pools a Hermes thread's hub accounts by the provider its model names", () => {
    const hermes = {
      ...claudeInstance(unsupported),
      instanceId: ProviderInstanceId.make("hermes"),
      driver: ProviderDriverKind.make("hermes"),
      auth: { status: "authenticated" as const },
    };
    const sources = [
      hub("Hub", [
        { id: "a.json", limits: limitsAt(10) },
        { id: "c.json", driver: codex, limits: limitsAt(30) },
      ]),
    ];
    for (const usageLimits of [unsupported, undefined]) {
      const resolved = resolveThreadDetailsLimits(
        hermes.instanceId,
        "custom:cliproxyapi:gpt-6.1-sol",
        [{ ...hermes, usageLimits }],
        sources,
        now,
      );
      expect(resolved?.kind === "pool" && resolved.windows.map((w) => w.remainingPercent)).toEqual([
        70,
      ]);
    }
  });
});

describe("resolveThreadHttpQuotas", () => {
  it("shows only the quota accounts bound to the thread's provider instance", () => {
    const window = { id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 35 } as const;
    const source: UsageLimitSourceSnapshot = {
      id: UsageLimitSourceId.make("quota"),
      kind: "http",
      label: "Quota server",
      checkedAt,
      accounts: [],
      quotaAccounts: [
        { id: "bound", label: "Work plan", providerInstanceId: instanceId, windows: [window] },
        { id: "unbound", label: "Unbound", windows: [window] },
        {
          id: "other",
          label: "Other plan",
          providerInstanceId: ProviderInstanceId.make("other"),
          windows: [window],
        },
      ],
    };
    expect(
      resolveThreadHttpQuotas(instanceId, [source]).map((quota) => quota.accountLabel),
    ).toEqual(["Work plan"]);
    expect(resolveThreadHttpQuotas(null, [source])).toEqual([]);
  });
});

describe("resolveThreadUsageGroups", () => {
  const hermesId = ProviderInstanceId.make("hermes");
  const codexId = ProviderInstanceId.make("codex");
  const hermes: ServerProvider = {
    ...claudeInstance(unsupported),
    instanceId: hermesId,
    driver: ProviderDriverKind.make("hermes"),
    auth: { status: "authenticated" },
  };
  const codexInstance: ServerProvider = {
    ...claudeInstance(limitsAt(40)),
    instanceId: codexId,
    driver: codex,
    auth: { status: "authenticated" },
    models: [{ slug: "gpt-6.1-sol", name: "GPT-6.1 Sol", isCustom: false, capabilities: null }],
  };
  const sources = [
    hub("Hub", [
      { id: "a.json", models: ["claude-opus-5-5"], limits: limitsAt(10) },
      { id: "c.json", driver: codex, models: ["gpt-6.1-sol"], limits: limitsAt(60) },
    ]),
  ];
  const subagent = (
    providerInstanceId: ProviderInstanceId,
    model: string | null,
  ): Parameters<typeof resolveThreadUsageGroups>[0]["subagents"][number] => ({
    providerInstanceId,
    model,
  });
  const groups = (subagents: ReturnType<typeof subagent>[]) =>
    resolveThreadUsageGroups({
      providerInstanceId: hermesId,
      model: "custom:cliproxy:claude-opus-5-5",
      subagents,
      providers: [hermes, codexInstance],
      sources,
      now,
    }).map((group) => ({
      label: group.label,
      primary: group.primary,
      left:
        group.limits?.kind === "pool"
          ? group.limits.windows.map((window) => window.remainingPercent)
          : group.limits?.limits.windows.map((window) => 100 - window.usedPercent),
    }));

  it("shows only the thread's provider when no subagent ran elsewhere", () => {
    expect(groups([subagent(hermesId, "custom:cliproxy:claude-opus-5-5")])).toEqual([
      { label: "Hermes", primary: true, left: [90] },
    ]);
  });

  it("names a provider's group by the provider, not the model a subagent happened to use", () => {
    expect(groups([subagent(codexId, "gpt-6.1-sol"), subagent(codexId, "gpt-6.1-astra")])).toEqual([
      { label: "Hermes", primary: true, left: [90] },
      { label: "Codex", primary: false, left: [60] },
    ]);
  });

  it("adds another model on the same instance only when its bars differ", () => {
    expect(
      groups([
        // Same Claude pool as the thread's own model: nothing new to show.
        subagent(hermesId, "custom:cliproxy:claude-haiku-5-5"),
        subagent(hermesId, "custom:cliproxy:gpt-6.1-sol"),
      ]),
    ).toEqual([
      {
        label: "Hermes · custom:cliproxy:claude-opus-5-5, custom:cliproxy:claude-haiku-5-5",
        primary: true,
        left: [90],
      },
      { label: "Hermes · custom:cliproxy:gpt-6.1-sol", primary: false, left: [40] },
    ]);
  });

  it("skips remote children and providers this environment does not have", () => {
    expect(
      groups([
        { ...subagent(codexId, "gpt-6.1-sol"), remoteChild: {} as never },
        subagent(ProviderInstanceId.make("gone"), "x"),
      ]),
    ).toHaveLength(1);
  });
});
