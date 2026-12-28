// oxlint-disable effecttsgo/node-builtin-import -- Resolves skill roots with the Node APIs the skill reader uses.
/** The skills one Hermes session can load, and how a message asks Hermes to load them. */
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { ServerProviderSkill } from "@t3tools/contracts/server";
import { userTextOfExpandedCitations } from "@t3tools/shared/assistantCitations";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { parse as parseYaml } from "yaml";

import { resolveHermesHome } from "./hermesCronState.ts";
import { readHermesConfigSync } from "./hermesReasoningConfig.ts";
import { readHermesSkillHeaders } from "./hermesSkillsState.ts";

export interface HermesComposerSkill {
  readonly skill: ServerProviderSkill;
  /** What Hermes's `skill_view` takes: the declared name, or the path when two skills share it. */
  readonly loadName: string;
}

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
  const home = resolveHermesHome(environment);
  const userHome = environment.HOME?.trim() || NodeOS.homedir();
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

  // Hermes's precedence: a name in an earlier tier hides it in later ones, and two skills sharing a
  // name inside one tier load only by path.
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
  const claimed = new Set<string>();
  const offeredFromLibrary = new Map<string, { entry: HermesComposerSkill; path: string }>();
  const skills = new Map<string, HermesComposerSkill>();
  for (const { scope, directories } of tiers) {
    const roots = new Set(await realDirectories(directories)).difference(scanned);
    const headers = (
      await Promise.all(
        Array.from(roots, async (root) => {
          scanned.add(root);
          const { headers } = await readHermesSkillHeaders(root).catch(() => ({ headers: [] }));
          return headers;
        }),
      )
    ).flat();
    // Hermes 0.21 refuses a name that library folders share instead of applying the precedence.
    for (const { skill } of headers) {
      const winner = offeredFromLibrary.get(skill.name);
      if (winner) skills.set(winner.entry.skill.name, { ...winner.entry, loadName: winner.path });
    }
    const found = headers.filter(({ skill }) => !claimed.has(skill.name));
    const copies = Map.groupBy(found, ({ skill }) => skill.name);
    for (const { skill, platforms } of found) {
      claimed.add(skill.name);
      const loadName = copies.get(skill.name)?.length === 1 ? skill.name : skill.path;
      const name = mentionName(loadName) ?? mentionName(NodePath.posix.basename(skill.path));
      if (
        name === null ||
        skills.has(name) ||
        disabled.has(skill.name) ||
        disabled.has(loadName) ||
        !runsOnPlatform(platforms, platform)
      ) {
        continue;
      }
      const description = skill.description.trim();
      const entry: HermesComposerSkill = {
        loadName,
        skill: {
          name,
          // Not a file path, which would let clients fetch the skill's contents.
          path: `hermes://skill/${encodeURIComponent(loadName)}`,
          scope,
          enabled: true,
          ...(name === loadName ? {} : { displayName: loadName }),
          ...(description ? { description } : {}),
        },
      };
      skills.set(name, entry);
      if (scope === "user") offeredFromLibrary.set(skill.name, { entry, path: skill.path });
    }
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
    Array.from(
      userTextOfExpandedCitations(text.slice(mentionsFrom)).matchAll(SKILL_MENTION_PATTERN),
      (match) => loadNames.get(match[2] ?? ""),
    ).filter((loadName) => loadName !== undefined),
  );
  if (invoked.size === 0) return text;
  const calls = Array.from(invoked, (name) => `skill_view(name=${JSON.stringify(name)})`);
  return `${text}\n\n[The user invoked ${calls.length === 1 ? "a skill" : "skills"} in this message. Before doing anything else, call ${calls.join(" and ")}, then follow the loaded instructions.]`;
}
