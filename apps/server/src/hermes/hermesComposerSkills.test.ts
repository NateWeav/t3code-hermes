import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { invokeHermesSkills, readHermesComposerSkills } from "./hermesComposerSkills.ts";

const makeFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-hermes-pick-" }));
  const write = (file: string, content: string) => {
    const target = path.join(root, file);
    return fs
      .makeDirectory(path.dirname(target), { recursive: true })
      .pipe(Effect.andThen(fs.writeFileString(target, content)));
  };
  const skill = (directory: string, name: string, extra = "") =>
    write(
      `${directory}/SKILL.md`,
      `---\nname: ${name}\ndescription: From ${directory}\n${extra}---\nBODY of ${name}\n`,
    );
  const list = (home: string | null, cwd: string | null = null) =>
    readHermesComposerSkills({
      environment: { HOME: root, ...(home === null ? {} : { HERMES_HOME: path.join(root, home) }) },
      cwd: cwd === null ? null : path.join(root, cwd),
    }).pipe(Effect.provideService(HostProcess.Platform, "linux"));
  return { write, skill, list };
});

it.layer(NodeServices.layer)("Hermes composer skills", (it) => {
  it.effect("lists what a session in this home and folder can load", () =>
    Effect.gen(function* () {
      const { write, skill, list } = yield* makeFixture;
      yield* skill("a/skills/ops/deploy", "deploy");
      yield* skill("a/skills/ops/notes", "Release Notes v1.2");
      yield* skill("a/skills/ops/off", "off");
      yield* skill("a/skills/ops/local-off", "local-off");
      yield* skill("a/skills/ops/mac", "mac", "platforms: [macos]\n");
      yield* skill("a/skills/one/twin", "twin");
      yield* skill("a/skills/two/twin", "twin", "version: 2\n");
      yield* skill("a/skills/top", "top");
      yield* skill("a/skills/ops/release", "ship");
      yield* skill("shared/extra", "extra");
      yield* skill("shared/nested/top", "top");
      yield* skill("shared/nested/ship", "ship");
      yield* skill("repo/.hermes/skills/ops/release", "publish");
      yield* skill("shared/deploy", "deploy");
      yield* skill("repo/.hermes/skills/deploy", "deploy");
      yield* write("repo/.git", "gitdir: elsewhere");
      yield* write("repo/src/index.ts", "");
      yield* skill("b/skills/only-b", "only-b");
      const config = (trusted: string) =>
        write(
          "a/config.yaml",
          `skills:\n  disabled: '["off"]'\n  platform_disabled: {local: [local-off], telegram: [deploy]}\n  external_dirs: ["~/shared"]\n  trusted_project_dirs: [${trusted}]\n`,
        );
      yield* config("");

      const picks = (skills: Effect.Success<ReturnType<typeof list>>) =>
        skills.map(({ skill, loadName }) => [skill.name, loadName, skill.description]).toSorted();
      const inherited = [
        ["extra", "extra", "From shared/extra"],
        ["one-twin", "./one/twin", "From a/skills/one/twin"],
        ["release-notes-v1-2", "Release Notes v1.2", "From a/skills/ops/notes"],
        ["top", "./top", "From a/skills/top"],
        ["two-twin", "./two/twin", "From a/skills/two/twin"],
      ];
      expect(picks(yield* list("a", "repo/src"))).toEqual(
        [
          ["deploy", "./ops/deploy", "From a/skills/ops/deploy"],
          ["ship", "./ops/release", "From a/skills/ops/release"],
          ...inherited,
        ].toSorted(),
      );
      yield* config("~/repo");
      const trusted = yield* list("a", "repo/src");
      expect(picks(trusted)).toEqual(
        [
          ["deploy", "deploy", "From repo/.hermes/skills/deploy"],
          ["publish", "publish", "From repo/.hermes/skills/ops/release"],
          // The project skill at `ops/release` would answer that path.
          ["ship", "ship", "From a/skills/ops/release"],
          ...inherited,
        ].toSorted(),
      );
      expect(trusted[0]?.skill).toEqual({
        name: "deploy",
        path: "hermes://skill/deploy",
        scope: "project",
        enabled: true,
        description: "From repo/.hermes/skills/deploy",
      });
      expect(picks(yield* list("b", "repo/src"))).toEqual([
        ["only-b", "only-b", "From b/skills/only-b"],
      ]);
      expect(yield* list("missing")).toEqual([]);
      // An account separated by HOME alone.
      yield* skill(".hermes/skills/home-only", "home-only");
      expect(picks(yield* list(null))).toEqual([
        ["home-only", "home-only", "From .hermes/skills/home-only"],
      ]);
    }).pipe(Effect.scoped),
  );
});

it("asks Hermes to load the skills the user's own words name", () => {
  const skills = [
    { loadName: "deploy", skill: { name: "deploy", path: "/s/deploy/SKILL.md", enabled: true } },
    {
      loadName: "Release Notes v1.2",
      skill: { name: "release-notes-v1-2", path: "/s/notes/SKILL.md", enabled: true },
    },
  ];
  const invoke = (text: string, from?: number) => invokeHermesSkills(text, skills, from);

  expect(invoke("then $deploy it, $deploy now, and $release-notes-v1-2.")).toBe(
    'then $deploy it, $deploy now, and $release-notes-v1-2.\n\n[The user invoked skills in this message. Before doing anything else, call skill_view(name="deploy") and skill_view(name="Release Notes v1.2"), then follow the loaded instructions.]',
  );
  const handoff = "Earlier: $deploy\n";
  for (const [text, from] of [
    ["$unknown costs $20", undefined],
    ["`echo $deploy` prints it", undefined],
    ["```sh\necho $deploy\n```", undefined],
    [`${handoff}carry on`, handoff.length],
  ] as const) {
    expect(invoke(text, from)).toBe(text);
  }
});
