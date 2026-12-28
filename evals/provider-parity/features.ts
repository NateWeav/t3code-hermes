/**
 * The product features compared across every built-in provider. Whether a provider has one is read
 * from the facts `apps/server/scripts/parityFeatures.ts` collects off the running code, never typed
 * in here. Only `na` is written by hand: a feature the provider cannot have, with the reason.
 */
import type { ProviderFacts } from "../../apps/server/scripts/parityFeatures.ts";

export type { ProviderFacts };

/** Scored first and shown first; the other built-in providers follow in registry order. */
export const FEATURE_REFERENCES = ["claudeAgent", "codex", "antigravity"] as const;
const SUBJECT = "hermes";

export interface ParityFeature {
  readonly id: string;
  readonly label: string;
  /** Null when the probe could not tell. */
  readonly has: (facts: ProviderFacts) => boolean | null;
  readonly na?: (facts: ProviderFacts) => string | undefined;
  /** Why `has` is null, from the probe. */
  readonly unknown?: (facts: ProviderFacts) => string | null;
}

const agentDecides = (facts: ProviderFacts) =>
  facts.driver === "acpRegistry"
    ? "Depends on the agent the user configures; the sandbox has none."
    : undefined;
const noTextGeneration = (facts: ProviderFacts) =>
  facts.generatesText === false ? "Has no text generation." : undefined;

export const PARITY_FEATURES: ReadonlyArray<ParityFeature> = [
  {
    id: "rewind",
    label: "Rewind a conversation",
    has: (facts) => facts.allowsRollback && facts.snapshot.supportsConversationRollback !== false,
  },
  {
    id: "planMode",
    label: "Plan mode toggle",
    has: (facts) => facts.snapshot.showInteractionModeToggle !== false,
  },
  {
    id: "signIn",
    label: "Sign in from T3 Code",
    has: (facts) => facts.hasAuthController && facts.snapshot.setup?.canAuthenticate === true,
    na: agentDecides,
  },
  {
    id: "install",
    label: "Install from T3 Code",
    has: (facts) => facts.snapshot.setup?.canInstall === true,
    na: (facts) =>
      facts.bundled ? "Runs on an SDK that ships with T3 Code." : agentDecides(facts),
  },
  {
    id: "skills",
    label: "Skills in the composer",
    has: (facts) => facts.listsSkills,
    na: agentDecides,
  },
  {
    id: "mcpDiscovery",
    label: "Finds the agent's own MCP servers",
    has: (facts) => facts.discoversMcpServers,
    na: agentDecides,
  },
  {
    id: "sessionImport",
    label: "Imports existing sessions",
    has: (facts) => facts.importsSessions,
  },
  {
    id: "viewedSession",
    label: "Keeps a viewed thread's session warm",
    has: (facts) => facts.keepsViewedSessions,
  },
  {
    id: "usageLimitFailure",
    label: "Tells usage limits from other failures",
    has: (facts) => facts.classifiesUsageLimits,
  },
  {
    id: "usageHistory",
    label: "Usage history",
    has: (facts) => facts.readsUsageHistory,
  },
  {
    id: "usagePermission",
    label: "Usage reads wait for permission",
    has: (facts) => facts.respectsUsagePermission,
    na: (facts) => (facts.readsUsageHistory ? undefined : "Reads no usage history."),
  },
  {
    id: "textGeneration",
    label: "Writes titles and commit messages",
    has: (facts) => facts.generatesText,
    unknown: (facts) => facts.textGenerationNote,
  },
  {
    id: "textGenerationOptions",
    label: "Reasoning options apply to that text",
    has: (facts) => facts.textGenerationReadsOptions,
    na: noTextGeneration,
    unknown: (facts) => facts.textGenerationNote,
  },
  {
    id: "reviewGuides",
    label: "Writes review guides",
    has: (facts) => facts.investigatesCheckout,
    na: noTextGeneration,
  },
];

/** What the provider's own code can do against what its snapshot tells clients. */
const CLAIMS: ReadonlyArray<{
  readonly claim: string;
  readonly actual: (facts: ProviderFacts) => boolean | null;
  readonly told: (facts: ProviderFacts) => boolean;
}> = [
  {
    claim: "conversation rollback",
    actual: (facts) => facts.allowsRollback,
    // Clients read an absent flag as supported, for this one and the two below.
    told: (facts) => facts.snapshot.supportsConversationRollback !== false,
  },
  {
    claim: "plan mode",
    actual: (facts) => facts.emitsProposedPlan,
    told: (facts) => facts.snapshot.showInteractionModeToggle !== false,
  },
  {
    claim: "text generation",
    actual: (facts) => facts.generatesText,
    told: (facts) => facts.snapshot.supportsTextGeneration !== false,
  },
];

export type FeatureStatus = "yes" | "no" | "na" | "unknown";

export interface FeatureCell {
  readonly status: FeatureStatus;
  readonly reason?: string;
}

export interface FeatureMatrix {
  readonly providers: ReadonlyArray<{
    readonly driver: string;
    readonly displayName: string;
    /** 0-100 over the features a reference has, leaving out `na` and `unknown`. */
    readonly score: number | null;
  }>;
  readonly features: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    /** Some reference has it, so it counts toward the score. */
    readonly scored: boolean;
    readonly cells: Readonly<Record<string, FeatureCell>>;
  }>;
  /** Scored features Hermes lacks, with the references that have them. */
  readonly gaps: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly references: ReadonlyArray<string>;
  }>;
  readonly contradictions: ReadonlyArray<{
    readonly driver: string;
    readonly claim: string;
    readonly actual: boolean;
    readonly told: boolean;
  }>;
}

function featureCell(feature: ParityFeature, facts: ProviderFacts): FeatureCell {
  const reason = feature.na?.(facts);
  if (reason !== undefined) return { status: "na", reason };
  const has = feature.has(facts);
  if (has !== null) return { status: has ? "yes" : "no" };
  return { status: "unknown", reason: feature.unknown?.(facts) ?? "The probe could not tell." };
}

export function buildFeatureMatrix(
  facts: ReadonlyArray<ProviderFacts>,
  manifest: ReadonlyArray<ParityFeature> = PARITY_FEATURES,
): FeatureMatrix {
  const lead: ReadonlyArray<string> = [...FEATURE_REFERENCES, SUBJECT];
  const missing = lead.filter((driver) => !facts.some((entry) => entry.driver === driver));
  if (missing.length > 0) throw new Error(`No longer a built-in provider: ${missing.join(", ")}`);
  const rank = (driver: string) => {
    const index = lead.indexOf(driver);
    return index === -1 ? lead.length : index;
  };
  const ordered = [...facts].sort((a, b) => rank(a.driver) - rank(b.driver));

  const features = manifest.map((feature) => {
    const cells = Object.fromEntries(
      ordered.map((entry) => [entry.driver, featureCell(feature, entry)]),
    );
    return {
      id: feature.id,
      label: feature.label,
      scored: FEATURE_REFERENCES.some((driver) => cells[driver]!.status === "yes"),
      cells,
    };
  });
  const scored = features.filter((feature) => feature.scored);

  return {
    providers: ordered.map(({ driver, displayName }) => {
      const counted = scored
        .map((feature) => feature.cells[driver]!.status)
        .filter((status) => status === "yes" || status === "no");
      const has = counted.filter((status) => status === "yes").length;
      return {
        driver,
        displayName,
        score: counted.length === 0 ? null : Math.round((1000 * has) / counted.length) / 10,
      };
    }),
    features,
    gaps: scored
      .filter((feature) => feature.cells[SUBJECT]!.status === "no")
      .map(({ id, label, cells }) => ({
        id,
        label,
        references: FEATURE_REFERENCES.filter((driver) => cells[driver]!.status === "yes"),
      })),
    contradictions: ordered.flatMap((entry) =>
      CLAIMS.flatMap(({ claim, actual, told }) => {
        const can = actual(entry);
        return can === null || can === told(entry)
          ? []
          : [{ driver: entry.driver, claim, actual: can, told: told(entry) }];
      }),
    ),
  };
}

/** Everything a run has lost since the baseline, including whole features and providers. */
export function featureRegressions(
  current: FeatureMatrix,
  baseline: FeatureMatrix,
): ReadonlyArray<string> {
  return baseline.features.flatMap((before) => {
    const now = current.features.find((feature) => feature.id === before.id);
    if (now === undefined) return [`${before.label}: no longer compared`];
    return Object.entries(before.cells).flatMap(([driver, cell]) => {
      if (cell.status !== "yes") return [];
      const status = now.cells[driver]?.status ?? "no longer a built-in provider";
      return status === "yes" ? [] : [`${before.label}, \`${driver}\`: yes → ${status}`];
    });
  });
}

const CELL: Readonly<Record<FeatureStatus, string>> = {
  yes: "yes",
  no: "**no**",
  na: "n/a",
  unknown: "?",
};

export function renderFeatures(
  matrix: FeatureMatrix,
  baseline: FeatureMatrix | undefined,
  delta: (current: number | null | undefined, previous: number | null | undefined) => string,
): ReadonlyArray<string> {
  const { providers, features } = matrix;
  const name = (driver: string) =>
    providers.find((provider) => provider.driver === driver)?.displayName ?? driver;
  const lines = [
    `## Features`,
    "",
    `| Feature | ${providers.map((provider) => provider.displayName).join(" | ")} |`,
    `| --- |${providers.map(() => " --- |").join("")}`,
  ];
  for (const feature of features) {
    const cells = providers.map(({ driver }) => {
      const { status } = feature.cells[driver]!;
      const before = baseline?.features.find(({ id }) => id === feature.id)?.cells[driver]?.status;
      return before === undefined || before === status
        ? CELL[status]
        : `${CELL[status]} (was ${before})`;
    });
    lines.push(
      `| ${feature.label}${feature.scored ? "" : " (not scored)"} | ${cells.join(" | ")} |`,
    );
  }
  const scores = providers.map(({ driver, score }) => {
    const before = baseline?.providers.find((provider) => provider.driver === driver)?.score;
    return `${score ?? "–"}${delta(score, before)}`;
  });
  lines.push(
    `| **Score** | ${scores.join(" | ")} |`,
    "",
    `Scored over the features ${FEATURE_REFERENCES.map(name).join(", ")} have between them. \`n/a\` and \`?\` are left out.`,
    "",
    `### Hermes gaps`,
    "",
    ...(matrix.gaps.length === 0
      ? ["None."]
      : matrix.gaps.map(
          ({ label, references }) => `- ${label} (${references.map(name).join(", ")})`,
        )),
    "",
    `### Snapshot contradicts the provider's code`,
    "",
    ...(matrix.contradictions.length === 0
      ? ["None."]
      : matrix.contradictions.map(
          ({ driver, claim, actual }) =>
            `- ${name(driver)}: ${claim} ${actual ? "is supported, but the snapshot hides it from clients" : "is not supported, but the snapshot lets clients offer it"}`,
        )),
    "",
  );
  const notes = features.flatMap((feature) =>
    providers.flatMap(({ driver, displayName }) => {
      const { status, reason } = feature.cells[driver]!;
      return reason === undefined
        ? []
        : [`- ${feature.label}, ${displayName} (${CELL[status]}): ${reason}`];
    }),
  );
  if (notes.length > 0) lines.push(`### Not compared`, "", ...notes, "");
  const regressions = baseline === undefined ? [] : featureRegressions(matrix, baseline);
  if (regressions.length > 0) {
    lines.push(`### Feature regressions`, "", ...regressions.map((line) => `- ${line}`), "");
  }
  return lines;
}
