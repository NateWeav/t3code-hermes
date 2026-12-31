import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";

import * as CheckoutReader from "../mcp/CheckoutReader.ts";

/** Stdout carries the protocol, so nothing may log to it. */
export const runCheckoutReaderCli = (cwd: string) =>
  CheckoutReader.layer(cwd).pipe(
    Layer.provide(Logger.layer([])),
    Layer.provide(NodeServices.layer),
    Layer.launch,
    NodeRuntime.runMain({ disableErrorReporting: true }),
  );
