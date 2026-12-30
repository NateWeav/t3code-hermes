import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { makeHermesT3SubagentsSync, writeHermesT3SubagentsOnly } from "./hermesSubagentsConfig.ts";

const withConfig = (contents: string | null) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-hermes-subagents-" });
    const configFile = path.join(dir, "config.yaml");
    if (contents !== null) yield* fileSystem.writeFileString(configFile, contents);
    const read = fileSystem.readFileString(configFile);
    const exists = fileSystem.exists(configFile);
    return { configFile, read, exists };
  });

describe("writeHermesT3SubagentsOnly", () => {
  it.effect("disables delegation and turning it off restores the original file", () =>
    Effect.gen(function* () {
      const original = "# mine\nmodel: gpt-6.1-sol\nagent:\n  max_turns: 80 # keep\n";
      const { configFile, read } = yield* withConfig(original);

      assert.deepStrictEqual(yield* writeHermesT3SubagentsOnly({ configFile, enabled: true }), {
        _tag: "written",
      });
      const on = yield* read;
      assert.include(on, "max_turns: 80 # keep");
      assert.match(on, /disabled_toolsets:\n\s+- delegation # managed by T3 Code/);
      assert.deepStrictEqual(yield* writeHermesT3SubagentsOnly({ configFile, enabled: true }), {
        _tag: "unchanged",
      });

      yield* writeHermesT3SubagentsOnly({ configFile, enabled: false });
      assert.strictEqual(yield* read, original);

      const cleared = "model: x\n# defaults\nagent: {} # cleared\nterminal: y\n";
      const empty = yield* withConfig(cleared);
      yield* writeHermesT3SubagentsOnly({ configFile: empty.configFile, enabled: true });
      assert.include(yield* empty.read, "delegation # managed by T3 Code");
      yield* writeHermesT3SubagentsOnly({ configFile: empty.configFile, enabled: false });
      assert.strictEqual(yield* empty.read, cleared);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("never removes a delegation entry the user wrote", () =>
    Effect.gen(function* () {
      const original = "agent:\n  disabled_toolsets:\n    - web\n    - delegation\n";
      const { configFile, read } = yield* withConfig(original);

      assert.deepStrictEqual(yield* writeHermesT3SubagentsOnly({ configFile, enabled: true }), {
        _tag: "unchanged",
      });
      assert.deepStrictEqual(yield* writeHermesT3SubagentsOnly({ configFile, enabled: false }), {
        _tag: "unchanged",
      });
      assert.strictEqual(yield* read, original);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("removes its own entry after Hermes rewrites the file", () =>
    Effect.gen(function* () {
      // ruamel's spacing before the marker comment, next to a user entry.
      const { configFile, read } = yield* withConfig(
        "agent:\n  disabled_toolsets:\n  - web\n  - delegation  # managed by T3 Code (Use T3 Code subagents only)\n",
      );

      yield* writeHermesT3SubagentsOnly({ configFile, enabled: false });
      assert.strictEqual(yield* read, "agent:\n  disabled_toolsets:\n    - web\n");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves missing, unreadable, unparseable, empty and string-valued configs alone", () =>
    Effect.gen(function* () {
      const missing = yield* withConfig(null);
      yield* writeHermesT3SubagentsOnly({ configFile: missing.configFile, enabled: false });
      assert.isFalse(yield* missing.exists);

      const broken = yield* withConfig("agent: [unclosed\n");
      const brokenOutcome = yield* writeHermesT3SubagentsOnly({
        configFile: broken.configFile,
        enabled: true,
      });
      assert.strictEqual(brokenOutcome._tag, "parseFailed");
      assert.strictEqual(yield* broken.read, "agent: [unclosed\n");

      const unreadable = yield* withConfig("model:\n  default: gpt-6.1-sol\n");
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.chmod(unreadable.configFile, 0o000);
      const unreadableOutcome = yield* writeHermesT3SubagentsOnly({
        configFile: unreadable.configFile,
        enabled: true,
      });
      yield* fileSystem.chmod(unreadable.configFile, 0o600);
      assert.strictEqual(unreadableOutcome._tag, "readFailed");
      assert.strictEqual(yield* unreadable.read, "model:\n  default: gpt-6.1-sol\n");

      const emptyAgent = "# mine\nagent:\n  # max_turns: 80\n";
      const empty = yield* withConfig(emptyAgent);
      assert.deepStrictEqual(
        yield* writeHermesT3SubagentsOnly({ configFile: empty.configFile, enabled: true }),
        { _tag: "unsupported" },
      );
      assert.strictEqual(yield* empty.read, emptyAgent);

      const scalar = yield* withConfig("agent:\n  disabled_toolsets: web, memory\n");
      assert.deepStrictEqual(
        yield* writeHermesT3SubagentsOnly({ configFile: scalar.configFile, enabled: true }),
        { _tag: "unsupported" },
      );
      assert.strictEqual(yield* scalar.read, "agent:\n  disabled_toolsets: web, memory\n");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("makeHermesT3SubagentsSync", () => {
  it.effect("restores delegation once no running instance of a home wants it off", () =>
    Effect.gen(function* () {
      const original = "agent:\n  max_turns: 80\n";
      const shared = yield* withConfig(original);
      const own = yield* withConfig("agent:\n  disabled_toolsets:\n    - delegation\n");
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const userHome = yield* fs.makeTempDirectoryScoped();
      const hermes = (configFile: string, enabled: boolean, t3SubagentsOnly: boolean) => ({
        driver: ProviderDriverKind.make("hermes"),
        enabled,
        config: { homePath: path.dirname(configFile), t3SubagentsOnly },
      });
      const inVault = (enabled: boolean, name = "HERMES_HOME", reference = "hermes/home") => ({
        ...hermes(shared.configFile, enabled, true),
        config: { t3SubagentsOnly: true },
        environment: [
          {
            name,
            value: { provider: SecretProviderId.make("vault"), reference },
            sensitive: true,
          },
        ],
      });
      let running: { home: string; createdFrom: ReturnType<typeof inVault> } | undefined;
      const sync = makeHermesT3SubagentsSync(() => Effect.succeed(running));
      const sharedHome = path.dirname(shared.configFile);
      const apply = (
        instances: Record<string, ReturnType<typeof hermes> | ReturnType<typeof inVault>>,
      ) =>
        sync({
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: Object.fromEntries(
            Object.entries(instances).map(([id, instance]) => [
              ProviderInstanceId.make(id),
              instance,
            ]),
          ),
        }).pipe(
          Effect.provideService(HostProcess.Environment, { HOME: userHome }),
          Effect.provideService(HostProcess.HomeDirectory, userHome),
        );
      const on = hermes(shared.configFile, true, true);

      // An instance that is off shares the home and does not undo it.
      yield* apply({ work: on, spare: hermes(shared.configFile, false, false) });
      assert.include(yield* shared.read, "- delegation # managed by T3 Code");

      yield* apply({ work: hermes(shared.configFile, false, true) });
      assert.strictEqual(yield* shared.read, original);

      yield* apply({ work: on, mine: hermes(own.configFile, true, true) });
      assert.include(yield* shared.read, "- delegation # managed by T3 Code");
      yield* apply({});
      assert.strictEqual(yield* shared.read, original);
      // The user's own entry stays.
      assert.include(yield* own.read, "- delegation");

      const extra = yield* withConfig(original);
      running = { home: sharedHome, createdFrom: inVault(true) };
      yield* apply({ work: inVault(true), extra: hermes(extra.configFile, true, true) });
      assert.include(yield* shared.read, "- delegation # managed by T3 Code");
      // While the vault is locked its file stays as it is, and a removed account is still restored.
      running = undefined;
      yield* apply({ work: inVault(true), spare: hermes(shared.configFile, false, false) });
      assert.include(yield* shared.read, "- delegation # managed by T3 Code");
      assert.strictEqual(yield* extra.read, original);
      yield* apply({ work: inVault(false) });
      assert.strictEqual(yield* shared.read, original);

      // Settings name another secret while the old instance still runs, then its vault is locked.
      const other = inVault(true, "HERMES_HOME", "hermes/other");
      running = { home: sharedHome, createdFrom: inVault(true) };
      yield* apply({ work: inVault(true) });
      assert.include(yield* shared.read, "- delegation # managed by T3 Code");
      yield* apply({ work: other });
      running = undefined;
      yield* apply({ work: other });
      assert.strictEqual(yield* shared.read, original);
      // Nor is the server user's own home when HOME is the secret.
      yield* apply({ work: inVault(true, "HOME") });
      assert.isFalse(yield* fs.exists(path.join(userHome, ".hermes", "config.yaml")));

      running = { home: sharedHome, createdFrom: inVault(true, "hermes_home") };
      yield* apply({ work: inVault(true, "hermes_home") }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
      );
      assert.include(yield* shared.read, "- delegation # managed by T3 Code");
      assert.isFalse(yield* fs.exists(path.join(userHome, ".hermes", "config.yaml")));

      // The first sync creates this home below a symlink. The next one must still know it.
      const link = path.join(userHome, "link");
      yield* fs.symlink(yield* fs.makeTempDirectoryScoped(), link);
      const created = path.join(link, "new", "config.yaml");
      yield* apply({ work: hermes(created, true, true) });
      yield* apply({ work: hermes(created, true, true) });
      assert.include(yield* fs.readFileString(created), "- delegation # managed by T3 Code");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
