import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as ProcessRunner from "../processRunner.ts";
import * as CheckoutReader from "./CheckoutReader.ts";

const layer = ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer));

/** A checkout whose files and git config try to reach outside it, and to run `trap`. */
const hostileCheckout = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const processes = yield* ProcessRunner.ProcessRunner;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-checkout-reader-" });
  const cwd = path.join(root, "checkout");
  const ran = path.join(root, "ran");
  const git = (...args: ReadonlyArray<string>) =>
    processes
      .run({
        command: "git",
        args: ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
        cwd,
        env: { HOME: root },
      })
      .pipe(Effect.map((result) => result.stdout.trim()));
  const write = (name: string, text: string) =>
    fileSystem.writeFileString(path.join(cwd, name), text);

  yield* fileSystem.makeDirectory(cwd);
  yield* fileSystem.writeFileString(path.join(root, "secret.txt"), "TOP_SECRET\n");
  yield* git("init", "-q");
  yield* write("a.ts", "one\ntwo\n");
  yield* git("add", ".");
  yield* git("commit", "-qm", "base");
  const base = yield* git("rev-parse", "HEAD");
  yield* write("a.ts", "one\nTWO\n");
  yield* write("--output=pwned", "dash\n");
  yield* write(".gitattributes", "*.ts diff=evil filter=evil\n");
  yield* fileSystem.symlink(path.join(root, "secret.txt"), path.join(cwd, "link"));
  yield* fileSystem.symlink(root, path.join(cwd, "linkdir"));
  yield* fileSystem.symlink(".git", path.join(cwd, "gitlink"));
  yield* git("add", ".");
  yield* git("commit", "-qm", "head");

  const trap = path.join(root, "trap.sh");
  yield* fileSystem.writeFileString(trap, `#!/bin/sh\necho ran >> '${ran}'\n`);
  yield* fileSystem.chmod(trap, 0o755);
  for (const key of [
    "diff.external",
    "diff.evil.command",
    "diff.evil.textconv",
    "filter.evil.smudge",
    "filter.evil.clean",
    "core.fsmonitor",
    "core.pager",
  ]) {
    yield* git("config", key, trap);
  }
  return { cwd, ran, base };
});

const reader = (cwd: string) =>
  CheckoutReader.CheckoutToolkit.pipe(
    Effect.map((toolkit) => {
      type Tools = typeof toolkit;
      return (...args: Parameters<Tools["handle"]>) =>
        toolkit.handle(...args).pipe(
          Effect.flatMap(Stream.runCollect),
          Effect.map((results) => String(results.at(-1)?.result)),
        );
    }),
    Effect.provide(CheckoutReader.layerHandlers(cwd)),
  );

// Symlinks and shell traps need POSIX.
it.layer(layer)((it) => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "reads a hostile checkout without leaving it or running what it names",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const { cwd, ran, base } = yield* hostileCheckout;
        const call = yield* reader(cwd);

        assert.strictEqual(yield* call("read_file", { path: "a.ts" }), "1\tone\n2\tTWO");
        assert.strictEqual(yield* call("read_file", { path: "--output=pwned" }), "1\tdash");
        assert.include(yield* call("read_file", { path: "a.ts", commit: base }), "two");
        assert.include(yield* call("git_diff", { from: base, path: "a.ts" }), "+TWO");
        assert.include(yield* call("git_diff", { from: base, summary: true }), "a.ts");
        assert.include(yield* call("git_log", { from: base }), "head");
        assert.include(yield* call("search", { text: "TWO" }), "a.ts:2:TWO");
        assert.strictEqual(yield* call("search", { text: "TOP_SECRET" }), "No matches.");

        for (const path of [
          "link",
          "linkdir/secret.txt",
          "gitlink/config",
          "../secret.txt",
          "linkdir/../../secret.txt",
          `${cwd}/a.ts`,
          "~/secret.txt",
          "C:\\secret.txt",
          ".git/config",
          ".GIT/config",
        ]) {
          const refused = yield* Effect.flip(call("read_file", { path }));
          assert.notInclude(String(refused), "TOP_SECRET", path);
        }
        assert.isFalse(yield* fileSystem.exists(ran));
      }),
  );
});
