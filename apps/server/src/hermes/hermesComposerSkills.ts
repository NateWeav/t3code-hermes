// oxlint-disable effecttsgo/node-builtin-import -- Resolves skill roots with the Node APIs the skill reader uses.
/** The skills one Hermes session can load, and how a message asks Hermes to load them. */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { userTextOfExpandedCitations } from "@t3tools/shared/assistantCitations";
import { matchSkillMentions, SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { parse as parseYaml } from "yaml";

import { hermesUserHome, resolveHermesHome } from "./hermesCronState.ts";
import { readHermesConfigSync } from "./hermesReasoningConfig.ts";
import { readHermesSkillHeaders } from "./hermesSkillsState.ts";

export interface HermesComposerSkill {
  readonly skill: ServerProviderSkill;
  /** What Hermes's `skill_view` takes to load this skill: its declared name or its `./path`. */
  readonly loadName: string;
}

type FoundSkill = Awaited<ReturnType<typeof readHermesSkillHeaders>>["headers"][number] & {
  readonly scope: string;
  readonly tier: number;
};

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/** `hermes config set` stores a list as a quoted `["a", "b"]` string; a plain string is one entry. */
function stringList(value: unknown): ReadonlyArray<string> {
  let entries = value;
  if (typeof value === "string" && value.trim().startsWith("[")) {
    try {
      entries = parseYaml(value);
    } catch {
      entries = value;
    }
  }
  return (Array.isArray(entries) ? entries : typeof entries === "string" ? [entries] : [])
    .map((entry) => String(entry).trim())
    .filter(Boolean);
}

const realDirectory = (directory: string) =>
  NodeFSP.realpath(directory).then(
    async (real) => ((await NodeFSP.stat(real)).isDirectory() ? real : null),
    () => null,
  );

/** Nearest ancestor with `.git`. Hermes does not treat a repository at the home directory as one. */
async function findProjectRoot(cwd: string, userHome: string): Promise<string | null> {
  let current = await realDirectory(cwd);
  while (current !== null) {
    const isRoot = await NodeFSP.stat(NodePath.join(current, ".git")).then(
      () => true,
      () => false,
    );
    if (isRoot) return current === (await realDirectory(userHome)) ? null : current;
    const parent = NodePath.dirname(current);
    current = parent === current ? null : parent;
  }
  return null;
}

const HERMES_PLATFORMS: Readonly<Record<string, string>> = { macos: "darwin", windows: "win32" };

function runsOnPlatform(platforms: ReadonlyArray<string>, platform: NodeJS.Platform): boolean {
  return (
    platforms.length === 0 ||
    platforms.some((entry) => {
      const name = entry.trim().toLowerCase();
      return platform.startsWith(HERMES_PLATFORMS[name] ?? name);
    })
  );
}

/** Hermes names can hold spaces and dots, which end a `$name` mention. */
function mentionName(name: string): string | null {
  if (/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(name) && /[a-zA-Z]/.test(name)) return name;
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|-+$/g, "");
  return /[a-z]/.test(slug) ? slug : null;
}

async function readSkills(
  environment: NodeJS.ProcessEnv,
  cwd: string | null,
  platform: NodeJS.Platform,
): Promise<ReadonlyArray<HermesComposerSkill>> {
  const userHome = hermesUserHome(environment);
  const home = resolveHermesHome(environment, userHome);
  const config = record(record(readHermesConfigSync(NodePath.join(home, "config.yaml")))["skills"]);
  const configuredDirectory = (entry: string) =>
    NodePath.resolve(
      home,
      entry
        .replace(/\$(?:\{(\w+)\}|(\w+))/g, (match, braced?: string, bare?: string) => {
          return environment[braced ?? bare ?? ""] ?? match;
        })
        .replace(/^~(?=\/|$)/, userHome),
    );
  const realDirectories = async (directories: ReadonlyArray<string>) =>
    (await Promise.all(directories.map(realDirectory))).filter((entry) => entry !== null);

  const projectRoot =
    cwd === null || config["project_discovery"] === false
      ? null
      : await findProjectRoot(cwd, userHome);
  const trusted =
    projectRoot !== null &&
    (
      await realDirectories(stringList(config["trusted_project_dirs"]).map(configuredDirectory))
    ).includes(projectRoot);
  // A message to `hermes acp` runs under Hermes's `local` platform, or `acp` before its gateway.
  const platformDisabled = record(config["platform_disabled"]);
  const disabled = new Set(
    [config["disabled"], platformDisabled["local"], platformDisabled["acp"]].flatMap(stringList),
  );

  // Hermes's precedence: a name in an earlier tier hides it in later ones.
  const tiers = [
    {
      scope: "project",
      directories:
        trusted && projectRoot !== null
          ? [".hermes", ".agents"].map((folder) => NodePath.join(projectRoot, folder, "skills"))
          : [],
    },
    { scope: "user", directories: [NodePath.join(home, "skills")] },
    { scope: "user", directories: stringList(config["create_dir"]).map(configuredDirectory) },
    { scope: "user", directories: stringList(config["external_dirs"]).map(configuredDirectory) },
  ];
  const scanned = new Set<string>();
  const found: Array<FoundSkill> = [];
  for (const [tier, { scope, directories }] of tiers.entries()) {
    for (const root of await realDirectories(directories)) {
      if (scanned.has(root)) continue;
      scanned.add(root);
      const { headers } = await readHermesSkillHeaders(root).catch(() => ({ headers: [] }));
      for (const header of headers) found.push({ ...header, scope, tier });
    }
  }
  // `skill_view` matches a declared name, a folder name, or a path; `./path` matches only the path.
  const answering = new Map<string, Array<FoundSkill>>();
  for (const entry of found) {
    const { name, path } = entry.skill;
    for (const key of new Set([name, NodePath.posix.basename(path), path, `./${path}`])) {
      const entries = answering.get(key);
      if (entries) entries.push(entry);
      else answering.set(key, [entry]);
    }
  }

  const skills = new Map<string, HermesComposerSkill>();
  for (const entry of found) {
    const { skill, platforms, scope, tier } = entry;
    const rivals = (key: string) => (answering.get(key) ?? []).filter((other) => other !== entry);
    const namesakes = rivals(skill.name).filter((other) => other.skill.name === skill.name);
    if (namesakes.some((other) => other.tier < tier)) continue;
    // Never a key that loads another skill. One without rivals also suits Hermes 0.21, which
    // refuses a key that several library folders answer.
    const keys = [skill.name, `./${skill.path}`].filter((key) =>
      rivals(key).every((other) => other.tier > tier),
    );
    const loadName = keys.find((key) => rivals(key).length === 0) ?? keys[0];
    const label = namesakes.some((other) => other.tier === tier) ? skill.path : skill.name;
    const name = mentionName(label) ?? mentionName(NodePath.posix.basename(skill.path));
    if (
      loadName === undefined ||
      name === null ||
      skills.has(name) ||
      disabled.has(skill.name) ||
      disabled.has(label) ||
      !runsOnPlatform(platforms, platform)
    ) {
      continue;
    }
    const description = skill.description.trim();
    skills.set(name, {
      loadName,
      skill: {
        name,
        // Not a file path, which would let clients fetch the skill's contents.
        path: `hermes://skill/${encodeURIComponent(label)}`,
        scope,
        enabled: true,
        ...(name === label ? {} : { displayName: label }),
        ...(description ? { description } : {}),
      },
    });
  }
  return [...skills.values()].sort((a, b) => a.skill.name.localeCompare(b.skill.name));
}

/** Reads files only; an unreadable library lists nothing. */
export const readHermesComposerSkills = Effect.fn("hermesComposerSkills.readHermesComposerSkills")(
  function* (input: { readonly environment: NodeJS.ProcessEnv; readonly cwd: string | null }) {
    const platform = yield* HostProcess.Platform;
    return yield* Effect.promise(() => readSkills(input.environment, input.cwd, platform)).pipe(
      Effect.catchDefect((cause) =>
        Effect.logWarning("Hermes skills could not be listed", { cause }).pipe(Effect.as([])),
      ),
    );
  },
);

/** A cheap check before the skills are read: it also matches a variable in code. */
export function hasHermesSkillMention(text: string): boolean {
  return !text.matchAll(SKILL_MENTION_PATTERN).next().done;
}

/**
 * Asks for `skill_view` instead of sending `/name`: Hermes expands `/name` only as the first text of
 * a prompt, never in a steer, refuses a project skill's as an unknown command, and before its
 * gateway did not expand it at all. T3's own instructions would also be held back from that prompt.
 */
export function invokeHermesSkills(
  text: string,
  skills: ReadonlyArray<HermesComposerSkill>,
  /** Mentions before this offset are inline handoff history. */
  mentionsFrom = 0,
): string {
  const loadNames = new Map(skills.map(({ skill, loadName }) => [skill.name, loadName]));
  const invoked = new Set(
    matchSkillMentions(userTextOfExpandedCitations(text.slice(mentionsFrom)))
      .map(({ name }) => loadNames.get(name))
      .filter((loadName) => loadName !== undefined),
  );
  if (invoked.size === 0) return text;
  const calls = Array.from(invoked, (name) => `skill_view(name=${JSON.stringify(name)})`);
  return `${text}\n\n[The user invoked ${calls.length === 1 ? "a skill" : "skills"} in this message. Before doing anything else, call ${calls.join(" and ")}, then follow the loaded instructions.]`;
}
