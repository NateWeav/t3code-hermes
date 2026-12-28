/**
 * Keeps one `hermes acp` booted ahead of the next session, which binds its own cwd, MCP servers and
 * callbacks. Only the approval bypass (`HERMES_YOLO_MODE`) is fixed at launch.
 */
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type * as EffectAcpErrors from "effect-acp/errors";

import { HERMES_UPDATE_LOCK_KEY } from "../../hermes/hermesPatches.ts";
import { providerUpdateLock } from "../providerMaintenanceCommandCoordinator.ts";

type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];

/**
 * Who a spare would serve: a client in the `foreground` gets one booted, a client only `connected`
 * keeps the one there is for a while, and with `none` it goes.
 */
export type HermesSpareDemand = "foreground" | "connected" | "none";

/** An idle viewer holds 100 MB or more, so a client that stays in the background gives it up. */
const BACKGROUND_TIMEOUT = "30 minutes";
/** Long enough for a page reload or a dropped connection to come back to the same spare. */
const DISCONNECTED_TIMEOUT = "1 minute";

export interface HermesSpareRuntimes {
  /**
   * The spare if it launched with `bypass`, bound to `binding` and closed with the caller's scope,
   * or undefined when none is ready. Either way a spare launched with `nextBypass` boots next.
   */
  readonly adopt: (input: {
    readonly bypass: boolean;
    readonly nextBypass: boolean;
    readonly binding: AcpSessionRuntime.AcpSessionRuntimeBinding;
  }) => Effect.Effect<Runtime | undefined, never, Scope.Scope>;
}

interface Spare {
  readonly bypass: boolean;
  readonly runtime: Runtime;
  readonly scope: Scope.Closeable;
  readonly launchedAt: number;
}

const pools = new Set<Effect.Effect<void>>();

/**
 * Stops every spare in this process and boots its replacement once the update lock is free. Whoever
 * holds that lock to change Hermes or its gateway runs this, so no spare outlives the change.
 */
export const replaceHermesSpares = Effect.suspend(() =>
  Effect.forEach([...pools], (replace) => replace, { concurrency: "unbounded", discard: true }),
);

export const make = Effect.fn("HermesSpareRuntime.make")(function* (options: {
  /** Spawns `hermes acp` with or without the bypass in the given scope, sending it nothing. */
  readonly launch: (
    bypass: boolean,
  ) => Effect.Effect<Runtime, EffectAcpErrors.AcpError, Scope.Scope>;
  readonly initialBypass: boolean;
  readonly demand: Stream.Stream<HermesSpareDemand>;
  /** Whether Hermes changed on disk since a process launched, so that process runs old code. */
  readonly changedSince: (launchedAt: number) => Effect.Effect<boolean>;
}) {
  const poolScope = yield* Effect.scope;
  const updateLock = providerUpdateLock(HERMES_UPDATE_LOCK_KEY);
  // Guards `spare` and `closed`. Taken after `updateLock`, never while waiting for it.
  const permit = yield* Semaphore.make(1);
  let spare: Spare | undefined;
  let closed = false;
  let demand: HermesSpareDemand = "none";
  let nextBypass = options.initialBypass;

  const detach = Effect.sync(() => {
    const current = spare;
    spare = undefined;
    return current;
  });
  const stop = (current: Spare | undefined) =>
    current === undefined ? Effect.void : Scope.close(current.scope, Exit.void);
  const drop = permit.withPermit(Effect.uninterruptible(detach.pipe(Effect.flatMap(stop))));

  // Under the update lock, so a spare never boots from a checkout an update or patch is rewriting.
  const replenish = Effect.fn("HermesSpareRuntime.replenish")(
    function* () {
      yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (closed || demand !== "foreground" || spare?.bypass === nextBypass) return;
          yield* stop(yield* detach);
          const bypass = nextBypass;
          const scope = yield* Scope.make();
          const launchedAt = yield* Clock.currentTimeMillis;
          const launched = yield* Effect.exit(
            restore(options.launch(bypass).pipe(Scope.provide(scope))),
          );
          if (Exit.isFailure(launched)) {
            yield* Scope.close(scope, launched);
            yield* Effect.logDebug("Hermes spare runtime did not launch.", {
              cause: launched.cause,
            });
            return;
          }
          spare = { bypass, runtime: launched.value, scope, launchedAt };
        }),
      );
    },
    (effect) => updateLock.withPermit(permit.withPermit(effect)),
  );

  const replace = drop.pipe(
    Effect.andThen(replenish().pipe(Effect.forkIn(poolScope))),
    Effect.asVoid,
  );
  pools.add(replace);
  yield* Effect.addFinalizer(() =>
    permit.withPermit(
      Effect.suspend(() => {
        closed = true;
        pools.delete(replace);
        return detach.pipe(Effect.flatMap(stop));
      }),
    ),
  );
  yield* options.demand.pipe(
    Stream.changes,
    Stream.tap((next) =>
      Effect.sync(() => {
        demand = next;
      }),
    ),
    Stream.switchMap((next) =>
      Stream.fromEffect(
        next === "foreground"
          ? replenish()
          : Effect.sleep(next === "connected" ? BACKGROUND_TIMEOUT : DISCONNECTED_TIMEOUT).pipe(
              Effect.andThen(drop),
            ),
      ),
    ),
    Stream.runDrain,
    Effect.forkIn(poolScope),
  );

  const adopt = Effect.fn("HermesSpareRuntime.adopt")(function* (
    input: Parameters<HermesSpareRuntimes["adopt"]>[0],
  ) {
    const adopter = yield* Effect.scope;
    const adopted = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const current = yield* permit.withPermit(
          Effect.suspend(() => (spare?.bypass === input.bypass ? detach : Effect.undefined)),
        );
        if (current === undefined) return undefined;
        const bound =
          current.runtime.bind === undefined || (yield* options.changedSince(current.launchedAt))
            ? undefined
            : yield* Effect.exit(current.runtime.bind(input.binding));
        if (bound === undefined || Exit.isFailure(bound)) {
          // It exited while idle, or Hermes changed under it; the session launches its own.
          yield* stop(current);
          return undefined;
        }
        yield* Scope.addFinalizer(adopter, stop(current));
        return current.runtime;
      }).pipe(
        // An update can hold the lock for minutes, so a session then launches its own instead.
        updateLock.withPermitsIfAvailable(1),
        Effect.map(Option.getOrUndefined),
      ),
    );
    nextBypass = input.nextBypass;
    yield* replenish().pipe(Effect.forkIn(poolScope));
    return adopted;
  });

  return { adopt } satisfies HermesSpareRuntimes;
});
