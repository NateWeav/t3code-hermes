/**
 * Hermes sessions held to the MCP servers T3 Code attaches (the `acp-read-only-session` patch).
 * The gateway enforces it; `session/new` asks for it and the reply confirms it.
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";

import { locateHermesCheckout } from "./hermesPatches.ts";

const FIELD = "attachedToolsOnly";
/** The import the patch adds to `acp_adapter/gateway_server.py`. */
export const HERMES_READ_ONLY_SESSION_MARKER = "from acp_adapter.attached_tools import";

export const HERMES_READ_ONLY_SESSION_META = { hermes: { [FIELD]: true } };

/** Anything but Hermes's own confirmation means the session can write. */
export const isHermesSessionReadOnly = (meta: unknown): boolean =>
  Predicate.isObject(meta) && Predicate.isObject(meta.hermes) && meta.hermes[FIELD] === true;

/**
 * Whether this Hermes has the patch, without starting it. Clients offer Hermes for review guides on
 * this; a gateway still running older code is caught by the missing confirmation.
 */
export const hermesOffersReadOnlySessions = Effect.fn("hermesOffersReadOnlySessions")(
  function* (binaryPath: string, env: NodeJS.ProcessEnv) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const checkout = yield* locateHermesCheckout(binaryPath, env);
    if (checkout.availability !== "ready") return false;
    const adapter = yield* fileSystem.readFileString(
      path.join(checkout.checkoutRoot, "acp_adapter", "gateway_server.py"),
    );
    return adapter.includes(HERMES_READ_ONLY_SESSION_MARKER);
  },
  Effect.orElseSucceed(() => false),
);
