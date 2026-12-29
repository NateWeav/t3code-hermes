// oxlint-disable effecttsgo/node-builtin-import -- builds fixture git repos synchronously.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { type HermesPatchError, HermesPatchId } from "@t3tools/contracts/hermesPatches";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { providerUpdateLock } from "../provider/providerMaintenanceCommandCoordinator.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeHermesPatchAdvisoryReader } from "./hermesPatchAdvisory.ts";
import {
  HERMES_UPDATE_LOCK_KEY,
  type HermesPatchDefinition,
  type HermesPatchVersion,
} from "./hermesPatches.ts";
import { HermesPatchService, makeWith } from "./HermesPatchService.ts";

const IDENTITY = ["-c", "user.name=t", "-c", "user.email=t@t"];

const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" });

const commit = (root: string, message: string, date: string) => {
  git(root, "add", ".");
  NodeChildProcess.execFileSync("git", [...IDENTITY, "commit", "--quiet", "-m", message], {
    cwd: root,
    env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
  return git(root, "rev-parse", "HEAD").trim();
};

/** The diff that rewrites `file` to `content` at the current HEAD, leaving the tree clean. */
const versionAt = (
  root: string,
  file: string,
  content: string,
  hermesCommit: string,
  date: string,
) => {
  const path = NodePath.join(root, file);
  const original = NodeFS.readFileSync(path, "utf8");
  NodeFS.writeFileSync(path, content);
  const version: HermesPatchVersion = {
    hermesCommit,
    hermesCommitDate: date,
    content: git(root, "diff"),
  };
  NodeFS.writeFileSync(path, original);
  return version;
};

const OLDER_DATE = "2026-09-01T00:00:00Z";
const NEWER_DATE = "2026-09-15T00:00:00Z";
const NEWEST_DATE = "2026-09-30T00:00:00Z";

/**
 * A Hermes stand-in: a bare upstream repo with two commits and a checkout at the older one. Its
 * `venv/bin/hermes update` runs `git pull --rebase` like `hermes update`, autostashing local edits
 * and parking them in the stash when they no longer apply.
 * `newerVersion`/`olderVersion` are the patch versions made for each commit.
 */
const CURRENT_UPDATE_HELP =
  "usage: hermes update [-h] [--yes] [--keep-stash] [--no-gateway-restart]";

const makeHermesWith = (options: { readonly updateHelp: string }) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const base = yield* fileSystem.makeTempDirectoryScoped({ prefix: "hermes-update-" });
    const seed = NodePath.join(base, "seed");
    const upstream = NodePath.join(base, "upstream.git");
    const root = NodePath.join(base, "hermes-agent");
    NodeFS.mkdirSync(seed);
    git(seed, "init", "--quiet", "--initial-branch=main");
    NodeFS.writeFileSync(NodePath.join(seed, ".gitignore"), "venv/\n");
    NodeFS.writeFileSync(NodePath.join(seed, "session.py"), "backend = local\nremote_cwd = None\n");
    NodeFS.writeFileSync(NodePath.join(seed, "notes.txt"), "notes\n");
    const older = commit(seed, "older", OLDER_DATE);
    const olderVersion = versionAt(
      seed,
      "session.py",
      "backend = local\nremote_cwd = configured()\n",
      older,
      OLDER_DATE,
    );
    NodeFS.writeFileSync(
      NodePath.join(seed, "session.py"),
      "backend = resolve()\nremote_cwd = None\n",
    );
    const newer = commit(seed, "newer", NEWER_DATE);
    const newerVersion = versionAt(
      seed,
      "session.py",
      "backend = resolve()\nremote_cwd = configured()\n",
      newer,
      NEWER_DATE,
    );
    git(base, "clone", "--quiet", "--bare", seed, upstream);
    git(base, "clone", "--quiet", upstream, root);
    git(root, "reset", "--quiet", "--hard", older);

    const binaryPath = NodePath.join(root, "venv", "bin", "hermes");
    NodeFS.mkdirSync(NodePath.dirname(binaryPath), { recursive: true });
    const log = NodePath.join(base, "hermes.log");
    NodeFS.writeFileSync(
      binaryPath,
      [
        "#!/bin/sh",
        `if [ "$2" = "--help" ] && [ -f "${NodePath.join(base, "help-hangs")}" ]; then exec sleep 60; fi`,
        `if [ "$2" = "--help" ]; then echo "${options.updateHelp}"; exit 0; fi`,
        `echo "$@" >> "${log}"`,
        // Signals through a FIFO that the update is underway, then hangs.
        `if [ -p "${NodePath.join(base, "started")}" ]; then echo started > "${NodePath.join(base, "started")}"; if [ -p "${NodePath.join(base, "resume")}" ]; then cat "${NodePath.join(base, "resume")}" > /dev/null; else exec sleep 60; fi; fi`,
        `if [ -f "${NodePath.join(base, "noisy")}" ]; then yes "resolving dependency" | head -c 2000000 >&2; fi`,
        `if [ -f "${NodePath.join(base, "fail")}" ]; then echo "network unreachable" >&2; exit 1; fi`,
        // A release channel lands detached at the release commit.
        `if [ -f "${NodePath.join(base, "release")}" ]; then cd "${root}" && git fetch --quiet && exec git checkout --quiet --detach origin/main; fi`,
        `cd "${root}" || exit 1`,
        `if [ -n "$(git status --porcelain)" ]; then git -c user.name=t -c user.email=t@t stash push --quiet --include-untracked -m hermes-update-autostash || exit 1; stashed=1; fi`,
        // Rebases, as a local commit on top of Hermes would be carried along.
        "git -c user.name=t -c user.email=t@t pull --quiet --rebase || exit 1",
        `if [ -n "$stashed" ]; then if git stash apply --quiet >/dev/null 2>&1; then git stash drop --quiet; else git reset --quiet --hard; fi; fi`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const patch = (versions: ReadonlyArray<HermesPatchVersion>): HermesPatchDefinition => ({
      id: HermesPatchId.make("remote-cwd"),
      title: "Remote cwd",
      neededFor: "Tests.",
      versions,
    });
    return {
      base,
      seed,
      upstream,
      root,
      binaryPath,
      log,
      older,
      newer,
      olderVersion,
      newerVersion,
      patch,
      read: () => NodeFS.readFileSync(NodePath.join(root, "session.py"), "utf8"),
      head: () => git(root, "rev-parse", "HEAD").trim(),
      /** Pushes a third upstream commit that rewrites the patched line itself. */
      pushNewest: () => {
        git(seed, "reset", "--quiet", "--hard", newer);
        NodeFS.writeFileSync(
          NodePath.join(seed, "session.py"),
          "backend = resolve()\nremote_cwd = from_profile()\n",
        );
        commit(seed, "newest", NEWEST_DATE);
        git(seed, "push", "--quiet", upstream, "main");
      },
    };
  });

const makeHermes = makeHermesWith({ updateHelp: CURRENT_UPDATE_HELP });

const withService = (
  binaryPath: string,
  patches: ReadonlyArray<HermesPatchDefinition>,
  options: { readonly updateTimeout?: Duration.Input } = {},
) =>
  Effect.provide(
    Layer.effect(HermesPatchService, makeWith({ patches, ...options })).pipe(
      Layer.provide(
        ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("hermes")]: {
              driver: ProviderDriverKind.make("hermes"),
              enabled: true,
              config: { binaryPath },
              // Beside the checkout, so a Hermes gateway running on this machine is never read.
              environment: [
                {
                  name: "HERMES_HOME",
                  value: NodePath.resolve(binaryPath, "../../../.."),
                  sensitive: false,
                },
              ],
            },
          },
        }),
      ),
      Layer.provideMerge(Layer.merge(NodeServices.layer, FetchHttpClient.layer)),
    ),
  );

const stateOf = (service: HermesPatchService["Service"]) =>
  service.list.pipe(Effect.map((snapshot) => snapshot.patches[0]));

/** As ProviderMaintenanceRunner calls it: inside the Hermes update lock. */
const updateHermes = (
  hermes: { readonly binaryPath: string },
  restoreMissing?: (ids: ReadonlyArray<HermesPatchId>) => void,
) =>
  Effect.gen(function* () {
    const service = yield* HermesPatchService;
    return yield* service
      .updateInstallHoldingLock({
        executable: hermes.binaryPath,
        env: { ...process.env, HERMES_HOME: NodePath.resolve(hermes.binaryPath, "../../../..") },
        ...(restoreMissing ? { restoreMissing } : {}),
      })
      .pipe(providerUpdateLock(HERMES_UPDATE_LOCK_KEY).withPermits(1));
  });

const restore = (hermes: { readonly binaryPath: string }) =>
  Effect.gen(function* () {
    const service = yield* HermesPatchService;
    return yield* service.restore({ instanceId: ProviderInstanceId.make("hermes") }, (onResolved) =>
      updateHermes(hermes, onResolved).pipe(Effect.provideService(HermesPatchService, service)),
    );
  });

describe("HermesPatchService.updateInstallHoldingLock", () => {
  it.effect("removes the patch, updates Hermes, and reapplies the version for the new HEAD", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      const patch = hermes.patch([hermes.newerVersion, hermes.olderVersion]);
      yield* Effect.gen(function* () {
        const service = yield* HermesPatchService;
        yield* service.apply({ patchId: patch.id });
        assert.strictEqual(hermes.read(), "backend = local\nremote_cwd = configured()\n");

        const before = yield* service.list;
        assert.isTrue(before.canUpdateHermes);
        assert.strictEqual(
          before.headCommit,
          git(hermes.root, "rev-parse", "--short", "HEAD").trim(),
        );

        const result = yield* updateHermes(hermes);
        assert.isFalse(result.updateFailed);
        assert.deepStrictEqual(result.reapplied, [patch.id]);
        assert.deepStrictEqual(result.awaitingPatchUpdate, []);
        assert.strictEqual(hermes.head(), hermes.newer);
        assert.strictEqual(hermes.read(), "backend = resolve()\nremote_cwd = configured()\n");
        assert.strictEqual(result.snapshot.patches[0]?.state, "applied");
        assert.notStrictEqual(result.previousHeadCommit, result.snapshot.headCommit);
        assert.strictEqual(
          NodeFS.readFileSync(hermes.log, "utf8").trim(),
          "update --yes --no-gateway-restart",
        );
        // Nothing parked: the patch was off the tree while Hermes updated.
        assert.strictEqual(git(hermes.root, "stash", "list"), "");
      }).pipe(withService(hermes.binaryPath, [patch]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("updates for a provider update holding the lock, and puts the patches back", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      const patch = hermes.patch([hermes.newerVersion, hermes.olderVersion]);
      yield* Effect.gen(function* () {
        const service = yield* HermesPatchService;
        yield* service.apply({ patchId: patch.id });

        // As ProviderMaintenanceRunner calls it: inside the Hermes update lock.
        const result = yield* providerUpdateLock(HERMES_UPDATE_LOCK_KEY).withPermits(1)(
          service.updateInstallHoldingLock({ executable: hermes.binaryPath, env: process.env }),
        );
        assert.isFalse(result.updateFailed);
        assert.deepStrictEqual(result.reapplied, [patch.id]);
        assert.strictEqual(hermes.head(), hermes.newer);
        assert.strictEqual(hermes.read(), "backend = resolve()\nremote_cwd = configured()\n");
        assert.strictEqual(
          NodeFS.readFileSync(hermes.log, "utf8").trim(),
          "update --yes --no-gateway-restart",
        );
        assert.strictEqual(git(hermes.root, "stash", "list"), "");
      }).pipe(withService(hermes.binaryPath, [patch]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("notices patches an update outside T3 Code dropped, and puts them back", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      const patch = hermes.patch([hermes.newerVersion, hermes.olderVersion]);
      const instanceId = ProviderInstanceId.make("hermes");
      yield* Effect.gen(function* () {
        const service = yield* HermesPatchService;
        const advisory = yield* makeHermesPatchAdvisoryReader({
          binaryPath: hermes.binaryPath,
          env: process.env,
          patches: [patch],
        });
        yield* service.apply({ patchId: patch.id });
        assert.isNull(yield* advisory);

        // The autostash clashes with the new Hermes and stays parked, so the patch is gone.
        NodeChildProcess.execFileSync(hermes.binaryPath, ["update", "--yes"]);
        assert.strictEqual(hermes.read(), "backend = resolve()\nremote_cwd = None\n");
        assert.deepStrictEqual(yield* advisory, { remedy: "apply", missing: ["Remote cwd"] });
        yield* restore(hermes);
        assert.strictEqual(hermes.read(), "backend = resolve()\nremote_cwd = configured()\n");
        assert.isNull(yield* advisory);

        // The user's own edits where the patch goes are reported, never touched.
        const mine = "backend = resolve()\nremote_cwd = mine()\n";
        NodeFS.writeFileSync(NodePath.join(hermes.root, "session.py"), mine);
        assert.strictEqual((yield* advisory)?.remedy, "localChanges");
        assert.strictEqual((yield* Effect.flip(restore(hermes))).reason, "wrongState");
        assert.strictEqual(hermes.read(), mine);
        git(hermes.root, "checkout", "--quiet", ".");

        // Removed on purpose, by Remove or by dismissing the notice: no notice, and it stays off.
        assert.strictEqual((yield* advisory)?.remedy, "apply");
        yield* service.dismiss({ instanceId });
        assert.isNull(yield* advisory);
        yield* service.apply({ patchId: patch.id });
        yield* service.revert({ patchId: patch.id });
        assert.isNull(yield* advisory);
      }).pipe(withService(hermes.binaryPath, [patch]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("updates past a patch whose change is already committed", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      const patch = hermes.patch([hermes.newerVersion, hermes.olderVersion]);
      // Another patch, committed to the checkout by hand; nothing removes it.
      const committed: HermesPatchDefinition = {
        id: HermesPatchId.make("committed"),
        title: "Committed",
        neededFor: "Tests.",
        versions: [
          versionAt(hermes.root, "notes.txt", "notes, patched\n", hermes.older, OLDER_DATE),
        ],
      };
      NodeFS.writeFileSync(NodePath.join(hermes.root, "notes.txt"), "notes, patched\n");
      commit(hermes.root, "carry the patch", OLDER_DATE);
      yield* Effect.gen(function* () {
        const service = yield* HermesPatchService;
        yield* service.apply({ patchId: patch.id });
        const result = yield* updateHermes(hermes);
        assert.isFalse(result.updateFailed);
        assert.deepStrictEqual(result.reapplied, [patch.id]);
        assert.strictEqual(hermes.read(), "backend = resolve()\nremote_cwd = configured()\n");
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(hermes.root, "notes.txt"), "utf8"),
          "notes, patched\n",
        );
      }).pipe(withService(hermes.binaryPath, [committed, patch]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves out update flags an older Hermes does not know", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermesWith({ updateHelp: "usage: hermes update [-h] [--yes]" });
      const patch = hermes.patch([hermes.newerVersion, hermes.olderVersion]);
      yield* Effect.gen(function* () {
        const service = yield* HermesPatchService;
        yield* service.apply({ patchId: patch.id });
        const result = yield* updateHermes(hermes);
        assert.isFalse(result.updateFailed);
        assert.deepStrictEqual(result.reapplied, [patch.id]);
        assert.strictEqual(NodeFS.readFileSync(hermes.log, "utf8").trim(), "update --yes");
      }).pipe(withService(hermes.binaryPath, [patch]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports a patch no version fits after the update as awaiting a T3 Code update", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      const patch = hermes.patch([hermes.newerVersion, hermes.olderVersion]);
      hermes.pushNewest();
      yield* Effect.gen(function* () {
        const service = yield* HermesPatchService;
        yield* service.apply({ patchId: patch.id });

        const result = yield* updateHermes(hermes);
        assert.isFalse(result.updateFailed);
        assert.deepStrictEqual(result.reapplied, []);
        assert.deepStrictEqual(result.awaitingPatchUpdate, [patch.id]);
        assert.strictEqual(hermes.read(), "backend = resolve()\nremote_cwd = from_profile()\n");
        assert.strictEqual(result.snapshot.patches[0]?.state, "doesNotApply");
        assert.strictEqual(result.snapshot.patches[0]?.reason, "awaitingPatchUpdate");
        assert.strictEqual(git(hermes.root, "status", "--porcelain"), "");
      }).pipe(withService(hermes.binaryPath, [patch]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("carries the user's own edits across the update", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      const patch = hermes.patch([hermes.newerVersion, hermes.olderVersion]);
      yield* Effect.gen(function* () {
        const service = yield* HermesPatchService;
        yield* service.apply({ patchId: patch.id });
        NodeFS.writeFileSync(NodePath.join(hermes.root, "notes.txt"), "my notes\n");
        NodeFS.writeFileSync(NodePath.join(hermes.root, "mine.py"), "mine\n");

        const result = yield* updateHermes(hermes);
        assert.isFalse(result.updateFailed);
        assert.deepStrictEqual(result.reapplied, [patch.id]);
        assert.isUndefined(result.parkedLocalChanges);
        assert.strictEqual(hermes.head(), hermes.newer);
        assert.strictEqual(hermes.read(), "backend = resolve()\nremote_cwd = configured()\n");
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(hermes.root, "notes.txt"), "utf8"),
          "my notes\n",
        );
        assert.strictEqual(
          NodeFS.readFileSync(NodePath.join(hermes.root, "mine.py"), "utf8"),
          "mine\n",
        );
        assert.strictEqual(git(hermes.root, "stash", "list"), "");
      }).pipe(withService(hermes.binaryPath, [patch]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reports where Hermes parked edits that clash with the update", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      const patch = hermes.patch([hermes.newerVersion, hermes.olderVersion]);
      yield* Effect.gen(function* () {
        const service = yield* HermesPatchService;
        yield* service.apply({ patchId: patch.id });
        // An edit inside the patch, on the line the update rewrites.
        NodeFS.writeFileSync(
          NodePath.join(hermes.root, "session.py"),
          "backend = mine\nremote_cwd = configured()\n",
        );

        const result = yield* updateHermes(hermes);
        assert.isFalse(result.updateFailed);
        assert.strictEqual(hermes.head(), hermes.newer);
        assert.strictEqual(hermes.read(), "backend = resolve()\nremote_cwd = None\n");
        assert.strictEqual(
          result.parkedLocalChanges,
          git(hermes.root, "rev-parse", "refs/stash").trim(),
        );
        // The edit and the patch it sits in are both kept there.
        assert.strictEqual(
          git(hermes.root, "show", `${result.parkedLocalChanges}:session.py`),
          "backend = mine\nremote_cwd = configured()\n",
        );
      }).pipe(withService(hermes.binaryPath, [patch]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps patches off files whose edits Hermes parked, so they can be restored", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      const file = NodePath.join(hermes.root, "config.py");
      const lines = Array.from({ length: 20 }, (_, index) => `line_${index + 1} = None`);
      const withLine = (from: ReadonlyArray<string>, number: number, text: string) =>
        from.map((line, index) => (index + 1 === number ? text : line));
      NodeFS.writeFileSync(file, `${lines.join("\n")}\n`);
      const head = commit(hermes.root, "config", OLDER_DATE);
      const patched = withLine(lines, 2, "line_2 = patched");
      const patch = hermes.patch([
        versionAt(hermes.root, "config.py", `${patched.join("\n")}\n`, head, OLDER_DATE),
      ]);
      yield* Effect.gen(function* () {
        const service = yield* HermesPatchService;
        yield* service.apply({ patchId: patch.id });
        // One edit beside the patch, and one the update clashes with, which parks both.
        const mine = `${withLine(lines, 18, "line_18 = mine").join("\n")}\n`;
        NodeFS.writeFileSync(file, `${withLine(patched, 18, "line_18 = mine").join("\n")}\n`);
        NodeFS.writeFileSync(
          NodePath.join(hermes.root, "session.py"),
          "backend = mine\nremote_cwd = None\n",
        );

        const result = yield* updateHermes(hermes);
        assert.isDefined(result.parkedLocalChanges);
        assert.deepStrictEqual(result.reapplied, []);
        assert.deepStrictEqual(result.notReapplied, [patch.id]);
        assert.strictEqual(git(hermes.root, "status", "--porcelain"), "");
        assert.strictEqual(git(hermes.root, "show", "refs/stash:config.py"), mine);
      }).pipe(withService(hermes.binaryPath, [patch]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("waits for a provider update from Settings, which holds the same lock", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      const patch = hermes.patch([hermes.newerVersion, hermes.olderVersion]);
      yield* Effect.gen(function* () {
        const service = yield* HermesPatchService;
        const settingsUpdate = yield* Deferred.make<void>();
        const held = yield* Deferred.make<void>();
        // Stands in for ProviderMaintenanceRunner holding the lock mid-update.
        const holder = yield* providerUpdateLock(HERMES_UPDATE_LOCK_KEY)
          .withPermits(1)(
            Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(settingsUpdate))),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(held);
        const apply = yield* service.apply({ patchId: patch.id }).pipe(Effect.forkChild);
        // The apply's own git reads happen inside the lock, so nothing it does
        // can land before the holder lets go.
        yield* Effect.yieldNow;
        assert.isUndefined(apply.pollUnsafe());
        assert.strictEqual(hermes.read(), "backend = local\nremote_cwd = None\n");

        yield* Deferred.succeed(settingsUpdate, undefined);
        yield* Fiber.join(holder);
        yield* Fiber.join(apply);
        assert.strictEqual(hermes.read(), "backend = local\nremote_cwd = configured()\n");
      }).pipe(withService(hermes.binaryPath, [patch]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("restores the patches when the update fails, and reports the failure", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      const patch = hermes.patch([hermes.newerVersion, hermes.olderVersion]);
      NodeFS.writeFileSync(NodePath.join(hermes.base, "fail"), "");
      yield* Effect.gen(function* () {
        const service = yield* HermesPatchService;
        yield* service.apply({ patchId: patch.id });

        const result = yield* updateHermes(hermes);
        assert.isTrue(result.updateFailed);
        assert.include(result.failureOutput ?? "", "network unreachable");
        assert.deepStrictEqual(result.reapplied, [patch.id]);
        assert.strictEqual(hermes.head(), hermes.older);
        assert.strictEqual(hermes.read(), "backend = local\nremote_cwd = configured()\n");
        assert.strictEqual(result.snapshot.patches[0]?.state, "applied");
      }).pipe(withService(hermes.binaryPath, [patch]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("takes a retired patch off for good, and never applies it", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      const patch = { ...hermes.patch([hermes.newerVersion, hermes.olderVersion]), retired: true };
      yield* Effect.gen(function* () {
        const service = yield* HermesPatchService;
        assert.deepStrictEqual((yield* service.list).patches, []);
        const refused = yield* service.apply({ patchId: patch.id }).pipe(Effect.flip);
        assert.strictEqual(refused.reason, "wrongState");

        // Applied before T3 Code retired it.
        NodeFS.writeFileSync(
          NodePath.join(hermes.base, "older.patch"),
          hermes.olderVersion.content,
        );
        git(hermes.root, "apply", NodePath.join(hermes.base, "older.patch"));
        assert.isTrue((yield* stateOf(service))?.retired);

        const result = yield* updateHermes(hermes);
        assert.isFalse(result.updateFailed);
        assert.deepStrictEqual(result.reapplied, []);
        assert.strictEqual(hermes.head(), hermes.newer);
        assert.strictEqual(hermes.read(), "backend = resolve()\nremote_cwd = None\n");
        assert.deepStrictEqual(result.snapshot.patches, []);
      }).pipe(withService(hermes.binaryPath, [patch]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("puts a retired patch back when the update fails, since Hermes did not move", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      const patch = { ...hermes.patch([hermes.newerVersion, hermes.olderVersion]), retired: true };
      NodeFS.writeFileSync(NodePath.join(hermes.base, "fail"), "");
      NodeFS.writeFileSync(NodePath.join(hermes.base, "older.patch"), hermes.olderVersion.content);
      git(hermes.root, "apply", NodePath.join(hermes.base, "older.patch"));
      yield* Effect.gen(function* () {
        const result = yield* updateHermes(hermes);
        assert.isTrue(result.updateFailed);
        assert.deepStrictEqual(result.reapplied, [patch.id]);
        assert.strictEqual(hermes.head(), hermes.older);
        assert.strictEqual(hermes.read(), "backend = local\nremote_cwd = configured()\n");
        assert.isTrue(result.snapshot.patches[0]?.retired);
      }).pipe(withService(hermes.binaryPath, [patch]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("lifts patches built on each other off, and puts them back in stack order", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      const beneath = hermes.patch([hermes.olderVersion]);
      const file = NodePath.join(hermes.root, "session.py");
      // Three deep on one line: no patch can be proven against a single neighbour.
      const above = (id: string, under: string, content: string): HermesPatchDefinition => {
        NodeFS.writeFileSync(file, `backend = local\nremote_cwd = ${under}\n`);
        git(hermes.root, "add", "session.py");
        return {
          id: HermesPatchId.make(id),
          title: id,
          neededFor: "Tests.",
          versions: [
            versionAt(
              hermes.root,
              "session.py",
              `backend = local\nremote_cwd = ${content}\n`,
              hermes.older,
              OLDER_DATE,
            ),
          ],
        };
      };
      const stack = [
        beneath,
        above("strict-cwd", "configured()", "configured(strict)"),
        above("logged-cwd", "configured(strict)", "configured(strict, log)"),
      ];
      git(hermes.root, "reset", "--quiet", "--hard");
      NodeFS.writeFileSync(NodePath.join(hermes.base, "fail"), "");
      yield* Effect.gen(function* () {
        const service = yield* HermesPatchService;
        for (const { id } of stack) yield* service.apply({ patchId: id });

        const result = yield* updateHermes(hermes);
        assert.isTrue(result.updateFailed);
        assert.deepStrictEqual(
          result.reapplied,
          stack.map(({ id }) => id),
        );
        assert.strictEqual(
          hermes.read(),
          "backend = local\nremote_cwd = configured(strict, log)\n",
        );
      }).pipe(withService(hermes.binaryPath, stack));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Root writes anywhere, so these prove nothing there.
  describe.skipIf(process.getuid?.() === 0)("when the checkout cannot be written", () => {
    /** Two patches: one fits a writable file, the next changes and adds files in `locked/`. */
    const makeLockable = Effect.gen(function* () {
      const hermes = yield* makeHermes;
      const { root } = hermes;
      const at = (file: string) => NodePath.join(root, file);
      const locked = at("locked");
      yield* Effect.addFinalizer(() => Effect.sync(() => NodeFS.chmodSync(locked, 0o755)));
      NodeFS.mkdirSync(locked);
      NodeFS.writeFileSync(at("a.py"), "one\n\n\n\n\ntwo\n", { mode: 0o755 });
      NodeFS.writeFileSync(at("locked/b.py"), "one\n");
      commit(root, "files", OLDER_DATE);
      NodeFS.writeFileSync(at("a.py"), "ONE\n\n\n\n\ntwo\n");
      NodeFS.writeFileSync(at("locked/b.py"), "ONE\n");
      NodeFS.mkdirSync(at("added"));
      NodeFS.writeFileSync(at("added/new.py"), "new\n");
      NodeFS.writeFileSync(at("locked/new.py"), "new\n");
      git(root, "add", "--all");
      const wide: HermesPatchDefinition = {
        id: HermesPatchId.make("wide"),
        title: "Wide",
        neededFor: "Tests.",
        versions: [
          {
            hermesCommit: hermes.older,
            hermesCommitDate: OLDER_DATE,
            content: git(root, "diff", "--cached"),
          },
        ],
      };
      git(root, "reset", "--quiet", "--hard");
      const first = hermes.patch([hermes.newerVersion, hermes.olderVersion]);
      const snapshot = () => {
        const read = (folder: string): ReadonlyArray<string> =>
          NodeFS.readdirSync(folder, { withFileTypes: true })
            .filter(({ name }) => name !== ".git" && name !== "venv")
            .flatMap((entry) => {
              const path = NodePath.join(folder, entry.name);
              if (entry.isDirectory()) return [path, ...read(path)];
              const { mode } = NodeFS.statSync(path);
              return [`${path} ${mode} ${NodeFS.readFileSync(path, "utf8")}`];
            });
        return read(root);
      };
      return {
        hermes,
        at,
        first,
        wide,
        snapshot,
        lock: (mode = 0o555) => NodeFS.chmodSync(locked, mode),
        /** Runs a command while git writes `added/new.py`, once it deleted every file of the patch. */
        whileWriting: (command: string) => {
          NodeFS.writeFileSync(at(".git/info/attributes"), "added/new.py filter=trap\n");
          git(root, "config", "filter.trap.clean", "cat");
          git(root, "config", "filter.trap.required", "true");
          git(root, "config", "filter.trap.smudge", command);
        },
        originals: () =>
          NodeFS.readdirSync(at(".git")).filter((name) => name.startsWith("t3-code-originals-")),
      };
    });

    it.effect("leaves every file alone and says so, whichever way a patch is changed", () =>
      Effect.gen(function* () {
        const { hermes, at, first, wide, snapshot, lock, originals } = yield* makeLockable;
        yield* Effect.gen(function* () {
          const service = yield* HermesPatchService;
          // The user's own edit in a file the patch changes elsewhere.
          NodeFS.writeFileSync(at("a.py"), "one\n\n\n\n\ntwo, mine\n");
          const refuse = Effect.fnUntraced(function* <R>(
            attempt: Effect.Effect<unknown, HermesPatchError, R>,
          ) {
            const before = snapshot();
            lock();
            const error = yield* Effect.flip(Effect.asVoid(attempt));
            lock(0o755);
            assert.include(error.detail, `cannot write to ${at("locked")}`);
            assert.deepStrictEqual(snapshot(), before);
            assert.deepStrictEqual(originals(), []);
          });
          yield* refuse(service.apply({ patchId: wide.id }));
          // The first patch fits and could be written. It comes off again with the failed one.
          yield* refuse(restore(hermes));
          assert.isFalse(NodeFS.existsSync(at(".git/t3-code-patches.json")));

          git(hermes.root, "checkout", "--quiet", "a.py");
          yield* restore(hermes);
          assert.isTrue((yield* service.list).patches.every(({ state }) => state === "applied"));
          yield* refuse(service.revert({ patchId: wide.id }));
          // Before Hermes is touched: with the patches on, its update could park them for good.
          yield* refuse(updateHermes(hermes));
          assert.isFalse(NodeFS.existsSync(hermes.log));
        }).pipe(withService(hermes.binaryPath, [first, wide]));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("puts files git already deleted back when a later write fails", () =>
      Effect.gen(function* () {
        const { hermes, at, first, wide, snapshot, lock, whileWriting, originals } =
          yield* makeLockable;
        const before = snapshot();
        yield* Effect.gen(function* () {
          const service = yield* HermesPatchService;
          const restoreAttempt = restore(hermes);
          whileWriting("false");
          NodeFS.utimesSync(at("a.py"), 1_000_000_000, 1_000_000_000);
          assert.include((yield* Effect.flip(restoreAttempt)).detail, "put every file back");
          assert.deepStrictEqual(snapshot(), before);
          assert.deepStrictEqual(originals(), []);
          // A new time would read as a gateway on outdated code.
          assert.strictEqual(NodeFS.statSync(at("a.py")).mtimeMs, 1_000_000_000_000);

          // All of them written, but what the user wants cannot be recorded.
          whileWriting(`chmod a-w ${at(".git")}; cat`);
          assert.include((yield* Effect.flip(restoreAttempt)).detail, "put every file back");
          assert.deepStrictEqual(snapshot(), before);
          NodeFS.chmodSync(at(".git"), 0o755);
          for (const name of originals()) NodeFS.rmSync(at(`.git/${name}`), { recursive: true });

          // Nor when git can no longer say where.
          whileWriting(`chmod a-r ${at(".git/HEAD")}; cat`);
          yield* Effect.flip(restoreAttempt);
          NodeFS.chmodSync(at(".git/HEAD"), 0o644);
          assert.deepStrictEqual(snapshot(), before);

          // A record that cannot be read is not an empty one to save over.
          const record = at(".git/t3-code-patches.json");
          NodeFS.writeFileSync(record, "{}", { mode: 0o200 });
          yield* Effect.flip(restoreAttempt);
          yield* Effect.flip(service.apply({ patchId: first.id }));
          assert.deepStrictEqual(snapshot(), before);
          NodeFS.chmodSync(record, 0o600);
          assert.strictEqual(NodeFS.readFileSync(record, "utf8"), "{}");

          // `locked/b.py` is deleted by then, and its folder no longer takes it back.
          whileWriting(`chmod a-w ${at("locked")}; cat`);
          const { detail } = yield* Effect.flip(restoreAttempt);
          assert.include(detail, "could not be undone");
          assert.include(detail, "into the checkout: locked/b.py.");
          const [kept] = originals();
          assert.include(detail, at(`.git/${kept}`));
          lock(0o755);
          NodeFS.cpSync(at(`.git/${kept}`), hermes.root, { recursive: true });
          assert.deepStrictEqual(snapshot(), before);
        }).pipe(withService(hermes.binaryPath, [first, wide]));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );

    it.effect("says so when Hermes was updated but its patches could not go back on", () =>
      Effect.gen(function* () {
        const { hermes, at, first, wide, originals } = yield* makeLockable;
        yield* Effect.gen(function* () {
          const service = yield* HermesPatchService;
          yield* service.apply({ patchId: first.id });
          yield* service.apply({ patchId: wide.id });
          NodeFS.appendFileSync(hermes.binaryPath, `\nchmod a-w "${at("locked")}"\n`);
          const error = yield* Effect.flip(updateHermes(hermes));
          assert.match(error.detail, /^Hermes was updated\. .* cannot write to /);
          // The new Hermes with none of its patches, which the notice then offers to put back.
          assert.strictEqual(hermes.read(), "backend = resolve()\nremote_cwd = None\n");
          assert.strictEqual(git(hermes.root, "status", "--porcelain"), "");
          assert.deepStrictEqual(originals(), []);
          const advisory = yield* makeHermesPatchAdvisoryReader({
            binaryPath: hermes.binaryPath,
            env: process.env,
            patches: [first, wide],
          });
          assert.deepStrictEqual(yield* advisory, {
            remedy: "apply",
            missing: ["Remote cwd", "Wide"],
          });
        }).pipe(withService(hermes.binaryPath, [first, wide]));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  it.effect("keeps only the end of a long failed update's output", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      const patch = hermes.patch([hermes.newerVersion, hermes.olderVersion]);
      NodeFS.writeFileSync(NodePath.join(hermes.base, "noisy"), "");
      NodeFS.writeFileSync(NodePath.join(hermes.base, "fail"), "");
      yield* Effect.gen(function* () {
        const result = yield* updateHermes(hermes);
        assert.isTrue(result.updateFailed);
        const output = result.failureOutput ?? "";
        assert.isTrue(output.trimEnd().endsWith("network unreachable"));
        assert.isBelow(output.length, 4_000);
      }).pipe(withService(hermes.binaryPath, [patch]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("puts the patches back when the request is interrupted mid-update", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      const patch = hermes.patch([hermes.newerVersion, hermes.olderVersion]);
      const started = NodePath.join(hermes.base, "started");
      NodeChildProcess.execFileSync("mkfifo", [started]);
      yield* Effect.gen(function* () {
        const service = yield* HermesPatchService;
        yield* service.apply({ patchId: patch.id });
        const patched = hermes.read();

        // Provider snapshots re-probe on this stream, even after an interrupt.
        const changed = yield* service.changes.pipe(
          Stream.take(1),
          Stream.runDrain,
          Effect.forkChild,
        );
        const update = yield* updateHermes(hermes).pipe(Effect.forkChild);
        // Resolves once the fake `hermes update` is running, patches off.
        yield* Effect.promise(() => NodeFSP.readFile(started, "utf8"));
        assert.strictEqual(hermes.read(), "backend = local\nremote_cwd = None\n");
        yield* Fiber.interrupt(update);

        assert.strictEqual(hermes.read(), patched);
        assert.strictEqual(hermes.head(), hermes.older);
        yield* Fiber.join(changed);
      }).pipe(withService(hermes.binaryPath, [patch]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("finishes a restore whose client disconnects while Hermes updates", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      // Fits only the newer Hermes, so restoring it means updating first.
      const patch = hermes.patch([hermes.newerVersion]);
      const started = NodePath.join(hermes.base, "started");
      const resume = NodePath.join(hermes.base, "resume");
      NodeChildProcess.execFileSync("mkfifo", [started, resume]);
      yield* Effect.gen(function* () {
        const service = yield* HermesPatchService;
        const updated = yield* Deferred.make<void>();
        const restoring = yield* service
          .restore({ instanceId: ProviderInstanceId.make("hermes") }, (onResolved) =>
            updateHermes(hermes, onResolved).pipe(
              Effect.provideService(HermesPatchService, service),
              Effect.tap(() => Deferred.succeed(updated, undefined)),
            ),
          )
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => NodeFSP.readFile(started, "utf8"));
        yield* Fiber.interrupt(restoring);
        yield* Effect.promise(() => NodeFSP.writeFile(resume, "go"));

        yield* Deferred.await(updated);
        assert.strictEqual(hermes.head(), hermes.newer);
        assert.strictEqual(hermes.read(), "backend = resolve()\nremote_cwd = configured()\n");
      }).pipe(withService(hermes.binaryPath, [patch]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("gives up on an update whose help probe hangs, and puts the patches back", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      const patch = hermes.patch([hermes.newerVersion, hermes.olderVersion]);
      NodeFS.writeFileSync(NodePath.join(hermes.base, "help-hangs"), "");
      yield* Effect.gen(function* () {
        const service = yield* HermesPatchService;
        yield* service.apply({ patchId: patch.id });
        const patched = hermes.read();
        const result = yield* updateHermes(hermes);
        assert.isTrue(result.updateFailed);
        assert.include(result.failureOutput ?? "", "did not finish in time");
        assert.strictEqual(hermes.read(), patched);
        assert.isFalse(NodeFS.existsSync(hermes.log));
      }).pipe(withService(hermes.binaryPath, [patch], { updateTimeout: "1 second" }));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "detects --no-gateway-restart from checkout sources without running update --help",
    () =>
      Effect.gen(function* () {
        const hermes = yield* makeHermes;
        const patch = hermes.patch([hermes.newerVersion, hermes.olderVersion]);
        // Even when `hermes update --help` hangs, reading the checkout's own CLI parser avoids it.
        NodeFS.writeFileSync(NodePath.join(hermes.base, "help-hangs"), "");
        NodeFS.mkdirSync(NodePath.join(hermes.root, "hermes_cli", "subcommands"), {
          recursive: true,
        });
        NodeFS.writeFileSync(
          NodePath.join(hermes.root, "hermes_cli", "subcommands", "update.py"),
          'parser.add_argument("--no-gateway-restart", action="store_true")\n',
        );
        commit(hermes.root, "add update subcommand parser", OLDER_DATE);
        yield* Effect.gen(function* () {
          const service = yield* HermesPatchService;
          yield* service.apply({ patchId: patch.id });
          const result = yield* updateHermes(hermes);
          assert.isFalse(result.updateFailed);
          assert.deepStrictEqual(result.reapplied, [patch.id]);
          assert.strictEqual(
            NodeFS.readFileSync(hermes.log, "utf8").trim(),
            "update --yes --no-gateway-restart",
          );
        }).pipe(withService(hermes.binaryPath, [patch], { updateTimeout: "2 seconds" }));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "uses the fast-path updater on eligible official checkouts and falls back on non-stable channels, unverified tags, or unsupported layouts",
    () =>
      Effect.gen(function* () {
        const hermes = yield* makeHermes;
        const python3 = NodeChildProcess.execFileSync("which", ["python3"], {
          encoding: "utf8",
        }).trim();
        const home = NodePath.join(hermes.base, "hermes-home");
        NodeFS.mkdirSync(home, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(home, "channel.txt"), "stable");
        const fastLog = NodePath.join(hermes.base, "fast.log");

        // Seed minimal Hermes Python modules in both older and newer commits.
        const writeFastModules = (targetDir: string, version: string) => {
          for (const dir of [
            "hermes_agent",
            "hermes_cli",
            "hermes_cli/subcommands",
            "pm",
            "tools",
          ]) {
            NodeFS.mkdirSync(NodePath.join(targetDir, dir), { recursive: true });
          }
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "pyproject.toml"),
            `[project]\nversion = "${version}"\n`,
          );
          NodeFS.writeFileSync(NodePath.join(targetDir, "hermes_agent", "__init__.py"), "");
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "hermes_agent", "compat.py"),
            "def install(): pass\n",
          );
          NodeFS.writeFileSync(NodePath.join(targetDir, "hermes_cli", "__init__.py"), "");
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "hermes_cli", "main.py"),
            "PROJECT_ROOT = None\ndef _clear_bytecode_cache(root): return 0\ndef _record_bytecode_fingerprint(): pass\n",
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "hermes_cli", "main_web_build.py"),
            "def _recorded_bytecode_fingerprint(root): return None\ndef _prune_dropped_directories(root, rec): return 0\n",
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "hermes_cli", "subcommands", "update.py"),
            'FLAG = "--no-gateway-restart"\n',
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "hermes_cli", "update_lock.py"),
            "class UpdateLock:\n    def __init__(self, install_root=None): self.install_root = install_root\n    def acquire(self): return True\n    def release(self): pass\ndef checkout_lock_fds(root): return ()\n",
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "hermes_cli", "steward.py"),
            'def read_install_stamp(root): return {"updateMechanism": "self"}\n',
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "hermes_cli", "update_channel.py"),
            [
              "from pathlib import Path",
              'def read_channel_config(home): return {"channel": (Path(home) / "channel.txt").read_text().strip()}',
              "def channel_record(cfg, root): return cfg",
              'def resolve_update_channel(config, project_root): return config["channel"]',
              "def rides_default_channel(rec, ch, root): return True",
            ].join("\n"),
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "hermes_cli", "source_releases.py"),
            [
              "import os",
              "from pathlib import Path",
              "from types import SimpleNamespace",
              "def resolve_source_target(channel, git_cmd=None, cwd=None, forward_only=False):",
              '    sha = (Path(os.environ["HERMES_HOME"]) / "expected_commit.txt").read_text().strip()',
              "    return SimpleNamespace(commit=sha, ahead=False)",
            ].join("\n"),
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "hermes_cli", "update_downgrade_guard.py"),
            "def downgrade_refusal(git_cmd, root, target, home): return None\n",
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "hermes_cli", "venv_sync.py"),
            [
              `LOG = ${JSON.stringify(fastLog)}`,
              "def _log(msg):",
              '    with open(LOG, "a") as f: f.write(msg + "\\n")',
              'def arm_completion(root): _log("arm")',
              'def clear_completion(root): _log("clear")',
              'def publish_launchers(root): _log("launchers")',
              'def collect_superseded_generations(root): _log("gc")',
              "def record_failed_sync(root): pass",
              "def completion_pending_path(root): return root / 'never-pending'",
            ].join("\n"),
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "hermes_cli", "_early_recovery.py"),
            'def interrupted_pull_marker(root): return root / ".git" / "hermes-update-pull"\n',
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "hermes_cli", "update_cmd_commit.py"),
            [
              "def arm_tree_move(git_cmd, root, *, pre, target, stash):",
              '    (root / ".git" / "hermes-update-pull").write_text(f"pre={pre} target={target}")',
              "def settle_failed_tree_move(root): return True",
            ].join("\n"),
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "hermes_cli", "boot_bootstrap.py"),
            [
              `LOG = ${JSON.stringify(fastLog)}`,
              "def run_boot_bootstrap(root):",
              '    with open(LOG, "a") as f: f.write("home_checks\\n")',
            ].join("\n"),
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "hermes_cli", "source_stamp.py"),
            [
              `LOG = ${JSON.stringify(fastLog)}`,
              "def write_source_stamp(root):",
              `    with open(LOG, "a") as f: f.write("stamp:${version}\\n")`,
              `    return {"displayVersion": "${version}", "commit": "abc"}`,
            ].join("\n"),
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "hermes_cli", "model_catalog.py"),
            "def seed_cache_from_checkout(root): return True\n",
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "hermes_cli", "update_cmd_maint.py"),
            [
              `LOG = ${JSON.stringify(fastLog)}`,
              "def _invalidate_live_plugin_catalog_caches(): pass",
              "def _run_pre_update_backup(args):",
              "    import hermes_cli.update_cmd_config as _cfg",
              '    _cfg._LAST_SIBLING_SNAPSHOTS = {"work": "snap-sib-1"}',
              '    with open(LOG, "a") as f: f.write("backup\\n")',
              '    return "snap-123"',
            ].join("\n"),
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "hermes_cli", "update_cmd_config.py"),
            [
              `LOG = ${JSON.stringify(fastLog)}`,
              "_LAST_SIBLING_SNAPSHOTS = {}",
              "def _check_and_apply_config_migration(**kwargs):",
              '    with open(LOG, "a") as f: f.write(f"migrate:{kwargs.get(\'pre_update_snapshot_id\')}\\n")',
            ].join("\n"),
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "hermes_cli", "main_install_repair.py"),
            [
              "import os",
              "from pathlib import Path",
              `LOG = ${JSON.stringify(fastLog)}`,
              "def _install_configured_features_missing_deps(root):",
              '    if (Path(os.environ["HERMES_HOME"]) / "fail_phase2").exists():',
              '        raise RuntimeError("forced phase2 failure")',
              '    with open(LOG, "a") as f: f.write("feature_deps\\n")',
            ].join("\n"),
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "hermes_cli", "source_completion.py"),
            [
              `LOG = ${JSON.stringify(fastLog)}`,
              "def complete_source_checkout(root, **kwargs):",
              "    import hermes_cli.update_cmd_config as _cfg",
              "    with open(LOG, \"a\") as f: f.write(f\"recovery:{kwargs.get('pre_update_snapshot_id')}:{_cfg._LAST_SIBLING_SNAPSHOTS.get('work')}\\n\")",
              "    return True",
            ].join("\n"),
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "hermes_cli", "memory_provider_migration.py"),
            [
              `LOG = ${JSON.stringify(fastLog)}`,
              "def migrate_all_homes():",
              '    with open(LOG, "a") as f: f.write("migrate_memory\\n")',
            ].join("\n"),
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "hermes_cli", "left_core_migration.py"),
            [
              `LOG = ${JSON.stringify(fastLog)}`,
              "def migrate_all_homes():",
              '    with open(LOG, "a") as f: f.write("migrate_left_core\\n")',
            ].join("\n"),
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "hermes_cli", "default_plugins.py"),
            [
              `LOG = ${JSON.stringify(fastLog)}`,
              "def install_and_record():",
              '    with open(LOG, "a") as f: f.write("default_plugins\\n")',
            ].join("\n"),
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "tools", "skills_sync.py"),
            "def sync_skills(quiet=True): return {}\n",
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "pm", "__init__.py"),
            [
              "import os",
              "from pathlib import Path",
              `LOG = ${JSON.stringify(fastLog)}`,
              "def venv_is_current(project_root=None): return False",
              "def sync_venv(extras, **kwargs):",
              '    with open(LOG, "a") as f: f.write("sync_venv\\n")',
              '    if (Path(os.environ["HERMES_HOME"]) / "fail_sync").exists():',
              '        raise RuntimeError("no route to the package index")',
            ].join("\n"),
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "pm", "client.py"),
            "def ensure_tools_for_sync(): pass\n",
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "pm", "extras.py"),
            'def first_generation_selection(root): return ["acp"]\n',
          );
          NodeFS.writeFileSync(
            NodePath.join(targetDir, "pm", "environments.py"),
            [
              "import os",
              "def activate_dependencies(root): pass",
              "def committed_venv(root): return root / 'venv'",
              `def project_python(root): return ${JSON.stringify(python3)}`,
              "def activation_environment(root): return os.environ.copy()",
            ].join("\n"),
          );
        };

        // Build commits with v1.0.2 -> v1.0.3 tag on seed, then push to upstream and point origin URL at NousResearch.
        git(hermes.seed, "reset", "--quiet", "--hard", hermes.older);
        writeFastModules(hermes.seed, "1.0.2");
        const baseCommit = commit(hermes.seed, "base 1.0.2", OLDER_DATE);
        git(hermes.seed, "tag", "v1.0.2", baseCommit);
        const basePatchVersion = versionAt(
          hermes.seed,
          "session.py",
          "backend = local\nremote_cwd = configured()\n",
          baseCommit,
          OLDER_DATE,
        );

        // Also create an older v0.22.0-style commit missing `update_downgrade_guard.py`.
        git(hermes.seed, "checkout", "--quiet", "-b", "legacy-layout", baseCommit);
        NodeFS.unlinkSync(NodePath.join(hermes.seed, "hermes_cli", "update_downgrade_guard.py"));
        const legacyLayoutCommit = commit(hermes.seed, "legacy layout 0.22.0", OLDER_DATE);
        git(hermes.seed, "tag", "v0.22.0", legacyLayoutCommit);
        git(hermes.seed, "checkout", "--quiet", "main");

        NodeFS.writeFileSync(
          NodePath.join(hermes.seed, "session.py"),
          "backend = resolve()\nremote_cwd = None\n",
        );
        writeFastModules(hermes.seed, "1.0.3");
        const releaseCommit = commit(hermes.seed, "release 1.0.3", NEWER_DATE);
        git(hermes.seed, "tag", "v1.0.3", releaseCommit);
        const releasePatchVersion = versionAt(
          hermes.seed,
          "session.py",
          "backend = resolve()\nremote_cwd = configured()\n",
          releaseCommit,
          NEWER_DATE,
        );
        git(hermes.seed, "push", "--quiet", "--force", "--tags", hermes.upstream, "main");
        NodeFS.writeFileSync(NodePath.join(home, "expected_commit.txt"), releaseCommit);

        // Fetch tags locally (simulating pre-fetched tag) and point origin at the official URL.
        git(hermes.root, "fetch", "--quiet", "--tags", hermes.upstream, "main");
        git(hermes.root, "checkout", "--quiet", "--detach", "v1.0.2");
        git(
          hermes.root,
          "remote",
          "set-url",
          "origin",
          "https://github.com/NousResearch/hermes-agent.git",
        );
        NodeFS.mkdirSync(NodePath.join(hermes.root, ".hermes", "bin"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(hermes.root, ".hermes", "bin", "hermes"),
          `#!/bin/sh\nexec ${python3} -I -c ''\n`,
          { mode: 0o755 },
        );

        const fastPatch = hermes.patch([releasePatchVersion, basePatchVersion]);
        const progress: string[] = [];
        yield* Effect.gen(function* () {
          const service = yield* HermesPatchService;
          yield* service.apply({ patchId: fastPatch.id });
          // Bytecode of a module the release drops, which an import would still find.
          const dropped = NodePath.join(
            hermes.root,
            "pm",
            "__pycache__",
            "dropped.cpython-312.pyc",
          );
          NodeFS.mkdirSync(NodePath.dirname(dropped), { recursive: true });
          NodeFS.writeFileSync(dropped, "");
          const result = yield* providerUpdateLock(HERMES_UPDATE_LOCK_KEY).withPermits(1)(
            service.updateInstallHoldingLock({
              executable: hermes.binaryPath,
              env: { ...process.env, HERMES_HOME: home },
              targetVersion: "1.0.3",
              onProgress: (line) =>
                Effect.yieldNow.pipe(Effect.andThen(Effect.sync(() => void progress.push(line)))),
            }),
          );
          assert.isFalse(result.updateFailed);
          assert.deepStrictEqual(result.reapplied, [fastPatch.id]);
          assert.strictEqual(hermes.head(), releaseCommit);
          assert.strictEqual(hermes.read(), "backend = resolve()\nremote_cwd = configured()\n");
          // Stock `hermes update` was NOT invoked!
          assert.isFalse(NodeFS.existsSync(hermes.log));
          assert.deepStrictEqual(NodeFS.readFileSync(fastLog, "utf8").trim().split("\n"), [
            "backup",
            "arm",
            "arm",
            "sync_venv",
            "gc",
            "launchers",
            "feature_deps",
            "migrate_memory",
            "migrate_left_core",
            "migrate:snap-123",
            "default_plugins",
            "home_checks",
            "stamp:1.0.3",
            "clear",
          ]);
          assert.isTrue(
            progress.some((line) => line.includes("Hermes updated to 1.0.3.")),
            `expected child-emitted progress line, got: ${JSON.stringify(progress)}`,
          );
          // The processes started next find the release compiled, the patched file included.
          assert.isFalse(NodeFS.existsSync(dropped));
          const compiledIn = (directory: string, module: string) =>
            NodeFS.readdirSync(NodePath.join(hermes.root, directory, "__pycache__")).some((file) =>
              file.startsWith(`${module}.`),
            );
          assert.isTrue(compiledIn("tools", "skills_sync"));
          assert.isTrue(compiledIn(".", "session"));
          assert.isFalse(
            NodeFS.existsSync(NodePath.join(hermes.root, ".git", "hermes-update-pull")),
          );

          // Without its new dependencies the release cannot run, so the checkout goes back.
          git(hermes.root, "checkout", "--quiet", "--force", "--detach", "v1.0.2");
          yield* service.apply({ patchId: fastPatch.id });
          NodeFS.writeFileSync(fastLog, "");
          NodeFS.writeFileSync(NodePath.join(home, "fail_sync"), "");
          const unsynced = yield* providerUpdateLock(HERMES_UPDATE_LOCK_KEY).withPermits(1)(
            service.updateInstallHoldingLock({
              executable: hermes.binaryPath,
              env: { ...process.env, HERMES_HOME: home },
              targetVersion: "1.0.3",
            }),
          );
          NodeFS.unlinkSync(NodePath.join(home, "fail_sync"));
          assert.isTrue(unsynced.updateFailed);
          assert.include(unsynced.failureOutput ?? "", "no route to the package index");
          assert.strictEqual(hermes.head(), baseCommit);
          assert.strictEqual(hermes.read(), "backend = local\nremote_cwd = configured()\n");
          assert.isTrue(NodeFS.readFileSync(fastLog, "utf8").endsWith("clear\n"));

          // If Phase 2 fails mid-way (e.g. feature dependency repair raises), recovery runs
          // `complete_source_checkout` with the pre-update snapshot IDs and clears completion.
          git(hermes.root, "checkout", "--quiet", "--force", "--detach", "v1.0.2");
          NodeFS.writeFileSync(fastLog, "");
          NodeFS.writeFileSync(NodePath.join(home, "fail_phase2"), "");
          const recoveryResult = yield* providerUpdateLock(HERMES_UPDATE_LOCK_KEY).withPermits(1)(
            service.updateInstallHoldingLock({
              executable: hermes.binaryPath,
              env: { ...process.env, HERMES_HOME: home },
              targetVersion: "1.0.3",
            }),
          );
          NodeFS.unlinkSync(NodePath.join(home, "fail_phase2"));
          assert.isFalse(recoveryResult.updateFailed);
          assert.isFalse(NodeFS.existsSync(hermes.log));
          assert.deepStrictEqual(NodeFS.readFileSync(fastLog, "utf8").trim().split("\n"), [
            "backup",
            "arm",
            "arm",
            "sync_venv",
            "gc",
            "launchers",
            "recovery:snap-123:snap-sib-1",
            "clear",
          ]);

          // Unverified local tag commit falls back cleanly to stock `hermes update`, and failed
          // `updateInstallHoldingLock` still publishes a change event so snapshots refresh.
          git(hermes.root, "checkout", "--quiet", "--force", "--detach", "v1.0.2");
          NodeFS.writeFileSync(
            NodePath.join(home, "expected_commit.txt"),
            "0000000000000000000000000000000000000000",
          );
          NodeFS.writeFileSync(NodePath.join(hermes.base, "fail"), "");
          const changeFiber = yield* service.changes.pipe(
            Stream.take(1),
            Stream.runDrain,
            Effect.forkChild({ startImmediately: true }),
          );
          const unverifiedFallback = yield* providerUpdateLock(HERMES_UPDATE_LOCK_KEY).withPermits(
            1,
          )(
            service.updateInstallHoldingLock({
              executable: hermes.binaryPath,
              env: { ...process.env, HERMES_HOME: home },
              targetVersion: "1.0.3",
            }),
          );
          assert.isTrue(unverifiedFallback.updateFailed);
          assert.strictEqual(
            NodeFS.readFileSync(hermes.log, "utf8").trim(),
            "update --yes --no-gateway-restart",
          );
          yield* Fiber.join(changeFiber);

          // Older v0.22.0-style layout missing `update_downgrade_guard.py` falls back cleanly to
          // stock `hermes update` instead of failing before moving HEAD.
          NodeFS.unlinkSync(hermes.log);
          NodeFS.writeFileSync(NodePath.join(home, "expected_commit.txt"), releaseCommit);
          git(hermes.root, "checkout", "--quiet", "--force", "--detach", "v0.22.0");
          const legacyFallback = yield* providerUpdateLock(HERMES_UPDATE_LOCK_KEY).withPermits(1)(
            service.updateInstallHoldingLock({
              executable: hermes.binaryPath,
              env: { ...process.env, HERMES_HOME: home },
              targetVersion: "1.0.3",
            }),
          );
          assert.isTrue(legacyFallback.updateFailed);
          assert.strictEqual(
            NodeFS.readFileSync(hermes.log, "utf8").trim(),
            "update --yes --no-gateway-restart",
          );

          // Switching channel to `main` makes the fast-path fall back cleanly to stock `hermes update`.
          NodeFS.unlinkSync(hermes.log);
          git(hermes.root, "checkout", "--quiet", "--force", "--detach", "v1.0.2");
          NodeFS.writeFileSync(NodePath.join(home, "channel.txt"), "main");
          const fallbackResult = yield* providerUpdateLock(HERMES_UPDATE_LOCK_KEY).withPermits(1)(
            service.updateInstallHoldingLock({
              executable: hermes.binaryPath,
              env: { ...process.env, HERMES_HOME: home },
              targetVersion: "1.0.3",
            }),
          );
          assert.isTrue(fallbackResult.updateFailed);
          assert.strictEqual(
            fallbackResult.fullUpdateReason,
            "Hermes follows its main channel, not stable releases.",
          );
          assert.strictEqual(
            NodeFS.readFileSync(hermes.log, "utf8").trim(),
            "update --yes --no-gateway-restart",
          );
        }).pipe(withService(hermes.binaryPath, [fastPatch]));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("updates a detached HEAD, which hermes update moves itself", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      const patch = hermes.patch([hermes.newerVersion, hermes.olderVersion]);
      git(hermes.root, "checkout", "--quiet", "--detach");
      NodeFS.writeFileSync(NodePath.join(hermes.base, "release"), "");
      yield* Effect.gen(function* () {
        const service = yield* HermesPatchService;
        yield* service.apply({ patchId: patch.id });
        const before = yield* service.list;
        assert.isTrue(before.canUpdateHermes);
        assert.isFalse(before.detachedHead);

        const result = yield* updateHermes(hermes);
        assert.isFalse(result.updateFailed);
        assert.deepStrictEqual(result.reapplied, [patch.id]);
        assert.strictEqual(hermes.head(), hermes.newer);
        assert.strictEqual(hermes.read(), "backend = resolve()\nremote_cwd = configured()\n");
      }).pipe(withService(hermes.binaryPath, [patch]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("why a Hermes patch does not apply", () => {
  it.effect("says Hermes is too old when HEAD is an ancestor of the newest version's commit", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      // Only the newer version ships, so the older checkout cannot take it.
      const patch = hermes.patch([hermes.newerVersion]);
      yield* Effect.gen(function* () {
        const service = yield* HermesPatchService;
        const status = yield* stateOf(service);
        assert.strictEqual(status?.state, "doesNotApply");
        assert.strictEqual(status?.reason, "hermesTooOld");
      }).pipe(withService(hermes.binaryPath, [patch]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("says Hermes is too old under a newer local commit on an older base", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      const patch = hermes.patch([hermes.newerVersion]);
      // A local commit, dated after the version's, on the older upstream base.
      NodeFS.writeFileSync(NodePath.join(hermes.root, "notes.txt"), "mine\n");
      commit(hermes.root, "local", "2026-10-01T00:00:00Z");
      yield* Effect.gen(function* () {
        const status = yield* stateOf(yield* HermesPatchService);
        assert.strictEqual(status?.state, "doesNotApply");
        assert.strictEqual(status?.reason, "hermesTooOld");
      }).pipe(withService(hermes.binaryPath, [patch]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("falls back to commit dates when the version's commit was never fetched", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      const unfetched = (date: string): HermesPatchVersion => ({
        ...hermes.newerVersion,
        hermesCommit: "0123456789abcdef0123456789abcdef01234567",
        hermesCommitDate: date,
      });
      // The newer version's content does not fit the older checkout.
      const later = hermes.patch([unfetched("2026-09-20T00:00:00Z")]);
      const earlier = hermes.patch([unfetched("2026-08-01T00:00:00Z")]);
      yield* Effect.gen(function* () {
        assert.strictEqual((yield* stateOf(yield* HermesPatchService))?.reason, "hermesTooOld");
      }).pipe(withService(hermes.binaryPath, [later]));
      yield* Effect.gen(function* () {
        assert.strictEqual(
          (yield* stateOf(yield* HermesPatchService))?.reason,
          "awaitingPatchUpdate",
        );
      }).pipe(withService(hermes.binaryPath, [earlier]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("says a T3 Code update is needed once Hermes has moved past every version", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      const patch = hermes.patch([hermes.newerVersion, hermes.olderVersion]);
      hermes.pushNewest();
      git(hermes.root, "pull", "--quiet", "--ff-only");
      yield* Effect.gen(function* () {
        const status = yield* stateOf(yield* HermesPatchService);
        assert.strictEqual(status?.state, "doesNotApply");
        assert.strictEqual(status?.reason, "awaitingPatchUpdate");
      }).pipe(withService(hermes.binaryPath, [patch]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("blames local edits in the patched files before either update", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      const patch = hermes.patch([hermes.newerVersion]);
      NodeFS.writeFileSync(
        NodePath.join(hermes.root, "session.py"),
        "backend = mine\nremote_cwd = None\n",
      );
      yield* Effect.gen(function* () {
        const status = yield* stateOf(yield* HermesPatchService);
        assert.strictEqual(status?.state, "doesNotApply");
        assert.strictEqual(status?.reason, "localChanges");
      }).pipe(withService(hermes.binaryPath, [patch]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("blames the user's own edit in a file an applied patch also changed", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      // A file long enough that the two patches' hunks do not share context:
      // the other patch rewrites the first line, ours the last, and the user
      // edits the line just above ours.
      const lines = Array.from({ length: 12 }, (_, index) => `line_${index} = ${index}`);
      const file = NodePath.join(hermes.root, "config.py");
      NodeFS.writeFileSync(file, `${lines.join("\n")}\n`);
      const head = commit(hermes.root, "config", NEWER_DATE);
      const withLine = (index: number, text: string, from = lines) =>
        `${from.map((line, at) => (at === index ? text : line)).join("\n")}\n`;
      const version = (content: string) =>
        versionAt(hermes.root, "config.py", content, head, NEWER_DATE);
      const other: HermesPatchDefinition = {
        id: HermesPatchId.make("other"),
        title: "Other",
        neededFor: "Tests.",
        versions: [version(withLine(0, "line_0 = patched"))],
      };
      const ours: HermesPatchDefinition = {
        id: HermesPatchId.make("ours"),
        title: "Ours",
        neededFor: "Tests.",
        versions: [version(withLine(11, "line_11 = patched"))],
      };
      yield* Effect.gen(function* () {
        const service = yield* HermesPatchService;
        yield* service.apply({ patchId: other.id });
        const applied = NodeFS.readFileSync(file, "utf8").trimEnd().split("\n");
        NodeFS.writeFileSync(file, withLine(10, "line_10 = mine", applied));

        const snapshot = yield* service.list;
        assert.strictEqual(snapshot.patches[0]?.state, "applied");
        assert.strictEqual(snapshot.patches[1]?.state, "doesNotApply");
        assert.strictEqual(snapshot.patches[1]?.reason, "localChanges");
      }).pipe(withService(hermes.binaryPath, [other, ours]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("blames the user's own edit beside a patch committed to HEAD", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      // As above, but the other patch's change is committed rather than
      // applied in the working tree.
      const lines = Array.from({ length: 12 }, (_, index) => `line_${index} = ${index}`);
      const file = NodePath.join(hermes.root, "config.py");
      NodeFS.writeFileSync(file, `${lines.join("\n")}\n`);
      const head = commit(hermes.root, "config", NEWER_DATE);
      const withLine = (index: number, text: string, from = lines) =>
        `${from.map((line, at) => (at === index ? text : line)).join("\n")}\n`;
      const version = (content: string) =>
        versionAt(hermes.root, "config.py", content, head, NEWER_DATE);
      const other: HermesPatchDefinition = {
        id: HermesPatchId.make("other"),
        title: "Other",
        neededFor: "Tests.",
        versions: [version(withLine(0, "line_0 = patched"))],
      };
      const ours: HermesPatchDefinition = {
        id: HermesPatchId.make("ours"),
        title: "Ours",
        neededFor: "Tests.",
        versions: [version(withLine(11, "line_11 = patched"))],
      };
      const committed = withLine(0, "line_0 = patched");
      NodeFS.writeFileSync(file, committed);
      commit(hermes.root, "carry the other patch", NEWER_DATE);
      NodeFS.writeFileSync(file, withLine(10, "line_10 = mine", committed.trimEnd().split("\n")));
      yield* Effect.gen(function* () {
        const snapshot = yield* (yield* HermesPatchService).list;
        assert.strictEqual(snapshot.patches[1]?.state, "doesNotApply");
        assert.strictEqual(snapshot.patches[1]?.reason, "localChanges");
      }).pipe(withService(hermes.binaryPath, [other, ours]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("does not blame edits another applied patch made to the same file", () =>
    Effect.gen(function* () {
      const hermes = yield* makeHermes;
      // Another patch adds a line to session.py; ours only fits the newer commit.
      const other: HermesPatchDefinition = {
        id: HermesPatchId.make("other"),
        title: "Other",
        neededFor: "Tests.",
        versions: [
          versionAt(
            hermes.root,
            "session.py",
            "backend = local\nremote_cwd = None\nextra = True\n",
            hermes.older,
            OLDER_DATE,
          ),
        ],
      };
      const patch = hermes.patch([hermes.newerVersion]);
      yield* Effect.gen(function* () {
        const service = yield* HermesPatchService;
        yield* service.apply({ patchId: other.id });
        const snapshot = yield* service.list;
        const status = snapshot.patches.find((candidate) => candidate.id === patch.id);
        assert.strictEqual(status?.state, "doesNotApply");
        assert.strictEqual(status?.reason, "hermesTooOld");
      }).pipe(withService(hermes.binaryPath, [other, patch]));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
