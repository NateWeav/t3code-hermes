import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { HermesSettings } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { makeHermesTextGeneration } from "./HermesTextGeneration.ts";

const decodeHermesSettings = Schema.decodeSync(HermesSettings);
const PromptRequest = Schema.Struct({
  method: Schema.Literal("session/prompt"),
  params: Schema.Struct({
    prompt: Schema.Array(
      Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
    ),
  }),
});
const decodePromptRequest = Schema.decodeUnknownOption(Schema.fromJsonString(PromptRequest));
const decodeConfigRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      method: Schema.Literal("session/set_config_option"),
      params: Schema.Struct({ configId: Schema.String, value: Schema.String }),
    }),
  ),
);
const decodeSessionRequest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      method: Schema.Literal("session/new"),
      params: Schema.Struct({
        _meta: Schema.optional(Schema.Unknown),
        mcpServers: Schema.Array(Schema.Struct({ args: Schema.Array(Schema.String) })),
      }),
    }),
  ),
);
const modelSelection = createModelSelection(ProviderInstanceId.make("hermes"), "hermes-4");

const withMockHermes = <A, E, R>(
  reply: string,
  run: (
    textGeneration: Effect.Success<ReturnType<typeof makeHermesTextGeneration>>,
  ) => Effect.Effect<A, E, R>,
  env: Record<string, string> = {},
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const mockAgentPath = yield* path.fromFileUrl(
      new URL("../../scripts/acp-mock-agent.ts", import.meta.url),
    );
    const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-hermes-text-" });
    const binaryPath = path.join(dir, "hermes");
    yield* fileSystem.writeFileString(
      binaryPath,
      `#!/bin/sh\nexec '${process.execPath}' '${mockAgentPath}' "$@"\n`,
    );
    yield* fileSystem.chmod(binaryPath, 0o755);
    const requestLogPath = path.join(dir, "requests.ndjson");
    const textGeneration = yield* makeHermesTextGeneration(decodeHermesSettings({ binaryPath }), {
      ...process.env,
      HERMES_HOME: dir,
      T3_ACP_REQUEST_LOG_PATH: requestLogPath,
      T3_ACP_PROMPT_RESPONSE_TEXT: reply,
      ...env,
    });
    const result = yield* run(textGeneration);
    const requests = (yield* fileSystem.readFileString(requestLogPath)).trim().split("\n");
    const prompts = requests
      .flatMap((line) => Option.toArray(decodePromptRequest(line)))
      .flatMap((request) => request.params.prompt.flatMap((block) => block.text ?? []));
    const settings = requests.flatMap((line) =>
      Option.toArray(decodeConfigRequest(line)).map((request) => request.params),
    );
    const sessions = requests.flatMap((line) =>
      Option.toArray(decodeSessionRequest(line)).map((request) => request.params),
    );
    return { result, prompt: prompts.join("\n"), settings, sessions };
  }).pipe(Effect.scoped);

// The mock agent is launched through a POSIX shell script.
describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "HermesTextGeneration against the mock agent",
  () => {
    it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))((it) => {
      it.effect("applies the configured branch prefix and naming instructions", () =>
        Effect.gen(function* () {
          const { result, prompt } = yield* withMockHermes(
            JSON.stringify({ branch: "Fix Login Redirect" }),
            (textGeneration) =>
              textGeneration.generateBranchName({
                cwd: process.cwd(),
                message: "the login page loops back to itself",
                naming: { mode: "static", prefix: "nate", instructions: "" },
                modelSelection,
              }),
          );
          assert.strictEqual(result.branch, "nate/fix-login-redirect");
          assert.include(prompt, "The application adds the configured prefix.");
        }),
      );

      it.effect("keeps a custom branch name exactly as generated", () =>
        Effect.gen(function* () {
          const { result, prompt } = yield* withMockHermes(
            JSON.stringify({ branch: "ENG-42_Login" }),
            (textGeneration) =>
              textGeneration.generateBranchName({
                cwd: process.cwd(),
                message: "the login page loops back to itself",
                naming: { mode: "custom", prefix: "", instructions: "Start with the ticket id." },
                modelSelection,
              }),
          );
          assert.strictEqual(result.branch, "ENG-42_Login");
          assert.include(prompt, "Start with the ticket id.");
        }),
      );

      it.effect("titles a thread from its linked context and the thread it forked from", () =>
        Effect.gen(function* () {
          const { result, prompt, settings } = yield* withMockHermes(
            JSON.stringify({ title: "Login redirect loop", needsRefinement: true }),
            (textGeneration) =>
              textGeneration.generateThreadTitle({
                cwd: process.cwd(),
                message: "look at this",
                linkedContext: "PR #42: Login redirects back to itself",
                forkSource: { title: "Auth cleanup", history: "We moved sessions to cookies." },
                modelSelection: {
                  ...modelSelection,
                  options: [{ id: "reasoningEffort", value: "high" }],
                },
              }),
            { T3_ACP_HERMES_REASONING: "1" },
          );
          assert.deepStrictEqual(settings, [{ configId: "reasoning_effort", value: "high" }]);
          assert.deepStrictEqual(result, { title: "Login redirect loop", needsRefinement: true });
          assert.include(prompt, "PR #42: Login redirects back to itself");
          assert.include(prompt, "We moved sessions to cookies.");
        }),
      );

      it.effect("writes pull request text from the thread that made the change", () =>
        Effect.gen(function* () {
          const { prompt } = yield* withMockHermes(
            JSON.stringify({ title: "Fix login redirect", body: "Stops the loop." }),
            (textGeneration) =>
              textGeneration.generatePrContent({
                cwd: process.cwd(),
                baseBranch: "main",
                headBranch: "fix/login",
                commitSummary: "fix: stop the redirect loop",
                diffSummary: "1 file changed",
                diffPatch: "diff --git a/login.ts b/login.ts",
                threadContext: "User: the login page loops back to itself",
                modelSelection,
              }),
          );
          assert.include(prompt, "User: the login page loops back to itself");
        }),
      );

      const reviewGuide = {
        cwd: process.cwd(),
        projectCwd: process.cwd(),
        number: 7,
        title: "Fix login redirect",
        description: "",
        baseBranch: "main",
        baseCommit: "abc1234",
        settledReview: "",
        modelSelection,
      };

      it.effect("writes a review guide only in a session Hermes confirms as read-only", () =>
        Effect.gen(function* () {
          const { result, prompt, sessions } = yield* withMockHermes(
            JSON.stringify({ stops: [] }),
            (textGeneration) => textGeneration.generateReviewGuide(reviewGuide),
            { T3_ACP_CONFIRM_SESSION_META: "1" },
          );
          assert.deepStrictEqual(result, { stops: [] });
          assert.include(prompt, "You have no shell.");
          assert.lengthOf(sessions, 1);
          assert.deepStrictEqual(sessions[0]?._meta, { hermes: { attachedToolsOnly: true } });
          // The reader is the session's only server: T3's own tools can write.
          assert.deepStrictEqual(
            sessions[0]?.mcpServers.map((server) => server.args.slice(-2)),
            [["__checkout-reader", process.cwd()]],
          );
        }),
      );

      it.effect("sends no review guide prompt to a Hermes that does not confirm it", () =>
        Effect.gen(function* () {
          const { result, prompt } = yield* withMockHermes(
            JSON.stringify({ stops: [] }),
            (textGeneration) => Effect.flip(textGeneration.generateReviewGuide(reviewGuide)),
          );
          assert.include(result.detail, 'Apply the "Read-only sessions" patch');
          assert.strictEqual(prompt, "");
        }),
      );
    });

    it.live("times only Hermes's answer, not its startup, against a response timeout", () =>
      Effect.gen(function* () {
        const generateBranchName = (env: Record<string, string>) =>
          withMockHermes(
            JSON.stringify({ branch: "add-contributing-guide" }),
            (textGeneration) =>
              textGeneration.generateBranchName({
                cwd: process.cwd(),
                message: "Add a CONTRIBUTING.md that explains how to run the tests",
                modelSelection,
                responseTimeout: "1 second",
              }),
            env,
          );

        const slowStartup = yield* generateBranchName({ T3_ACP_INITIALIZE_DELAY_MS: "1500" });
        assert.strictEqual(slowStartup.result.branch, "add-contributing-guide");

        const slowAnswer = yield* generateBranchName({ T3_ACP_HANG_PROMPT_FOREVER: "1" }).pipe(
          Effect.flip,
        );
        assert.deepInclude(slowAnswer, { detail: "Timed out after 1 second." });
      }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
    );
  },
);
