// @effect-diagnostics nodeBuiltinImport:off - zlib has no Effect counterpart.
import * as NodeUtil from "node:util";
import * as NodeZlib from "node:zlib";

import { PEER_LINK_USAGE_EXPORT_ROUTE } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerResponse } from "effect/http";

import * as UsageService from "../usage/UsageService.ts";
import { admitLinkSession, refusal, withLinkExpiry } from "./linkThreadHttp.ts";

const encodeExport = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const gzip = NodeUtil.promisify(NodeZlib.gzip);

/**
 * This environment's own usage records, for an environment linked to it to keep and report while
 * this one is offline. Every access level may read, as each can already read the threads the
 * usage came from. The tag lets a caller that holds the current export skip the body, which
 * is megabytes of repetitive JSON and so travels compressed.
 */
export const layer = HttpRouter.add(
  "GET",
  PEER_LINK_USAGE_EXPORT_ROUTE,
  Effect.gen(function* () {
    const admitted = yield* admitLinkSession;
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    const usage = yield* UsageService.UsageService;
    const digest = yield* Digest.Digest;
    const exported = yield* usage.readExport.pipe(
      Effect.flatMap(encodeExport),
      Effect.flatMap((body) =>
        digest
          .digest(Digest.sha256, new TextEncoder().encode(body))
          .pipe(Effect.map((hash) => ({ body, etag: `"${Hex.encode(hash)}"` }))),
      ),
      Effect.option,
    );
    if (exported._tag === "None") return refusal(500, "usage_read_failed");
    const { body, etag } = exported.value;
    const headers = { "cache-control": "no-store", etag };
    if (admitted.request.headers["if-none-match"] === etag) {
      return withLinkExpiry(
        HttpServerResponse.empty({ status: 304, headers }),
        admitted.linkExpiresAt,
      );
    }
    const compress = admitted.request.headers["accept-encoding"]?.includes("gzip") === true;
    return withLinkExpiry(
      compress
        ? HttpServerResponse.uint8Array(yield* Effect.promise(() => gzip(body)), {
            contentType: "application/json",
            headers: { ...headers, "content-encoding": "gzip" },
          })
        : HttpServerResponse.text(body, { contentType: "application/json", headers }),
      admitted.linkExpiresAt,
    );
  }),
);
