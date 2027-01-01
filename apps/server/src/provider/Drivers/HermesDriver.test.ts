import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import { ServerConfig } from "../../config.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { ServerSettingsService } from "../../serverSettings.ts";
import {
  NoOpProviderEventLoggers,
  ProviderEventLoggers,
} from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHostLive from "../ProviderHostLive.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import { HermesDriver } from "./HermesDriver.ts";

const makeTestLayer = (runBackgroundWork: boolean) => {
  const testDeps = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-hermes-driver-update-",
  }).pipe(
    Layer.provideMerge(IdAllocator.layer),
    Layer.provideMerge(McpProviderSessions.layer),
    Layer.provideMerge(ProviderLatestVersions.layer),
    Layer.provideMerge(ServerSettingsService.layerTest({ enableProviderUpdateChecks: false })),
    Layer.provideMerge(
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(runBackgroundWork),
      }),
    ),
    Layer.provideMerge(Layer.succeed(ProviderEventLoggers, NoOpProviderEventLoggers)),
    Layer.provideMerge(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Disabled Hermes must not make an HTTP request")),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return ProviderHostLive.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(testDeps),
  );
};

const noSpawner = ChildProcessSpawner.make(() =>
  Effect.die("Disabled Hermes must not spawn a process"),
);

// The `#!/bin/sh` stub and symlinked launcher below are POSIX-only.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";

/** Lay out `<root>/venv/bin/hermes` with a `~/.local/bin`-style launcher symlink, like the installer. */
const makeHermesInstall = Effect.fn("makeHermesInstall")(function* (input: {
  readonly gitCheckout: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hermes-driver-" });
  const checkoutRoot = path.join(tempDir, "hermes-agent");
  const venvBinary = path.join(checkoutRoot, "venv", "bin", "hermes");
  const launcher = path.join(tempDir, "bin", "hermes");
  yield* fs.makeDirectory(path.dirname(venvBinary), { recursive: true });
  yield* fs.makeDirectory(path.dirname(launcher), { recursive: true });
  yield* fs.writeFileString(venvBinary, "#!/bin/sh\n");
  yield* fs.chmod(venvBinary, 0o755);
  yield* fs.symlink(venvBinary, launcher);
  if (input.gitCheckout) {
    yield* fs.makeDirectory(path.join(checkoutRoot, ".git"));
  }
  return { tempDir, launcher };
});

// Records each ACP start, and is signed in once the credentials file exists.
const fakeHermesSource = (credentialsPath: string, startsPath: string) => `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv[2] !== "acp") process.exit(0);
fs.appendFileSync(${JSON.stringify(startsPath)}, "x");
const signedIn = fs.existsSync(${JSON.stringify(credentialsPath)});
const model = { modelId: "anthropic:claude-sonnet-5-6", name: "Claude Sonnet" };
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    const ids = signedIn ? ["anthropic", "hermes-setup"] : ["hermes-setup"];
    send({ id, result: {
      protocolVersion: 1,
      agentCapabilities: {},
      agentInfo: { name: "hermes-agent", version: "0.22.6" },
      authMethods: ids.map((id) => ({ id, name: id })),
    } });
  } else if (method === "session/new") {
    send({ id, result: {
      sessionId: "s",
      models: { currentModelId: model.modelId, availableModels: [model] },
    } });
    // The probe waits for this on a clock the test never advances.
    send({ method: "session/update", params: { sessionId: "s", update: {
      sessionUpdate: "available_commands_update",
      availableCommands: [{ name: "help", description: "Help" }],
    } } });
  } else send({ id, result: {} });
});
`;

it.layer(makeTestLayer(true))("Hermes health checks", (it) => {
  it.effect.skipIf(windowsHost)("backs off while signed out and still finds a sign-in", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-hermes-signed-out-" });
      const binaryPath = path.join(dir, "fake-hermes");
      const credentialsPath = path.join(dir, "credentials");
      const startsPath = path.join(dir, "starts");
      yield* fs.writeFileString(binaryPath, fakeHermesSource(credentialsPath, startsPath));
      yield* fs.chmod(binaryPath, 0o755);
      const { snapshot } = yield* HermesDriver.create({
        instanceId: ProviderInstanceId.make("hermes-signed-out"),
        displayName: undefined,
        enabled: true,
        environment: [{ name: "HERMES_HOME", value: dir, sensitive: false }],
        config: { ...HermesDriver.defaultConfig(), binaryPath },
      });
      // Each check is published twice, before and after enrichment, so a new one needs a new time.
      const next = (auth: string, since?: string) =>
        snapshot.streamChanges.pipe(
          Stream.filter((current) => current.auth.status === auth && current.checkedAt !== since),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
      const recheck = Effect.fnUntraced(function* (auth: string) {
        const rechecked = yield* next(auth, (yield* snapshot.getSnapshot).checkedAt);
        yield* TestClock.adjust("5 minutes");
        yield* Fiber.join(rechecked);
      });
      const starts = fs.readFileString(startsPath).pipe(Effect.map((marks) => marks.length));
      const expectSkippedInterval = Effect.fnUntraced(function* () {
        const before = yield* starts;
        yield* TestClock.adjust("5 minutes");
        // A manual check waits for a running interval check, so only its own start may be added.
        yield* snapshot.refresh;
        expect(yield* starts).toBe(before + 1);
      });

      const signedOut = yield* next("unauthenticated");
      // The startup check may have finished before this subscription.
      if ((yield* snapshot.getSnapshot).auth.status !== "unauthenticated")
        yield* Fiber.join(signedOut);
      yield* recheck("unauthenticated");
      yield* recheck("unauthenticated");
      yield* expectSkippedInterval();
      yield* expectSkippedInterval();
      // Those manual checks did not postpone the scheduled one.
      yield* recheck("unauthenticated");

      yield* TestClock.adjust("25 minutes");
      yield* fs.writeFileString(credentialsPath, "");
      yield* recheck("authenticated");
    }).pipe(Effect.scoped),
  );
});

it.layer(makeTestLayer(false))("HermesDriver", (it) => {
  it.effect.skipIf(windowsHost)("updates a git checkout through `hermes update`", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { tempDir, launcher } = yield* makeHermesInstall({ gitCheckout: true });
      const hermesHome = path.join(tempDir, "hermes-home");

      const instance = yield* HermesDriver.create({
        instanceId: ProviderInstanceId.make("hermes-update"),
        displayName: "Hermes test",
        enabled: false,
        environment: [{ name: "HERMES_HOME", value: hermesHome, sensitive: false }],
        config: { ...HermesDriver.defaultConfig(), binaryPath: launcher },
      });

      const capabilities = yield* instance.snapshot.resolveMaintenance();
      expect(capabilities.githubReleaseRepository).toBe("NousResearch/hermes-agent");
      expect(capabilities.update).toMatchObject({
        executable: launcher,
        args: ["update", "--yes"],
        lockKey: "hermes",
      });
      // `hermes update` migrates the config under HERMES_HOME, so it must target this instance's home.
      expect(capabilities.update?.env?.HERMES_HOME).toBe(hermesHome);
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawner),
      Effect.scoped,
    ),
  );

  it.effect.skipIf(windowsHost)("runs a `~` command and shares threads by home", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { tempDir, launcher } = yield* makeHermesInstall({ gitCheckout: true });
      const work = path.join(tempDir, "work");
      const linked = path.join(tempDir, "linked");
      yield* fs.makeDirectory(work);
      yield* fs.symlink(work, linked);
      const create = (instanceId: string, homePath: string, variable?: string, name?: string) =>
        HermesDriver.create({
          instanceId: ProviderInstanceId.make(instanceId),
          displayName: undefined,
          enabled: false,
          environment:
            variable === undefined
              ? []
              : [{ name: name ?? "HERMES_HOME", value: variable, sensitive: false }],
          config: { ...HermesDriver.defaultConfig(), binaryPath: "~/bin/hermes", homePath },
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, tempDir));

      const folder = yield* create("hermes-folder", "~/work", "/elsewhere");
      const { update } = yield* folder.snapshot.resolveMaintenance();
      expect(update?.executable).toBe(launcher);
      // The config folder wins over the variable.
      expect(update?.env?.HERMES_HOME).toBe(work);

      const variable = yield* create("hermes-variable", "", "~/linked");
      const { continuationKey } = folder.continuationIdentity;
      expect(variable.continuationIdentity.continuationKey).toBe(continuationKey);
      // An account can also be separated by the variable its default home is in.
      vi.stubEnv("HERMES_HOME", undefined);
      const separated = (name: string) =>
        Effect.all([
          create("hermes-first", "", path.join(tempDir, "one"), name),
          create("hermes-second", "", path.join(tempDir, "two"), name),
        ]).pipe(
          Effect.map((accounts) =>
            accounts.map((account) => account.continuationIdentity.continuationKey),
          ),
        );
      const [byHome, byLocalAppData] = yield* Effect.all([
        separated("HOME"),
        separated("LOCALAPPDATA").pipe(Effect.provideService(HostProcess.Platform, "win32")),
      ]).pipe(Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())));
      expect(new Set(byHome).size).toBe(2);
      expect(byLocalAppData).toEqual(
        ["one", "two"].map((folder) => `hermes:home:${path.join(tempDir, folder, "hermes")}`),
      );
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawner),
      Effect.scoped,
    ),
  );

  it.effect.skipIf(windowsHost)("stays manual-only for an install that is not a git checkout", () =>
    Effect.gen(function* () {
      const { launcher } = yield* makeHermesInstall({ gitCheckout: false });
      const instance = yield* HermesDriver.create({
        instanceId: ProviderInstanceId.make("hermes-packaged"),
        displayName: "Hermes test",
        enabled: false,
        environment: [],
        config: { ...HermesDriver.defaultConfig(), binaryPath: launcher },
      });

      const capabilities = yield* instance.snapshot.resolveMaintenance();
      expect(capabilities.update).toBeNull();
      // Still tracks releases so the settings card can say an update exists.
      expect(capabilities.githubReleaseRepository).toBe("NousResearch/hermes-agent");
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, noSpawner),
      Effect.scoped,
    ),
  );
});
