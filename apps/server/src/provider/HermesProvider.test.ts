import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { AgentScope } from "@t3tools/shared/AgentScope";
import { HermesSettings } from "@t3tools/contracts/settings";

import { HERMES_BUILT_IN_SLASH_COMMANDS, makeHermesAcpRuntime } from "./acp/HermesAcpSupport.ts";
import {
  buildInitialHermesProviderSnapshot,
  checkHermesProviderStatus,
  shouldRefreshHermesProviderOnInterval,
} from "./HermesProvider.ts";

const decodeHermesSettings = Schema.decodeSync(HermesSettings);
const encodeJsonString = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

/**
 * A stand-in for `hermes` that speaks just enough ACP to finish the probe handshake, including the
 * `available_commands_update` Hermes sends after `session/new`. Any other command hangs, as
 * `hermes --version` does while Hermes runs its synchronous update check.
 */
const writeFakeHermesAcpBinary = Effect.fn("writeFakeHermesAcpBinary")(function* (options: {
  readonly prefix: string;
  readonly availableModels: ReadonlyArray<{
    readonly modelId: string;
    readonly name: string;
    readonly _meta?: unknown;
  }>;
  readonly availableCommands?: ReadonlyArray<{
    readonly name: string;
    readonly description: string;
    readonly input?: { readonly hint: string };
  }>;
  readonly authMethodIds?: ReadonlyArray<string>;
  /** The model Hermes's config names; the first listed one when absent. */
  readonly currentModelId?: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: options.prefix });
  const hermesPath = path.join(dir, "hermes");
  const script = `#!/usr/bin/env node
const models = ${encodeJsonString(options.availableModels)};
const commands = ${encodeJsonString(options.availableCommands ?? null)};
const authMethods = ${encodeJsonString(options.authMethodIds?.map((id) => ({ id, name: id })) ?? [])};
const currentModelId = ${encodeJsonString(options.currentModelId ?? options.availableModels[0]?.modelId ?? null)};
if (process.argv[2] !== "acp") setInterval(() => {}, 60_000);
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
let buffer = "";
if (process.argv[2] === "acp") process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    const request = JSON.parse(line);
    if (request.id === undefined) continue;
    if (request.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
          agentInfo: { name: "hermes-agent", version: "0.22.6" },
          authMethods,
        },
      });
    } else if (request.method === "authenticate") {
      send({ jsonrpc: "2.0", id: request.id, result: {} });
    } else if (request.method === "session/new") {
      send({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          sessionId: "fake-session",
          models:
            models.length > 0
              ? { currentModelId, availableModels: models }
              : undefined,
        },
      });
      if (commands) {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "fake-session",
            update: { sessionUpdate: "available_commands_update", availableCommands: commands },
          },
        });
      }
    } else {
      send({ jsonrpc: "2.0", id: request.id, result: {} });
    }
  }
});
`;
  yield* fs.writeFileString(hermesPath, script);
  yield* fs.chmod(hermesPath, 0o755);
  return hermesPath;
});

describe("buildInitialHermesProviderSnapshot", () => {
  it.effect("returns a disabled snapshot by default", () =>
    Effect.gen(function* () {
      const snapshot = yield* buildInitialHermesProviderSnapshot(decodeHermesSettings({}));
      expect(snapshot.enabled).toBe(false);
      expect(snapshot.status).toBe("disabled");
      expect(snapshot.reportsContextWindow).toBe(true);
      expect(snapshot.installed).toBe(false);
      expect(snapshot.message).toContain("disabled");
    }),
  );

  it.effect("returns a pending snapshot once enabled", () =>
    Effect.gen(function* () {
      const snapshot = yield* buildInitialHermesProviderSnapshot(
        decodeHermesSettings({ enabled: true }),
      );
      expect(snapshot.enabled).toBe(true);
      expect(snapshot.installed).toBe(true);
      expect(snapshot.status).toBe("warning");
      expect(snapshot.version).toBeNull();
      expect(snapshot.message).toContain("Checking Hermes");
    }),
  );
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "checkHermesProviderStatus",
  (it) => {
    it.effect("reports the binary as missing when the binary path does not resolve", () =>
      Effect.gen(function* () {
        const snapshot = yield* checkHermesProviderStatus(
          decodeHermesSettings({
            enabled: true,
            binaryPath: "/definitely/not/installed/hermes-binary",
          }),
        );
        expect(snapshot.enabled).toBe(true);
        expect(snapshot.installed).toBe(false);
        expect(snapshot.status).toBe("error");
        expect(snapshot.message).toContain("not installed");
      }),
    );

    it.effect("reports ACP startup failure without leaking CLI stderr when Hermes exits", () =>
      Effect.gen(function* () {
        const secretStderr = "broken hermes install: secret-token-value";
        const snapshot = yield* Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-hermes-broken-" });
            const hermesPath = path.join(dir, "hermes");
            yield* fs.writeFileString(
              hermesPath,
              ["#!/bin/sh", `printf "%s\\n" "${secretStderr}" >&2`, "exit 2", ""].join("\n"),
            );
            yield* fs.chmod(hermesPath, 0o755);

            return yield* checkHermesProviderStatus(
              decodeHermesSettings({ enabled: true, binaryPath: hermesPath }),
            );
          }),
        );

        expect(snapshot.installed).toBe(true);
        expect(snapshot.status).toBe("error");
        expect(snapshot.models).toEqual([]);
        expect(snapshot.message).toContain("ACP startup failed");
        expect(shouldRefreshHermesProviderOnInterval(snapshot)).toBe(true);
        expect(snapshot.message).not.toContain(secretStderr);
      }),
    );
  },
);

// it.live: these spawn a real child process and the probe's bounded wait for
// Hermes's command advertisement uses the clock. Under it.effect's TestClock
// that timer freezes and the probe never returns.
it.live("reports the default model and the accounts Hermes has set up", () =>
  Effect.gen(function* () {
    const snapshot = yield* Effect.scoped(
      Effect.gen(function* () {
        const hermesPath = yield* writeFakeHermesAcpBinary({
          prefix: "t3code-hermes-auth-",
          availableModels: [
            { modelId: "openrouter:anthropic/claude-opus-4", name: "Claude Opus 4" },
            { modelId: "anthropic:claude-sonnet-4", name: "Claude Sonnet 4" },
            { modelId: "custom:my-proxy:gpt-5", name: "GPT-5" },
          ],
          currentModelId: "custom:my-proxy:gpt-5",
        });
        return yield* checkHermesProviderStatus(
          decodeHermesSettings({ enabled: true, binaryPath: hermesPath }),
        );
      }),
    );

    expect(snapshot.status).toBe("ready");
    expect(snapshot.version).toBe("0.22.6");
    expect(snapshot.reportsContextWindow).toBe(true);
    expect(snapshot.auth.status).toBe("authenticated");
    // Derived from model slug prefixes, never from ~/.hermes/.env.
    expect(snapshot.auth.label).toBe("Anthropic, my-proxy, OpenRouter");
    expect(shouldRefreshHermesProviderOnInterval(snapshot)).toBe(false);
    expect(snapshot.models.map((model) => [model.slug, model.isDefault === true])).toEqual([
      ["openrouter:anthropic/claude-opus-4", false],
      ["anthropic:claude-sonnet-4", false],
      ["custom:my-proxy:gpt-5", true],
    ]);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live("does not let a lazy mise shim install Hermes during a status check", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const { installed, snapshot } = yield* Effect.scoped(
      Effect.gen(function* () {
        const hermesPath = yield* writeFakeHermesAcpBinary({
          prefix: "t3code-hermes-mise-",
          availableModels: [{ modelId: "anthropic/claude-opus-4", name: "Claude Opus 4" }],
        });
        const installMarker = path.join(path.dirname(hermesPath), "installed");
        const shimPath = path.join(path.dirname(hermesPath), "hermes-shim");
        // A `lazy = true` mise shim downloads and installs the tool unless MISE_OFFLINE is set.
        yield* fs.writeFileString(
          shimPath,
          [
            `#!/bin/sh`,
            `case "$MISE_OFFLINE" in 1|true) ;; *) touch "${installMarker}" ;; esac`,
            `exec "${hermesPath}" "$@"`,
          ].join("\n"),
        );
        yield* fs.chmod(shimPath, 0o755);
        const { MISE_OFFLINE: _, ...environment } = process.env;
        const snapshot = yield* checkHermesProviderStatus(
          decodeHermesSettings({ enabled: true, binaryPath: shimPath }),
          environment,
        );
        return { snapshot, installed: yield* fs.exists(installMarker) };
      }),
    );

    expect(snapshot.status).toBe("ready");
    expect(installed, "the Hermes status probe let mise install Hermes").toBe(false);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live("offers fast mode only on the models Hermes marked for it", () =>
  Effect.gen(function* () {
    const snapshot = yield* Effect.scoped(
      Effect.gen(function* () {
        const hermesPath = yield* writeFakeHermesAcpBinary({
          prefix: "t3code-hermes-fast-",
          availableModels: [
            {
              modelId: "custom:proxy:gpt-5.5",
              name: "gpt-5.5",
              _meta: { hermes: { fastMode: true } },
            },
            { modelId: "custom:proxy:glm-5.1", name: "glm-5.1" },
          ],
        });
        return yield* checkHermesProviderStatus(
          decodeHermesSettings({ enabled: true, binaryPath: hermesPath }),
        );
      }),
    );

    const fastModeIds = (slug: string) =>
      snapshot.models
        .find((model) => model.slug === slug)
        ?.capabilities?.optionDescriptors?.filter((descriptor) => descriptor.type === "boolean")
        .map((descriptor) => descriptor.id);
    expect(fastModeIds("custom:proxy:gpt-5.5")).toEqual(["fastMode"]);
    expect(fastModeIds("custom:proxy:glm-5.1")).toEqual([]);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

// Hermes always offers `hermes-setup`, and lists the model its config names without credentials.
it.live.each([
  { label: "no models", models: [], authMethodIds: ["hermes-setup"], signedIn: false },
  { label: "no models or methods", models: [], authMethodIds: [], signedIn: false },
  {
    label: "only the configured model",
    models: ["auto:anthropic/claude-opus-4.6"],
    authMethodIds: ["hermes-setup"],
    signedIn: false,
  },
  {
    label: "a configured model with credentials",
    models: ["custom:local:qwen"],
    authMethodIds: ["custom", "hermes-setup"],
    signedIn: true,
  },
  {
    label: "credentials whose model list is unavailable",
    models: [],
    authMethodIds: ["openai-codex", "hermes-setup"],
    signedIn: true,
  },
  {
    label: "another provider's models",
    models: ["auto:anthropic/claude-opus-4.6", "openrouter:openai/gpt-5"],
    authMethodIds: ["hermes-setup"],
    signedIn: true,
  },
])("tells whether Hermes has credentials from $label", ({ models, authMethodIds, signedIn }) =>
  Effect.gen(function* () {
    const snapshot = yield* Effect.scoped(
      Effect.gen(function* () {
        const hermesPath = yield* writeFakeHermesAcpBinary({
          prefix: "t3code-hermes-noauth-",
          availableModels: models.map((modelId) => ({ modelId, name: modelId })),
          authMethodIds,
        });
        return yield* checkHermesProviderStatus(
          decodeHermesSettings({ enabled: true, binaryPath: hermesPath }),
        );
      }),
    );

    expect(snapshot.installed).toBe(true);
    expect(snapshot.status).toBe(!signedIn ? "error" : models.length > 0 ? "ready" : "warning");
    expect(snapshot.auth.status).toBe(signedIn ? "authenticated" : "unauthenticated");
    expect(snapshot.models).toHaveLength(signedIn ? models.length : 0);
    if (!signedIn) expect(snapshot.message).toContain("hermes model");
    // Credentials added in a terminal have to show up without a manual refresh.
    expect(shouldRefreshHermesProviderOnInterval(snapshot)).toBe(!signedIn || models.length === 0);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live("seeds the built-in slash commands when Hermes advertises none", () =>
  Effect.gen(function* () {
    const snapshot = yield* Effect.scoped(
      Effect.gen(function* () {
        const hermesPath = yield* writeFakeHermesAcpBinary({
          prefix: "t3code-hermes-seed-",
          availableModels: [{ modelId: "anthropic/claude-opus-4", name: "Claude Opus 4" }],
        });
        return yield* checkHermesProviderStatus(
          decodeHermesSettings({ enabled: true, binaryPath: hermesPath }),
        );
      }),
    );

    // `compact` leads so the composer offers T3 Code's manual compaction.
    expect(snapshot.slashCommands.map((command) => command.name)).toEqual([
      "compact",
      ...HERMES_BUILT_IN_SLASH_COMMANDS.map((command) => command.name),
    ]);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.live("replaces the seed with the commands Hermes advertises", () =>
  Effect.gen(function* () {
    const snapshot = yield* Effect.scoped(
      Effect.gen(function* () {
        const hermesPath = yield* writeFakeHermesAcpBinary({
          prefix: "t3code-hermes-dynamic-",
          availableModels: [{ modelId: "anthropic/claude-opus-4", name: "Claude Opus 4" }],
          availableCommands: [
            { name: "compress", description: "Compress conversation context" },
            { name: "brand-new", description: "A command the seed does not know about" },
          ],
        });
        return yield* checkHermesProviderStatus(
          decodeHermesSettings({ enabled: true, binaryPath: hermesPath }),
          process.env,
          // Generous so this asserts on the advertisement arriving, not on
          // beating the production deadline under parallel test load.
          { commandAdvertisementTimeoutMs: 30_000 },
        );
      }),
    );

    expect(snapshot.slashCommands.map((command) => command.name)).toEqual([
      "compact",
      "compress",
      "brand-new",
    ]);
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

const makeColdHermesSpawner = Effect.fn("makeColdHermesSpawner")(function* (stage: string) {
  const reached = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
  const output = yield* Queue.unbounded<Uint8Array>();
  const encoder = new TextEncoder();
  const decode = Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Struct({ id: Schema.Number, method: Schema.String })),
  );
  let gatewayRunning = false;
  const send = (message: unknown) =>
    Queue.offer(output, encoder.encode(encodeJsonString(message) + "\n"));
  const stdin = Sink.forEach((chunk: Uint8Array) =>
    Effect.gen(function* () {
      for (const line of new TextDecoder().decode(chunk).trim().split("\n")) {
        const request = yield* decode(line).pipe(Effect.orDie);
        if (request.method === "session/new") gatewayRunning = true;
        if (request.method === stage) {
          yield* Deferred.succeed(reached, undefined);
          yield* Deferred.await(release);
        }
        yield* send({
          jsonrpc: "2.0",
          id: request.id,
          result:
            request.method === "initialize"
              ? { protocolVersion: 1, agentCapabilities: {} }
              : request.method === "session/new"
                ? {
                    sessionId: "cold-session",
                    models: {
                      currentModelId: "openai/gpt-5",
                      availableModels: [{ modelId: "openai/gpt-5", name: "GPT-5" }],
                    },
                  }
                : {},
        });
        if (request.method === "session/new") {
          yield* send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "cold-session",
              update: {
                sessionUpdate: "available_commands_update",
                availableCommands: [{ name: "help", description: "Help" }],
              },
            },
          });
        }
      }
    }),
  );
  const child = ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Deferred.await(exited),
    exitStatus: Effect.map(Deferred.await(exited), (code) => ({ _tag: "Exited", code })),
    isRunning: Deferred.isDone(exited).pipe(Effect.map((done) => !done)),
    kill: () => Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0)).pipe(Effect.asVoid),
    unref: Effect.succeed(Effect.void),
    stdin,
    stdout: Stream.fromQueue(output),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
  const spawner = ChildProcessSpawner.make(() =>
    Effect.acquireRelease(Effect.succeed(child), (handle) => handle.kill().pipe(Effect.orDie)),
  );
  return {
    reached,
    release,
    spawner,
    child,
    isGatewayRunning: () => gatewayRunning,
    agentScope: {
      ...AgentScope.defaultValue(),
      wrap: ({ command, args }: { command: string; args: ReadonlyArray<string> }) =>
        Effect.succeed({ command, args, unit: "t3code-acp-cold.scope" }),
      stop: () =>
        Effect.sync(() => {
          gatewayRunning = false;
        }),
    },
  };
});

it.effect.each(["initialize", "session/new"])(
  "keeps a cold %s alive through a configured readiness timeout",
  (stage) =>
    Effect.gen(function* () {
      const fake = yield* makeColdHermesSpawner(stage);
      const checking = yield* checkHermesProviderStatus(
        decodeHermesSettings({ enabled: true, binaryPath: "/fake/hermes" }),
        { ...process.env, T3CODE_HERMES_PROBE_TIMEOUT_MS: "180000" },
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner),
        Effect.provideService(AgentScope, fake.agentScope),
        Effect.forkChild,
      );
      yield* Deferred.await(fake.reached);
      // Past the 120 s default, inside the configured readiness timeout.
      yield* TestClock.adjust("150 seconds");
      expect(checking.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(fake.release, undefined);
      const snapshot = yield* Fiber.join(checking);
      expect(snapshot.status).toBe("ready");
      // This fake's `initialize` names no `agentInfo`; an unknown version must not cost readiness.
      expect(snapshot.version).toBeNull();
      expect(snapshot.models.map((model) => model.slug)).toContain("openai/gpt-5");
      expect(fake.isGatewayRunning()).toBe(true);
      expect(yield* fake.child.isRunning).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("a Hermes session waits out a cold initialize past the shared ACP startup bound", () =>
  Effect.gen(function* () {
    const fake = yield* makeColdHermesSpawner("initialize");
    const starting = yield* Effect.gen(function* () {
      const acp = yield* makeHermesAcpRuntime({
        hermesSettings: { binaryPath: "/fake/hermes" },
        childProcessSpawner: fake.spawner,
        cwd: process.cwd(),
        clientInfo: { name: "t3-code", version: "0.0.0" },
      });
      return yield* acp.start();
    }).pipe(Effect.provideService(AgentScope, fake.agentScope), Effect.forkChild);
    yield* Deferred.await(fake.reached);
    // Past upstream's 90 s ACP startup bound, inside Hermes's 120 s readiness timeout.
    yield* TestClock.adjust("100 seconds");
    expect(starting.pollUnsafe()).toBeUndefined();
    yield* Deferred.succeed(fake.release, undefined);
    const started = yield* Fiber.join(starting);
    expect(started.sessionId).toBe("cold-session");
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect.each(["initialize", "session/new"])(
  "reports the timed-out %s stage without claiming the installed CLI is unavailable",
  (stage) =>
    Effect.gen(function* () {
      const fake = yield* makeColdHermesSpawner(stage);
      const checking = yield* checkHermesProviderStatus(
        decodeHermesSettings({ enabled: true, binaryPath: "/fake/hermes" }),
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner),
        Effect.provideService(AgentScope, fake.agentScope),
        Effect.forkChild,
      );
      yield* Deferred.await(fake.reached);
      yield* TestClock.adjust("120 seconds");
      const snapshot = yield* Fiber.join(checking);
      expect(snapshot.installed).toBe(true);
      expect(snapshot.status).toBe("warning");
      expect(snapshot.auth.status).toBe("unknown");
      expect(snapshot.message).toContain(`during ${stage}`);
      expect(snapshot.models).toEqual([]);
      expect(yield* fake.child.isRunning).toBe(false);
      expect(fake.isGatewayRunning()).toBe(stage === "session/new");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);
