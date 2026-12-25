import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type UsageLimitSourceConfig,
} from "@t3tools/contracts/settings";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { describe, expect, it } from "@effect/vitest";

import {
  listUsageLimitSources,
  planUsageLimitSourceAdd,
  planUsageLimitSourceEdit,
  planUsageLimitSourceEnabled,
  planUsageLimitSourceRemoval,
} from "./usageLimitSources.ts";

describe("usage limit sources", () => {
  it.each([
    ["http://proxy.test:8318/hub-a", "http://proxy.test:8318/hub-b"],
    ["localhost:8318", "localhost:9318"],
  ])("retains saved configurations for %s and %s", (firstUrl, secondUrl) => {
    let settings: ServerSettings = DEFAULT_SERVER_SETTINGS;
    const sources = [
      [firstUrl, "First hub", "first-key"],
      [secondUrl, "Second hub", "second-key"],
      [`${secondUrl}/extra`, "Third hub", "third-key"],
    ] as const;
    for (const [url, label, managementKey] of sources) {
      const [write] = planUsageLimitSourceAdd(
        [{ environmentId: "local", label: "Local", sources: settings.usageLimitSources }],
        { url, label, managementKey },
      );
      settings = applyServerSettingsPatch(settings, write!.patch);
    }
    expect(Object.values(settings.usageLimitSources)).toEqual(
      sources.map(([url, label, managementKey]) => ({
        kind: "cliproxy",
        url,
        label,
        managementKey,
        enabled: true,
      })),
    );
  });

  it("keeps one entry per hub on each environment, whatever id it was saved under", () => {
    const sandbox = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      usageLimitSources: {
        [UsageLimitSourceId.make("cliproxy-10.0.0.7-8317")]: {
          kind: "cliproxy",
          url: "http://10.0.0.7:8317/",
          managementKey: "old-key",
          enabled: true,
        },
      },
    });
    let environments = [
      { environmentId: "sandbox", label: "Sandbox", settings: sandbox },
      { environmentId: "laptop", label: "Laptop", settings: DEFAULT_SERVER_SETTINGS },
    ];
    const targets = () =>
      environments.map(({ environmentId, label, settings }) => ({
        environmentId,
        label,
        sources: settings.usageLimitSources,
      }));
    const apply = (writes: ReturnType<typeof planUsageLimitSourceAdd<string>>) => {
      environments = environments.map((environment) => {
        const write = writes.find((entry) => entry.environmentId === environment.environmentId);
        return write === undefined
          ? environment
          : {
              ...environment,
              settings: applyServerSettingsPatch(environment.settings, write.patch),
            };
      });
    };

    expect(listUsageLimitSources(targets())).toEqual([
      {
        url: "http://10.0.0.7:8317/",
        label: "http://10.0.0.7:8317/",
        enabled: true,
        cells: [
          {
            environmentId: "sandbox",
            id: "cliproxy-10.0.0.7-8317",
            source: sandbox.usageLimitSources[UsageLimitSourceId.make("cliproxy-10.0.0.7-8317")],
          },
        ],
        missingFrom: [targets()[1]],
      },
    ]);

    apply(
      planUsageLimitSourceAdd(targets(), {
        url: "http://10.0.0.7:8317",
        managementKey: "new-key",
        label: "Hub",
      }),
    );
    for (const { settings } of environments) {
      expect(Object.values(settings.usageLimitSources)).toEqual([
        {
          kind: "cliproxy",
          url: "http://10.0.0.7:8317",
          managementKey: "new-key",
          label: "Hub",
          enabled: true,
        },
      ]);
    }
    expect(listUsageLimitSources(targets())[0]?.missingFrom).toEqual([]);

    apply(planUsageLimitSourceRemoval(targets(), "http://10.0.0.7:8317/"));
    expect(environments.map(({ settings }) => settings.usageLimitSources)).toEqual([{}, {}]);
  });

  it("edits a hub everywhere without sending one environment's key to another", () => {
    const hub = (url: string, managementKey: UsageLimitSourceConfig["managementKey"]) => ({
      kind: "cliproxy" as const,
      url,
      managementKey,
      enabled: false,
    });
    const reference = {
      provider: SecretProviderId.make("onepassword"),
      reference: "op://vault/hub/key",
    };
    const previous = hub("https://hub.test", reference);
    const targets = [
      { environmentId: "a", label: "A", sources: { first: previous } },
      { environmentId: "b", label: "B", sources: { second: hub("https://hub.test/", "stored-b") } },
      { environmentId: "c", label: "C", sources: {} },
    ];
    const sources = (writes: ReturnType<typeof planUsageLimitSourceEdit<string>>) =>
      writes.map(({ environmentId, patch }) => [environmentId, patch.usageLimitSources]);

    // The form still holds A's reference, so B keeps its own key and address, and C has no key.
    expect(
      sources(
        planUsageLimitSourceEdit(targets, previous, {
          url: "https://hub.test",
          label: "Hub",
          managementKey: reference,
          enabled: false,
        }),
      ),
    ).toEqual([
      ["a", { first: { ...previous, label: "Hub" } }],
      ["b", { second: { ...hub("https://hub.test/", "stored-b"), label: "Hub" } }],
    ]);

    expect(
      sources(
        planUsageLimitSourceEdit(targets, previous, {
          url: "https://moved.test",
          label: "",
          managementKey: "new-key",
          enabled: false,
        }),
      ),
    ).toEqual([
      ["a", { first: hub("https://moved.test", "new-key") }],
      ["b", { second: hub("https://moved.test", "new-key") }],
      ["c", { "cliproxy-moved.test": hub("https://moved.test", "new-key") }],
    ]);

    expect(sources(planUsageLimitSourceEnabled(targets, "https://hub.test", true))).toEqual([
      ["a", { first: { ...previous, enabled: true } }],
      ["b", { second: { ...hub("https://hub.test/", "stored-b"), enabled: true } }],
    ]);
  });

  it("leaves HTTP quota sources out of hub listing, adds and removals", () => {
    const httpId = UsageLimitSourceId.make("http-quota.test");
    const sources = {
      [httpId]: {
        kind: "http" as const,
        url: "https://quota.test/v1",
        managementKey: "token",
        enabled: true,
      },
    };
    const targets = [
      { environmentId: "local", label: "Local", sources },
      { environmentId: "laptop", label: "Laptop", sources: {} },
    ];

    expect(listUsageLimitSources(targets)).toEqual([]);
    expect(planUsageLimitSourceRemoval(targets, "https://quota.test/v1")).toEqual([]);
    const [write] = planUsageLimitSourceAdd(targets, {
      url: "https://quota.test/v1",
      managementKey: "hub-key",
    });
    const added = Object.keys(write!.patch.usageLimitSources ?? {});
    expect(added).toHaveLength(1);
    expect(added[0]).not.toBe(httpId);
  });
});
