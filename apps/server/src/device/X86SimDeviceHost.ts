/**
 * iOS Simulators served by an x86Sim hub (https://github.com/x86sim/x86sim).
 * x86Sim implements Expo device hub's video and input routes natively on x86
 * Linux; T3 proxies those routes and uses x86Sim's own phone screenshot route.
 */
import {
  DeviceBootError,
  DeviceHostUnavailableError,
  DeviceOperationError,
  type DeviceHostSummary,
  type DevicePlatform,
  type DevicePlatformAvailability,
  type X86SimDeviceHostConfig,
} from "@t3tools/contracts/device";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import type { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { truncate } from "@t3tools/shared/String";

import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as DeviceHost from "./DeviceHost.ts";

const REQUEST_TIMEOUT = Duration.seconds(15);
// First-time arm64 translation on a cold x86Sim phone can take ~2.5 minutes.
const BOOT_TIMEOUT = Duration.minutes(4);
const BOOT_POLL_INTERVAL = Duration.millis(1_500);
const ATTACH_TIMEOUT = Duration.seconds(30);
const SHUTDOWN_TIMEOUT = Duration.seconds(45);
const SCREENSHOT_TIMEOUT = Duration.seconds(20);

const ANDROID_UNAVAILABLE: DevicePlatformAvailability = {
  platform: "android",
  available: false,
  reason: "x86Sim runs iOS simulators only.",
};

const HubDevice = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  platform: Schema.Literals(["ios", "android"]),
  booted: Schema.Boolean,
  physical: Schema.Boolean,
});

const HubDeviceList = Schema.Struct({
  simulators: Schema.Array(HubDevice),
  emulators: Schema.optional(Schema.Array(HubDevice)),
  errors: Schema.optional(
    Schema.Array(Schema.Struct({ message: Schema.String, error: Schema.optional(Schema.String) })),
  ),
});
const decodeHubDeviceList = Schema.decodeUnknownEffect(HubDeviceList);

const HubActionResult = Schema.Struct({
  ok: Schema.Boolean,
  id: Schema.optional(Schema.String),
  error: Schema.optional(Schema.String),
});
const decodeHubActionResult = Schema.decodeUnknownEffect(HubActionResult);

const HubMe = Schema.Struct({
  role: Schema.Literals(["control", "view"]),
  local: Schema.optional(Schema.Boolean),
  phone: Schema.optional(Schema.NullOr(Schema.String)),
  server: Schema.Struct({
    version: Schema.String,
  }),
});
const decodeHubMe = Schema.decodeUnknownEffect(HubMe);

const sameOrigin = (left: string, right: string) => {
  try {
    return new URL(left).origin === new URL(right).origin;
  } catch {
    return false;
  }
};

const withOptionalBearer =
  (token: string | undefined) => (request: HttpClientRequest.HttpClientRequest) =>
    token ? HttpClientRequest.bearerToken(request, token) : request;

/**
 * The saved token for `hubUrl`, or empty when none is saved. Only sent when the saved host still
 * targets the same origin, so an edited URL never receives an earlier host's token.
 */
export const resolveX86SimToken = Effect.fn("X86SimDeviceHost.resolveToken")(function* (
  secrets: SecretResolver.SecretResolver["Service"],
  hubUrl: string,
  saved: { readonly hubUrl: string; readonly token: SettingsSecretValue } | undefined,
) {
  if (saved?.token && sameOrigin(saved.hubUrl, hubUrl)) {
    return {
      token: yield* requireSettingsSecret(secrets, saved.token),
      source: "settings" as const,
    };
  }
  return { token: "", source: "none" as const };
});

/** What went wrong talking to an x86Sim hub, without exposing its raw response body. */
export const describeHubFailure = (
  cause: unknown,
  hubUrl: string,
  tokenOwner: string,
  hasToken: boolean,
) => {
  if (Cause.isTimeoutError(cause)) return `Could not reach the x86Sim hub at ${hubUrl}.`;
  if (!HttpClientError.isHttpClientError(cause))
    return `The x86Sim hub at ${hubUrl} sent an answer T3 could not read.`;
  if (cause.reason._tag === "StatusCodeError") {
    const status = cause.reason.response.status;
    if (status === 401 || status === 403) {
      return hasToken
        ? `The x86Sim hub refused the token for ${tokenOwner}.`
        : `The x86Sim hub at ${hubUrl} requires a token. Add a control token in Settings.`;
    }
    return `The x86Sim hub at ${hubUrl} answered HTTP ${status}.`;
  }
  return cause.reason._tag === "TransportError"
    ? `Could not reach the x86Sim hub at ${hubUrl}.`
    : `The x86Sim hub at ${hubUrl} sent an answer T3 could not read.`;
};

/** Checks reachability, hub version, and token role via GET /api/me. */
export const x86simStatus = Effect.fn("X86SimDeviceHost.status")(function* (
  hubUrl: string,
  token: string,
) {
  const http = yield* HttpClient.HttpClient;
  const origin = hubUrl.replace(/\/$/, "");
  const me = yield* http
    .execute(HttpClientRequest.get(`${origin}/api/me`).pipe(withOptionalBearer(token)))
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.json),
      Effect.flatMap(decodeHubMe),
      Effect.scoped,
      Effect.timeout(REQUEST_TIMEOUT),
    );
  return {
    version: me.server.version,
    role: me.role,
    local: me.local ?? false,
    phone: me.phone ?? null,
  };
});

export const make = Effect.fn("X86SimDeviceHost.make")(function* (
  config: X86SimDeviceHostConfig,
  /** This host as settings save it now, which may be newer than `config`. */
  savedConfig: Effect.Effect<X86SimDeviceHostConfig | undefined, ServerSettingsError>,
) {
  const http = yield* HttpClient.HttpClient;
  const secrets = yield* SecretResolver.SecretResolver;
  const nodePath = yield* HostProcess.ExecutablePath;
  const hostId = config.id;
  const hubOrigin = config.hubUrl.replace(/\/$/, "");
  let platforms: ReadonlyArray<DevicePlatformAvailability> = [ANDROID_UNAVAILABLE];
  let ready: DeviceHost.DeviceHostReady | null = null;

  const unavailable = (reason: string, cause?: unknown) =>
    new DeviceHostUnavailableError({
      hostId,
      hostLabel: config.label,
      reason,
      ...(cause === undefined ? {} : { cause }),
    });

  // Read on each use so a rotated or unlocked secret applies without rebuilding the host.
  const currentToken = savedConfig.pipe(
    Effect.flatMap((saved) => resolveX86SimToken(secrets, config.hubUrl, saved)),
    Effect.mapError((error) => unavailable(error.message, error)),
    Effect.map((resolved) => resolved.token),
  );

  const postJson = (
    token: string,
    route: string,
    body: Readonly<Record<string, unknown>>,
    timeout: Duration.Input = REQUEST_TIMEOUT,
  ) =>
    http
      .execute(
        HttpClientRequest.post(`${hubOrigin}${route}`).pipe(
          withOptionalBearer(token),
          // x86Sim requires X-X86sim on tokenless POSTs (loopback / tailnet owner CSRF protection).
          token ? (request) => request : HttpClientRequest.setHeader("x-x86sim", "1"),
          HttpClientRequest.bodyJsonUnsafe(body),
        ),
      )
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.json),
        Effect.flatMap(decodeHubActionResult),
        Effect.scoped,
        Effect.timeout(timeout),
      );

  const operationError = (operation: string) => (cause: unknown) =>
    new DeviceOperationError({
      operation,
      reason:
        HttpClientError.isHttpClientError(cause) && cause.reason._tag === "StatusCodeError"
          ? "hub_rejected"
          : "request_failed",
      cause,
    });

  const loadDevices = Effect.fn("X86SimDeviceHost.loadDevices")(
    function* () {
      const token = yield* currentToken;
      const listed = yield* http
        .execute(HttpClientRequest.get(`${hubOrigin}/api/devices`).pipe(withOptionalBearer(token)))
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap((response) => response.json),
          Effect.flatMap(decodeHubDeviceList),
          Effect.scoped,
          Effect.timeout(REQUEST_TIMEOUT),
          Effect.mapError((cause) =>
            unavailable(describeHubFailure(cause, hubOrigin, config.label, token !== ""), cause),
          ),
        );
      const devices: ReadonlyArray<DeviceHost.HostDevice> = listed.simulators
        .filter((device) => device.platform === "ios")
        .map((device) => ({
          id: device.id,
          name: device.name,
          version: device.version,
          platform: "ios" as const,
          booted: device.booted,
          physical: device.physical,
        }));
      const detail =
        listed.errors
          ?.map((error) =>
            truncate(error.error ? `${error.message} ${error.error}` : error.message, 1_997),
          )
          .filter(Boolean)
          .join("\n") || undefined;
      platforms = [{ platform: "ios", available: true }, ANDROID_UNAVAILABLE];
      return { devices, detail };
    },
    Effect.tapError((error) =>
      Effect.sync(() => {
        platforms = [
          { platform: "ios", available: false, reason: error.reason },
          ANDROID_UNAVAILABLE,
        ];
      }),
    ),
  );

  const attachStream = Effect.fn("X86SimDeviceHost.attachStream")(function* (
    token: string,
    udid: string,
  ) {
    const result = yield* postJson(
      token,
      "/vendor/serve-sim/grid/api/start",
      { udid },
      ATTACH_TIMEOUT,
    ).pipe(Effect.mapError(operationError("attach stream")));
    if (!result.ok) {
      return yield* new DeviceOperationError({
        operation: "attach stream",
        reason: "hub_rejected",
        cause: result,
      });
    }
  });

  // POST /api/devices/boot starts an x86Sim phone asynchronously, while /vendor/serve-sim/grid/api/start
  // returns { ok: false } until the phone's stream is ready. Poll grid/api/start until ok.
  const waitForStreamReady = Effect.fn("X86SimDeviceHost.waitForStreamReady")(function* (
    token: string,
    udid: string,
    deadlineMs: number,
  ) {
    while (true) {
      const started = yield* postJson(
        token,
        "/vendor/serve-sim/grid/api/start",
        { udid },
        ATTACH_TIMEOUT,
      ).pipe(Effect.option);
      if (started._tag === "Some" && started.value.ok) return;
      if ((yield* Clock.currentTimeMillis) >= deadlineMs) {
        const message = `The x86Sim hub at ${hubOrigin} did not finish booting the simulator within ${Duration.toMinutes(BOOT_TIMEOUT)} minutes.`;
        return yield* new DeviceBootError({
          hostId,
          deviceId: udid,
          reason: "timeout",
          diagnostics: message,
          cause: new Error(message),
        });
      }
      yield* Effect.sleep(BOOT_POLL_INTERVAL);
    }
  });

  const devices: DeviceHost.DeviceOperations = {
    list: loadDevices().pipe(Effect.mapError(operationError("list"))),
    boot: Effect.fn("X86SimDeviceHost.boot")(function* (device) {
      const token = yield* currentToken;
      const deadlineMs = (yield* Clock.currentTimeMillis) + Duration.toMillis(BOOT_TIMEOUT);
      const result = yield* postJson(
        token,
        "/api/devices/boot",
        { platform: "ios", id: device.id },
        BOOT_TIMEOUT,
      ).pipe(
        Effect.catchIf(Cause.isTimeoutError, (cause) =>
          Effect.fail(
            new DeviceBootError({
              hostId,
              deviceId: device.id,
              reason: "timeout",
              diagnostics: `The x86Sim hub at ${hubOrigin} did not finish booting the simulator within ${Duration.toMinutes(BOOT_TIMEOUT)} minutes.`,
              cause,
            }),
          ),
        ),
        Effect.mapError((cause) =>
          cause._tag === "DeviceBootError"
            ? cause
            : new DeviceBootError({
                hostId,
                deviceId: device.id,
                reason: "launch_failed",
                diagnostics: truncate(
                  describeHubFailure(cause, hubOrigin, config.label, token !== ""),
                  1_997,
                ),
                cause,
              }),
        ),
      );
      if (!result.ok) {
        const diagnostics = result.error?.trim();
        return yield* new DeviceBootError({
          hostId,
          deviceId: device.id,
          reason:
            diagnostics && /insufficient.*(?:disk|space)|no space left/i.test(diagnostics)
              ? "disk_space"
              : diagnostics && /timed? out|timeout/i.test(diagnostics)
                ? "timeout"
                : "launch_failed",
          ...(diagnostics ? { diagnostics: truncate(diagnostics, 1_997) } : {}),
          cause: result,
        });
      }
      const bootedId = result.id ?? device.id;
      yield* waitForStreamReady(token, bootedId, deadlineMs);
      return bootedId;
    }),
    attach: Effect.fn("X86SimDeviceHost.attach")(function* (device) {
      // Checking /api/devices works for both control and view-only tokens when the phone is running.
      const listed = yield* loadDevices().pipe(Effect.mapError(operationError("attach stream")));
      if (listed.devices.some((candidate) => candidate.id === device.id && candidate.booted))
        return;
      const token = yield* currentToken.pipe(Effect.mapError(operationError("attach stream")));
      yield* attachStream(token, device.id);
    }),
    shutdown: Effect.fn("X86SimDeviceHost.shutdown")(function* (device) {
      const token = yield* currentToken.pipe(Effect.mapError(operationError("shutdown")));
      const result = yield* postJson(
        token,
        "/api/devices/shutdown",
        { platform: "ios", id: device.id },
        SHUTDOWN_TIMEOUT,
      ).pipe(Effect.mapError(operationError("shutdown")));
      if (result.ok) return;
      const latest = yield* loadDevices().pipe(Effect.option);
      if (
        latest._tag === "Some" &&
        latest.value.devices.find((candidate) => candidate.id === device.id)?.booted === false
      ) {
        yield* Effect.logInfo("x86Sim device was already shut down", { deviceId: device.id });
        return;
      }
      return yield* new DeviceOperationError({
        operation: "shutdown",
        reason: "hub_rejected",
        cause: result,
      });
    }),
    screenshot: Effect.fn("X86SimDeviceHost.screenshot")(
      function* (device) {
        const token = yield* currentToken;
        return yield* http
          .execute(
            HttpClientRequest.get(
              `${hubOrigin}/api/phones/${encodeURIComponent(device.name)}/screenshot.png`,
            ).pipe(withOptionalBearer(token)),
          )
          .pipe(
            Effect.flatMap(HttpClientResponse.filterStatusOk),
            Effect.flatMap((response) => response.arrayBuffer),
            Effect.map((buffer) => new Uint8Array(buffer)),
            Effect.scoped,
            Effect.timeout(SCREENSHOT_TIMEOUT),
          );
      },
      Effect.mapError(operationError("screenshot")),
    ),
    fixedIdPlatforms: ["ios"],
  };

  /**
   * x86Sim serves serve-sim's AVCC/MJPEG streams and input socket at the same paths.
   * Routing via `upstream` resolves the current token on every request so rotations take effect live.
   */
  const upstream: NonNullable<DeviceHost.DeviceHostReady["upstream"]> = (hubPath, search) =>
    currentToken.pipe(
      Effect.map((token): DeviceHost.HubUpstream => {
        const query = search.size > 0 ? `?${search.toString()}` : "";
        return {
          url: `${hubOrigin}${hubPath}${query}`,
          headers: token ? { authorization: `Bearer ${token}` } : {},
          protocols: [],
        };
      }),
      Effect.catch((error) =>
        Effect.logWarning("Could not resolve x86Sim token for proxied request", {
          hostId,
          error,
        }).pipe(Effect.as(null)),
      ),
    );

  const ensureReady: DeviceHost.DeviceHost["Service"]["ensureReady"] = () =>
    Effect.sync(() => {
      if (ready) return ready;
      ready = {
        nodePath,
        hub: { origin: hubOrigin },
        devices,
        upstream,
        run: () =>
          Effect.succeed({
            stdout: "",
            stderr: "x86Sim devices cannot run host commands.",
            code: 127,
          }),
        helpers: { serveSimAxSettings: null, serveSimCli: null },
      };
      return ready;
    });

  const platformAvailability = (platform: DevicePlatform) =>
    platform === "android"
      ? Effect.succeed(ANDROID_UNAVAILABLE)
      : loadDevices().pipe(
          Effect.ignore,
          Effect.map(
            (): DevicePlatformAvailability =>
              platforms.find((candidate) => candidate.platform === "ios") ?? {
                platform: "ios",
                available: false,
              },
          ),
        );

  const summary: Effect.Effect<DeviceHostSummary> = Effect.sync(() => ({
    id: hostId,
    label: config.label,
    kind: "x86sim" as const,
    platforms,
    hubInstalled: true,
    agentDeviceInstalled: false,
  }));

  return DeviceHost.DeviceHost.of({
    id: hostId,
    label: config.label,
    summary,
    platformAvailability,
    ensureReady,
    ensureAgentReady: Effect.fn("X86SimDeviceHost.ensureAgentReady")(function* (onPhase) {
      return { ...(yield* ensureReady(onPhase)), agentDevice: null };
    }),
    current: Effect.sync(() => ready),
    stopAgent: Effect.void,
    stop: Effect.void,
  });
});
