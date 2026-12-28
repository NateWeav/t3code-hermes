import { describe, expect, it } from "@effect/vitest";
import type { X86SimDeviceHostConfig } from "@t3tools/contracts/device";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as X86SimDeviceHost from "./X86SimDeviceHost.ts";

const HUB = "http://127.0.0.1:7380";
const UDID = "B99C5BC7-2638-57FC-91F6-BDC7D566441A";
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const config = (overrides: Partial<X86SimDeviceHostConfig> = {}): X86SimDeviceHostConfig => ({
  kind: "x86sim",
  id: "linux-host",
  label: "Linux x86Sim",
  hubUrl: `${HUB}/`,
  token: "control-token",
  ...overrides,
});

const fakeHub = (
  options: {
    readonly requiredToken?: string | null;
    readonly role?: "control" | "view";
    readonly initialBooted?: boolean;
    readonly gridStartReadyAfterCalls?: number;
    readonly shutdownOk?: boolean;
  } = {},
) => {
  const requiredToken =
    options.requiredToken === undefined ? "control-token" : options.requiredToken;
  const role = options.role ?? "control";
  let booted = options.initialBooted ?? false;
  let gridStartCalls = 0;
  const requests: Array<{
    readonly line: string;
    readonly auth: string | undefined;
    readonly csrf: string | undefined;
  }> = [];

  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      const url = new URL(request.url);
      requests.push({
        line: `${request.method} ${url.pathname}${url.search}`,
        auth: request.headers.authorization,
        csrf: request.headers["x-x86sim"],
      });
      const json = (body: unknown, status = 200) =>
        HttpClientResponse.fromWeb(request, Response.json(body, { status }));
      if (requiredToken !== null && request.headers.authorization !== `Bearer ${requiredToken}`) {
        return json({ error: "a token is needed" }, 401);
      }
      if (
        request.method === "POST" &&
        !request.headers.authorization &&
        request.headers["x-x86sim"] !== "1"
      ) {
        return json({ error: "missing X-X86sim header" }, 403);
      }
      if (url.pathname === "/api/me") {
        return json({
          role,
          local: requiredToken === null,
          phone: null,
          server: { version: "0.22.1" },
        });
      }
      if (url.pathname === "/api/devices") {
        return json({
          simulators: [
            {
              id: UDID,
              name: "t3trial",
              version: "iOS 27.2",
              platform: "ios",
              booted,
              physical: false,
            },
          ],
          emulators: [],
          errors: [],
        });
      }
      if (url.pathname === "/api/devices/boot") {
        if (role === "view") return json({ ok: false, error: "this link can only watch" });
        booted = true;
        return json({ ok: true, id: UDID });
      }
      if (url.pathname === "/api/devices/shutdown") {
        if (options.shutdownOk === false) {
          return json({ ok: false, error: "not running" });
        }
        booted = false;
        return json({ ok: true, id: UDID });
      }
      if (url.pathname === "/vendor/serve-sim/grid/api/start") {
        if (role === "view") return json({ ok: false, error: "this link can only watch" });
        gridStartCalls++;
        const ready =
          options.gridStartReadyAfterCalls !== undefined
            ? gridStartCalls >= options.gridStartReadyAfterCalls
            : booted;
        return ready
          ? json({ ok: true, id: UDID })
          : json({ ok: false, error: `${UDID} is not running` });
      }
      if (url.pathname === "/api/phones/t3trial/screenshot.png") {
        return HttpClientResponse.fromWeb(
          request,
          new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } }),
        );
      }
      return json({ error: "not found" }, 404);
    }),
  );

  return { http, requests, setBooted: (next: boolean) => void (booted = next) };
};

const makeSecretResolver = (values: Record<string, string> = {}) =>
  Layer.succeed(SecretResolver.SecretResolver, {
    read: (references) =>
      Effect.succeed(references.map((reference) => values[reference.reference])),
    invalidate: () => Effect.void,
    label: (provider) => Effect.succeed(provider),
  });

const baseLayer = (http: HttpClient.HttpClient) =>
  Layer.mergeAll(
    Layer.succeed(HttpClient.HttpClient, http),
    makeSecretResolver(),
    Layer.succeed(HostProcess.ExecutablePath, "/usr/bin/node"),
  );

describe("X86SimDeviceHost", () => {
  it.effect("lists, boots, screenshots, shuts down, and proxies with live token rotation", () =>
    Effect.gen(function* () {
      const hub = fakeHub();
      let saved = config();
      const host = yield* X86SimDeviceHost.make(
        saved,
        Effect.sync(() => saved),
      ).pipe(Effect.provide(baseLayer(hub.http)));

      const ready = yield* host.ensureReady(() => Effect.void);
      const listed = yield* ready.devices.list;
      expect(listed.devices).toEqual([
        {
          id: UDID,
          name: "t3trial",
          version: "iOS 27.2",
          platform: "ios",
          booted: false,
          physical: false,
        },
      ]);

      const bootedId = yield* ready.devices.boot(listed.devices[0]!);
      expect(bootedId).toBe(UDID);
      expect(hub.requests.map((r) => r.line)).toContain("POST /api/devices/boot");
      expect(hub.requests.map((r) => r.line)).toContain("POST /vendor/serve-sim/grid/api/start");

      const shot = yield* ready.devices.screenshot(listed.devices[0]!);
      expect(shot).toEqual(PNG_BYTES);
      expect(hub.requests.map((r) => r.line)).toContain("GET /api/phones/t3trial/screenshot.png");

      const routed = yield* ready.upstream!(
        `/vendor/serve-sim/helper/${UDID}/stream.avcc`,
        new URLSearchParams("fps=30"),
      );
      expect(routed).toEqual({
        url: `${HUB}/vendor/serve-sim/helper/${UDID}/stream.avcc?fps=30`,
        headers: { authorization: "Bearer control-token" },
        protocols: [],
      });

      // Rotating the saved token updates proxied requests without rebuilding the host.
      saved = config({ token: "rotated-token" });
      const rotated = yield* ready.upstream!(
        "/vendor/serve-sim/helper/ws",
        new URLSearchParams(`device=${UDID}`),
      );
      expect(rotated?.headers).toEqual({ authorization: "Bearer rotated-token" });

      // Changing the saved host's origin never forwards the old host's token.
      saved = config({ hubUrl: "https://other.test:7380", token: "other-token" });
      const moved = yield* ready.upstream!(
        "/vendor/serve-sim/helper/ws",
        new URLSearchParams(`device=${UDID}`),
      );
      expect(moved?.headers).toEqual({});

      saved = config();
      yield* ready.devices.shutdown({ id: UDID, platform: "ios" });
      expect(hub.requests.map((r) => r.line)).toContain("POST /api/devices/shutdown");
    }),
  );

  it.effect("attaches running devices via /api/devices so view-only tokens can watch", () =>
    Effect.gen(function* () {
      const hub = fakeHub({ role: "view", initialBooted: true });
      const saved = config();
      const host = yield* X86SimDeviceHost.make(saved, Effect.succeed(saved)).pipe(
        Effect.provide(baseLayer(hub.http)),
      );

      const ready = yield* host.ensureReady(() => Effect.void);
      const { devices } = yield* ready.devices.list;
      yield* ready.devices.attach(devices[0]!);
      expect(hub.requests.map((r) => r.line)).not.toContain(
        "POST /vendor/serve-sim/grid/api/start",
      );
    }),
  );

  it.effect("works without a token on loopback hubs and reports status via /api/me", () =>
    Effect.gen(function* () {
      const hub = fakeHub({ requiredToken: null });
      const saved = config({ token: "" });
      const host = yield* X86SimDeviceHost.make(saved, Effect.succeed(saved)).pipe(
        Effect.provide(baseLayer(hub.http)),
      );

      const ready = yield* host.ensureReady(() => Effect.void);
      const { devices } = yield* ready.devices.list;
      expect(devices).toHaveLength(1);
      expect(hub.requests[0]?.auth).toBeUndefined();

      yield* ready.devices.boot(devices[0]!);
      expect(hub.requests.find((request) => request.line === "POST /api/devices/boot")?.csrf).toBe(
        "1",
      );

      const status = yield* X86SimDeviceHost.x86simStatus(HUB, "").pipe(
        Effect.provide(baseLayer(hub.http)),
      );
      expect(status).toEqual({ version: "0.22.1", role: "control", local: true, phone: null });
    }),
  );

  it.effect("waits for grid/api/start readiness after an asynchronous boot", () =>
    Effect.gen(function* () {
      const hub = fakeHub({ gridStartReadyAfterCalls: 2 });
      const saved = config();
      const host = yield* X86SimDeviceHost.make(saved, Effect.succeed(saved)).pipe(
        Effect.provide(baseLayer(hub.http)),
      );

      const ready = yield* host.ensureReady(() => Effect.void);
      const { devices } = yield* ready.devices.list;
      const bootFiber = yield* Effect.forkChild(ready.devices.boot(devices[0]!));
      yield* TestClock.adjust(Duration.seconds(2));
      const bootedId = yield* Fiber.join(bootFiber);
      expect(bootedId).toBe(UDID);
      expect(
        hub.requests.filter((request) => request.line === "POST /vendor/serve-sim/grid/api/start"),
      ).toHaveLength(2);
    }),
  );

  it.effect("treats shutdown of an already-stopped device as success", () =>
    Effect.gen(function* () {
      const hub = fakeHub({ initialBooted: false, shutdownOk: false });
      const saved = config();
      const host = yield* X86SimDeviceHost.make(saved, Effect.succeed(saved)).pipe(
        Effect.provide(baseLayer(hub.http)),
      );

      const ready = yield* host.ensureReady(() => Effect.void);
      yield* ready.devices.shutdown({ id: UDID, platform: "ios" });
    }),
  );
});
