import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderAuthFlow from "@t3tools/provider-core/server/providerAuthFlow";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

export const makeHermesAuth = Effect.fn("HermesAuth.make")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly credentialKey: string;
  readonly pty: PtyAdapter.PtyAdapter["Service"];
  readonly snapshot: ProviderInstance["snapshot"];
}) {
  const { instanceId, environment, snapshot } = options;
  const cwd = yield* HostProcess.HomeDirectory;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const failure = (operation: string, detail: string) =>
    new ProviderSetupError({ instanceId, operation, detail });
  return yield* ProviderAuthFlow.make({
    instanceId,
    credentialBinding: { owner: "provider", key: options.credentialKey },
    methods: Effect.succeed([
      {
        id: "hermes-setup",
        name: "Configure Hermes provider",
        type: "terminal",
        description: null,
      },
    ]),
    authenticate: Effect.fn("HermesAuth.authenticate")(function* (_, context) {
      const shell = yield* resolveCommandPath(options.binaryPath, { env: environment }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      if (!shell) return yield* failure("start", "Install Hermes before signing in.");
      yield* ProviderAuthFlow.runAuthTerminal(
        instanceId,
        options.pty,
        {
          shell,
          args: ["acp", "--setup"],
          cwd,
          env: { ...environment, TERM: "unknown", PROMPT_TOOLKIT_NO_CPR: "1" },
          // Without terminfo Hermes offers numbered choices, usable by line-oriented mobile clients.
          term: "unknown",
          cols: 80,
          rows: 24,
        },
        context,
        () => "Hermes setup did not finish successfully.",
      ).pipe(
        Effect.scoped,
        // Setup can save a login and still be cancelled or fail, so old sessions stop either way.
        Effect.ensuring(Effect.ignore(context.credentialsChanged)),
      );
      yield* context.verifying;
      // Leaving the picker without choosing a provider also exits successfully.
      if ((yield* snapshot.refresh).auth.status !== "authenticated")
        return yield* failure("verify", "Hermes did not report a signed-in provider. Try again.");
    }),
    logout: Effect.fail(failure("logout", "Manage your model provider credentials in Hermes.")),
  });
});
