// oxlint-disable effecttsgo/node-builtin-import -- the suite reads the copies the service
// wrote, outside its Effect FileSystem.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { PEER_LINK_USAGE_EXPORT_ROUTE } from "@t3tools/contracts/peerLink";
import type { UsageExport } from "@t3tools/contracts/usage";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as LinkUsageHttp from "../peer/linkUsageHttp.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../peer/PeerLinks.testkit.ts";
import * as UsageMirrorSync from "./UsageMirrorSync.ts";
import * as UsageService from "./UsageService.ts";

const hub = descriptorOf("environment-hub", "Hub");
const desktop = descriptorOf("environment-desktop", "Desktop", { linkUsageExport: true });

const exportOf = (outputTokens: number): UsageExport => ({
  version: 1,
  sources: [
    {
      fingerprint: {
        hostId: "desktop",
        provider: "claude",
        resolvedHomePath: "/home/me/.claude/projects",
        volumeId: "1:2",
      },
      files: [
        [
          {
            timestampMs: Date.parse("2026-08-01T10:00:00Z"),
            model: "claude-fable-5",
            sessionId: "session-1",
            totals: {
              uncachedInputTokens: 10,
              cachedInputTokens: 0,
              cacheCreationTokens: 0,
              outputTokens,
              reasoningTokens: 0,
            },
            reportedCostUsd: null,
            speed: "standard",
            dedupeKey: "msg_1:req_1",
          },
        ],
      ],
    },
  ],
});

/** The desktop, serving whatever `usage` holds to its links. */
const serveDesktop = Effect.gen(function* () {
  const usage = yield* Ref.make(exportOf(5));
  const peer = yield* servePeer(desktop, Layer.empty, LinkUsageHttp.layer).pipe(
    Effect.provide(Layer.mock(UsageService.UsageService)({ readExport: Ref.get(usage) })),
  );
  return { ...peer, usage };
});

/** The hub, holding the link and a state directory for its copies. */
const makeHub = Effect.gen(function* () {
  const linking = yield* layerLinkingEnvironment(hub).pipe(Layer.build);
  const answered = yield* Ref.make<ReadonlyArray<number>>([]);
  const context = yield* Layer.build(
    Layer.effect(UsageMirrorSync.UsageMirrorSync, UsageMirrorSync.make).pipe(
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-usage-mirror-" })),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(
        Layer.effect(
          HttpClient.HttpClient,
          Effect.map(
            HttpClient.HttpClient,
            HttpClient.tap((response) =>
              response.request.url.endsWith(PEER_LINK_USAGE_EXPORT_ROUTE)
                ? Ref.update(answered, (statuses) => [...statuses, response.status])
                : Effect.void,
            ),
          ),
        ).pipe(Layer.provide(FetchHttpClient.layer)),
      ),
      Layer.provide(NodeServices.layer),
    ),
  );
  const { stateDir } = Context.get(context, ServerConfig.ServerConfig);
  const file = (name: string) =>
    Effect.promise(() =>
      NodeFSP.readFile(NodePath.join(stateDir, "usage-mirrors", name), "utf8").then(
        (raw) => JSON.parse(raw) as unknown,
        () => null,
      ),
    );
  return {
    links: Context.get(linking, PeerLinks.PeerLinks),
    sync: Context.get(context, UsageMirrorSync.UsageMirrorSync),
    /** The status of each answer to a usage request. */
    answered: Ref.get(answered),
    copy: file("environment-desktop.json"),
    meta: file("environment-desktop.meta.json"),
  };
});

it.effect("keeps a copy of a linked environment's usage and skips an unchanged export", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveDesktop;
      const a = yield* makeHub;
      yield* linkTo(a.links, b, "read-only");

      yield* a.sync.syncAll;
      expect(yield* a.copy).toEqual(exportOf(5));
      expect(yield* a.meta).toMatchObject({
        label: "Desktop",
        syncedAt: "1970-01-01T00:00:00.000Z",
      });

      // An export the hub already holds is confirmed, not sent again.
      yield* TestClock.adjust("15 minutes");
      yield* a.sync.syncAll;
      expect(yield* a.answered).toEqual([200, 304]);
      expect(yield* a.copy).toEqual(exportOf(5));
      expect(yield* a.meta).toMatchObject({ syncedAt: "1970-01-01T00:15:00.000Z" });

      yield* Ref.set(b.usage, exportOf(9));
      yield* a.sync.syncAll;
      expect(yield* a.answered).toEqual([200, 304, 200]);
      expect(yield* a.copy).toEqual(exportOf(9));
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps the copy while the machine is off and forgets it once unlinked", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveDesktop;
      const a = yield* makeHub;
      yield* linkTo(a.links, b);
      yield* a.sync.syncAll;

      // Its address now answers as another machine, as nothing would while it is off.
      yield* Ref.set(b.descriptor, descriptorOf("environment-other", "Other"));
      yield* a.sync.syncAll;
      expect(yield* a.copy).toEqual(exportOf(5));
      expect(yield* a.answered).toEqual([200]);

      yield* a.links.unlink(desktop.environmentId);
      yield* a.sync.syncAll;
      expect(yield* a.copy).toBeNull();
      expect(yield* a.meta).toBeNull();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("serves usage only to a link's own session", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveDesktop;
      const http = yield* HttpClient.HttpClient;
      const status = (headers: Record<string, string>) =>
        http
          .execute(
            HttpClientRequest.get(`${b.url}${PEER_LINK_USAGE_EXPORT_ROUTE}`).pipe(
              HttpClientRequest.setHeaders(headers),
            ),
          )
          .pipe(Effect.map((response) => response.status));
      expect(yield* status({})).toBe(401);
      expect(yield* status({ origin: "https://example.com" })).toBe(403);
    }),
  ).pipe(Effect.provide(Layer.merge(NodeHttpServer.layerTest, FetchHttpClient.layer))),
);
