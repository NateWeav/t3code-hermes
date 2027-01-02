import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { makeHermesAuth } from "./HermesAuth.ts";

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  Layer.succeed(HostProcess.HomeDirectory, "/fake-home"),
);

// `hermes acp --setup` exits 0 when the user backs out of its picker.
it.effect("signs in only once Hermes reports a provider, whatever its setup exits with", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("hermes-work");
    const spawned: PtyAdapter.PtySpawnInput[] = [];
    let status = "unauthenticated";
    const controller = yield* makeHermesAuth({
      instanceId,
      binaryPath: process.execPath,
      environment: { PATH: "/tools", HERMES_HOME: "/accounts/work" },
      credentialKey: "hermes:home:/accounts/work",
      snapshot: {
        refresh: Effect.sync(() => ({ auth: { status } }) as ServerProvider),
      } as ProviderInstance["snapshot"],
      pty: {
        spawn: (input) =>
          Effect.sync(() => {
            spawned.push(input);
            return {
              pid: 1,
              write: () => {},
              resize: () => {},
              kill: () => {},
              onData: () => () => {},
              onExit: (callback) => {
                callback({ exitCode: 0, signal: null });
                return () => {};
              },
            };
          }),
      },
    });
    const settled = (flowId: string | null) =>
      controller.subscribe("owner").pipe(
        Stream.filter(
          (state: ProviderAuthState) =>
            state.flowId === flowId && ["failed", "succeeded"].includes(state.phase),
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );

    let sessionsStopped = false;
    const cancelledPicker = yield* controller.start(
      "owner",
      Effect.sync(() => {
        sessionsStopped = true;
      }),
      "hermes-setup",
    );
    assert.strictEqual((yield* settled(cancelledPicker.flowId)).phase, "failed");
    assert.isTrue(sessionsStopped);
    status = "authenticated";
    const signedIn = yield* controller.start("owner", Effect.void, "hermes-setup");
    assert.strictEqual((yield* settled(signedIn.flowId)).phase, "succeeded");

    assert.deepInclude(spawned[0], { args: ["acp", "--setup"], cwd: "/fake-home" });
    assert.deepInclude(spawned[0]?.env, { HERMES_HOME: "/accounts/work", TERM: "unknown" });
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);
