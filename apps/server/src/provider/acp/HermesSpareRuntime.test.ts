import { assert, it } from "@effect/vitest";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as EffectAcpErrors from "effect-acp/errors";
import { describe } from "vite-plus/test";

import { HERMES_UPDATE_LOCK_KEY } from "../../hermes/hermesPatches.ts";
import { providerUpdateLock } from "../providerMaintenanceCommandCoordinator.ts";
import * as HermesSpareRuntime from "./HermesSpareRuntime.ts";

interface Launched {
  readonly bypass: boolean;
  readonly runtime: AcpSessionRuntime.AcpSessionRuntime["Service"];
  readonly bindings: Array<AcpSessionRuntime.AcpSessionRuntimeBinding>;
  readonly stopped: Deferred.Deferred<void>;
}

const binding = (cwd: string): AcpSessionRuntime.AcpSessionRuntimeBinding => ({
  cwd,
  clientInfo: { name: "t3-code", version: "0.0.0" },
});

/** A pool whose launches arrive on `launches`; `exited` makes every spare refuse its binding. */
const makePool = (options: { readonly exited?: boolean; readonly changed?: () => boolean } = {}) =>
  Effect.gen(function* () {
    const launches = yield* Queue.unbounded<Launched>();
    const demand = yield* Queue.unbounded<HermesSpareRuntime.HermesSpareDemand>();
    const poolScope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(poolScope, Exit.void));
    const pool = yield* HermesSpareRuntime.make({
      launch: (bypass) =>
        Effect.gen(function* () {
          const stopped = yield* Deferred.make<void>();
          yield* Effect.addFinalizer(() => Deferred.succeed(stopped, undefined));
          const bindings: Array<AcpSessionRuntime.AcpSessionRuntimeBinding> = [];
          const runtime = {
            bind: (next: AcpSessionRuntime.AcpSessionRuntimeBinding) =>
              options.exited === true
                ? Effect.fail(new EffectAcpErrors.AcpProcessExitedError({ code: 1 }))
                : Effect.sync(() => {
                    bindings.push(next);
                  }),
          } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
          yield* Queue.offer(launches, { bypass, runtime, bindings, stopped });
          return runtime;
        }),
      initialBypass: true,
      demand: Stream.fromQueue(demand),
      changedSince: () => Effect.sync(() => options.changed?.() === true),
    }).pipe(Scope.provide(poolScope));
    const adopt = (bypass: boolean, nextBypass = bypass) =>
      pool.adopt({ bypass, nextBypass, binding: binding("/work/thread") });
    return { adopt, launches, demand, poolScope };
  });

describe("HermesSpareRuntime", () => {
  it.effect("hands its spare to the next session of that launch and boots another", () =>
    Effect.gen(function* () {
      const { adopt, launches, demand, poolScope } = yield* makePool();
      yield* Queue.offer(demand, "foreground");
      const first = yield* Queue.take(launches);
      const session = yield* Scope.make();

      assert.strictEqual(yield* adopt(true).pipe(Scope.provide(session)), first.runtime);
      assert.deepStrictEqual(first.bindings, [binding("/work/thread")]);
      const next = yield* Queue.take(launches);
      assert.isTrue(next.bypass);
      yield* Scope.close(session, Exit.void);
      assert.isTrue(yield* Deferred.isDone(first.stopped));
      assert.isFalse(yield* Deferred.isDone(next.stopped));
      yield* Scope.close(poolScope, Exit.void);
      assert.isTrue(yield* Deferred.isDone(next.stopped));
    }).pipe(Effect.scoped),
  );

  it.effect("never hands a session a spare launched with the other bypass", () =>
    Effect.gen(function* () {
      const { adopt, launches, demand } = yield* makePool();
      yield* Queue.offer(demand, "foreground");
      const first = yield* Queue.take(launches);

      // A Full access thread in Plan launches without the bypass; the spare waits for the next one.
      assert.isUndefined(yield* adopt(false, true).pipe(Effect.scoped));
      assert.isFalse(yield* Deferred.isDone(first.stopped));

      assert.isUndefined(yield* adopt(false).pipe(Effect.scoped));
      assert.deepStrictEqual(first.bindings, []);
      const next = yield* Queue.take(launches);
      assert.isFalse(next.bypass);
      assert.isTrue(yield* Deferred.isDone(first.stopped));
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { name: "exited while idle", options: { exited: true } },
    { name: "runs code Hermes has since replaced", options: { changed: () => true } },
  ])("replaces a spare that $name", ({ options }) =>
    Effect.gen(function* () {
      const { adopt, launches, demand } = yield* makePool(options);
      yield* Queue.offer(demand, "foreground");
      const first = yield* Queue.take(launches);

      assert.isUndefined(yield* adopt(true).pipe(Effect.scoped));
      assert.isTrue(yield* Deferred.isDone(first.stopped));
      yield* Queue.take(launches);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a spare only while a client could use it", () =>
    Effect.gen(function* () {
      const { adopt, launches, demand } = yield* makePool();
      yield* Queue.offer(demand, "none");
      // A session no client is watching, such as a scheduled task, leaves nothing running behind it.
      assert.isUndefined(yield* adopt(true).pipe(Effect.scoped));

      yield* Queue.offer(demand, "foreground");
      const first = yield* Queue.take(launches);
      yield* TestClock.adjust("2 hours");
      assert.isFalse(yield* Deferred.isDone(first.stopped));

      yield* Queue.offer(demand, "connected");
      yield* TestClock.adjust("29 minutes");
      assert.isFalse(yield* Deferred.isDone(first.stopped));
      yield* TestClock.adjust("1 minute");
      yield* Deferred.await(first.stopped);

      yield* Queue.offer(demand, "foreground");
      const second = yield* Queue.take(launches);
      yield* Queue.offer(demand, "none");
      yield* TestClock.adjust("1 minute");
      yield* Deferred.await(second.stopped);
      assert.strictEqual(yield* Queue.size(launches), 0);
    }).pipe(Effect.scoped),
  );

  it.effect("gives up its spare for an update and boots the next one once the update ends", () =>
    Effect.gen(function* () {
      const { adopt, launches, demand } = yield* makePool();
      yield* Queue.offer(demand, "foreground");
      const first = yield* Queue.take(launches);

      yield* providerUpdateLock(HERMES_UPDATE_LOCK_KEY).withPermit(
        Effect.gen(function* () {
          // The update can start before it reaches the spare.
          assert.isUndefined(yield* adopt(true).pipe(Effect.scoped));
          yield* HermesSpareRuntime.replaceHermesSpares;
          assert.isTrue(yield* Deferred.isDone(first.stopped));
          yield* TestClock.adjust("1 minute");
          assert.strictEqual(yield* Queue.size(launches), 0);
        }),
      );
      yield* Queue.take(launches);
    }).pipe(Effect.scoped),
  );
});
