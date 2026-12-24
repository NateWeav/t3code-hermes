import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { PEER_LINK_USAGE_EXPORT_ROUTE } from "@t3tools/contracts/peerLink";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import { forkParked } from "../serverActivation.ts";
import {
  decodeUsageExport,
  encodeUsageMirrorMeta,
  listUsageMirrors,
  readUsageMirrorMeta,
  usageMirrorPaths,
} from "./usageMirrors.ts";

/** A machine that goes offline between two syncs keeps at most this much usage to itself. */
const SYNC_INTERVAL = Duration.minutes(15);
const STARTUP_DELAY = Duration.seconds(30);
/** A peer scans its whole history before it answers, which a first export does from disk. */
const EXPORT_TIMEOUT = Duration.minutes(2);
const SYNC_CONCURRENCY = 4;

/**
 * Keeps a copy of each linked environment's usage, so this server can report a machine's usage
 * while that machine is offline. The copy is refreshed whenever the machine answers.
 */
export class UsageMirrorSync extends Context.Service<
  UsageMirrorSync,
  {
    /** Refreshes the copy of every linked environment that answers; forgets unlinked ones. */
    readonly syncAll: Effect.Effect<void>;
  }
>()("t3-hermes/usage/UsageMirrorSync") {}

export const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = yield* HttpClient.HttpClient;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const context =
    yield* Effect.context<
      Effect.Services<ReturnType<typeof writeFileStringAtomically<never, never>>>
    >();

  const syncOne = Effect.fn("UsageMirrorSync.syncOne")(function* (environmentId: EnvironmentId) {
    const paths = yield* usageMirrorPaths(config.stateDir, environmentId);
    if (paths === null) return;
    const resolved = yield* links.resolve(environmentId);
    if (resolved.capabilities.linkUsageExport !== true) return;
    const previous = yield* readUsageMirrorMeta(paths.meta);
    // A tag only vouches for an export that is still on disk.
    const etag =
      Option.isSome(previous) && (yield* fileSystem.exists(paths.data))
        ? previous.value.etag
        : undefined;
    const response = yield* HttpClient.withScope(httpClient).execute(
      HttpClientRequest.get(`${resolved.url}${PEER_LINK_USAGE_EXPORT_ROUTE}`).pipe(
        HttpClientRequest.setHeaders({
          authorization: `Bearer ${resolved.token}`,
          ...(etag === undefined ? {} : { "if-none-match": etag }),
        }),
      ),
    );
    if (response.status !== 200 && response.status !== 304) {
      return yield* Effect.logWarning("A linked environment refused to share its usage", {
        environmentId,
        status: response.status,
      });
    }
    yield* links.recordOutcome(environmentId, { error: null });
    // A peer renews a link each time it is used, and says when it now ends.
    const renewed = Option.flatMap(
      Option.fromNullishOr(response.headers[McpInvocationContext.LINK_EXPIRES_AT_HEADER]),
      DateTime.make,
    );
    if (Option.isSome(renewed)) yield* links.recordExpiry(environmentId, renewed.value);

    let currentEtag = etag;
    if (response.status === 200) {
      const body = yield* response.text;
      if (Option.isNone(decodeUsageExport(body))) {
        return yield* Effect.logWarning("A linked environment's usage could not be read", {
          environmentId,
        });
      }
      yield* fileSystem.makeDirectory(paths.dir, { recursive: true });
      yield* writeFileStringAtomically({ filePath: paths.data, contents: body });
      currentEtag = response.headers["etag"];
    }
    yield* writeFileStringAtomically({
      filePath: paths.meta,
      contents: encodeUsageMirrorMeta({
        label: resolved.link.label,
        syncedAt: DateTime.formatIso(yield* DateTime.now),
        etag: currentEtag ?? "",
      }),
    });
  }, Effect.scoped);

  const forgetUnlinked = Effect.gen(function* () {
    for (const environmentId of yield* listUsageMirrors(config.stateDir)) {
      if (Option.isSome(yield* links.get(environmentId))) continue;
      const paths = yield* usageMirrorPaths(config.stateDir, environmentId);
      if (paths === null) continue;
      yield* fileSystem.remove(paths.meta, { force: true });
      yield* fileSystem.remove(paths.data, { force: true });
    }
  });

  const syncAll = Effect.gen(function* () {
    if (links.disabled !== undefined) return;
    yield* forgetUnlinked;
    yield* Effect.forEach(
      yield* links.names,
      ({ environmentId }) =>
        syncOne(environmentId).pipe(
          Effect.timeout(EXPORT_TIMEOUT),
          // A machine that is off is the case this exists for, so it is not worth a log line.
          Effect.catchIf(
            (error) => error._tag === "PeerLinkError" && error.reason === "unreachable",
            () => Effect.void,
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not copy a linked environment's usage", {
              environmentId,
              cause,
            }),
          ),
        ),
      { concurrency: SYNC_CONCURRENCY, discard: true },
    );
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not copy linked environments' usage", { cause }),
    ),
    Effect.provideContext(context),
    Effect.withSpan("UsageMirrorSync.syncAll"),
  );

  return UsageMirrorSync.of({ syncAll });
});

export const layer = Layer.effect(
  UsageMirrorSync,
  Effect.gen(function* () {
    const sync = yield* make;
    yield* forkParked(
      Effect.sleep(STARTUP_DELAY).pipe(
        Effect.andThen(sync.syncAll.pipe(Effect.repeat(Schedule.spaced(SYNC_INTERVAL)))),
      ),
    );
    return sync;
  }),
);
