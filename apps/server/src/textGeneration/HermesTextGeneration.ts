import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpErrors from "effect-acp/errors";

import { TextGenerationError } from "@t3tools/contracts/git";
import type { HermesSettings } from "@t3tools/contracts/settings";
import {
  collectSessionConfigOptionValues,
  findSessionConfigOption,
} from "@t3tools/provider-acp/server/runtimeModel";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import { resolveSelfInvocation, selfInvocationArgs } from "@t3tools/shared/nodeRuntime";
import { isHermesReasoningLevel } from "../hermes/hermesReasoning.ts";
import {
  HERMES_READ_ONLY_SESSION_META,
  isHermesSessionReadOnly,
} from "../hermes/hermesReadOnlySession.ts";
import { HERMES_REASONING_OPTION_ID } from "../hermes/hermesReasoningOptions.ts";
import { CHECKOUT_READER_COMMAND } from "../mcp/CheckoutReader.ts";
import {
  applyHermesAcpModelSelection,
  currentHermesModelIdFromSessionSetup,
  makeHermesAcpRuntime,
  resolveHermesAcpBaseModelId,
} from "../provider/acp/HermesAcpSupport.ts";

const HERMES_TIMEOUT_MS = 180_000;

// The shared prompt names git commands, which this session cannot run.
const CHECKOUT_TOOLS_INSTRUCTION = `You have no shell. Read the checkout only with these tools:
- git_diff {from, to, path, summary} for git diff <from>...<to>. summary: true stands for --stat.
- git_log {from, to} for git log.
- read_file {path, commit, start, end} for a file, or git show <commit>:<path>.
- search {text, regex, path} and list_files {path}.
Pass the commit hashes given above, or HEAD. If a tool is not listed, find it with tool_search.
When you are done, reply with only the JSON object.`;

const isTextGenerationError = Schema.is(TextGenerationError);

export const makeHermesTextGeneration = Effect.fn("makeHermesTextGeneration")(function* (
  hermesSettings: HermesSettings,
  environment: NodeJS.ProcessEnv = process.env,
) {
  const random = yield* SecureRandom.SecureRandom;
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const self = yield* resolveSelfInvocation();

  const runHermesJson: TextGenerationOperations.Runner = Effect.fn(
    "HermesTextGeneration.runHermesJson",
  )(
    function* (request) {
      const { operation, cwd, modelSelection, investigate } = request;
      const prompt = investigate
        ? `${request.prompt}\n\n${CHECKOUT_TOOLS_INSTRUCTION}`
        : request.prompt;
      const outputRef = yield* Ref.make("");
      const runtime = yield* makeHermesAcpRuntime({
        hermesSettings,
        environment,
        childProcessSpawner: commandSpawner,
        cwd,
        clientInfo: { name: "t3-code-git-text", version: "0.0.0" },
        ...(investigate
          ? {
              sessionMeta: () => HERMES_READ_ONLY_SESSION_META,
              mcpServers: [
                {
                  name: "checkout",
                  command: self.command,
                  args: [...selfInvocationArgs(self, [CHECKOUT_READER_COMMAND, cwd])],
                  env: [{ name: "ELECTRON_RUN_AS_NODE", value: "1" }],
                },
              ],
            }
          : {}),
      }).pipe(Effect.provideService(SecureRandom.SecureRandom, random));

      yield* runtime.handleSessionUpdate((notification) => {
        const update = notification.update;
        // What the model says between tool calls is not its answer.
        if (investigate && update.sessionUpdate === "tool_call") return Ref.set(outputRef, "");
        if (update.sessionUpdate !== "agent_message_chunk") {
          return Effect.void;
        }
        const content = update.content;
        if (content.type !== "text") {
          return Effect.void;
        }
        return Ref.update(outputRef, (current) => current + content.text);
      });

      const promptResult = yield* Effect.gen(function* () {
        const started = yield* runtime.start();
        if (investigate && !isHermesSessionReadOnly(started.sessionSetupResult._meta)) {
          return yield* new TextGenerationError({
            operation,
            detail:
              'Hermes did not confirm a read-only session, so nothing was sent to it. Apply the "Read-only sessions" patch in the Hermes panel\'s Patches tab and restart the Hermes gateway, or choose another review guide model.',
          });
        }
        yield* applyHermesAcpModelSelection({
          runtime,
          currentModelId: currentHermesModelIdFromSessionSetup(started.sessionSetupResult),
          requestedModelId: resolveHermesAcpBaseModelId(modelSelection.model),
          mapError: (cause) =>
            new TextGenerationError({
              operation,
              detail: "Failed to set Hermes ACP base model for text generation.",
              cause,
            }),
        });

        // Model switches can change the offered levels. Keep this choice local to the new session.
        const effort = getModelSelectionStringOptionValue(
          modelSelection,
          HERMES_REASONING_OPTION_ID,
        )
          ?.trim()
          .toLowerCase();
        if (isHermesReasoningLevel(effort)) {
          const option = findSessionConfigOption(
            yield* runtime.getConfigOptions,
            "reasoning_effort",
          );
          if (option && collectSessionConfigOptionValues(option).includes(effort)) {
            yield* runtime.setConfigOption(option.id, effort);
          }
        }

        // Hermes startup can take as long as the answer on a loaded machine; only the answer is timed.
        return yield* runtime.prompt({ prompt: [{ type: "text", text: prompt }] }).pipe(
          // The gateway finishes a turn whose client left, and an investigation can be a long one.
          Effect.onInterrupt(() =>
            runtime.cancel.pipe(Effect.timeoutOption("2 seconds"), Effect.ignore),
          ),
          TextGenerationOperations.timeoutResponse(request),
        );
      }).pipe(
        Effect.timeoutOption(investigate?.timeoutMs ?? HERMES_TIMEOUT_MS),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                new TextGenerationError({ operation, detail: "Hermes ACP request timed out." }),
              ),
            onSome: (value) => Effect.succeed(value),
          }),
        ),
        Effect.mapError((cause: EffectAcpErrors.AcpError | TextGenerationError) =>
          isTextGenerationError(cause)
            ? cause
            : new TextGenerationError({
                operation,
                detail: "Hermes ACP request failed.",
                cause,
              }),
        ),
      );

      const trimmed = (yield* Ref.get(outputRef)).trim();
      if (!trimmed) {
        return yield* new TextGenerationError({
          operation,
          detail:
            promptResult.stopReason === "cancelled"
              ? "Hermes ACP request was cancelled."
              : "Hermes Agent returned empty output.",
        });
      }

      return yield* TextGenerationOperations.decodeJsonReply(request, "Hermes Agent", trimmed);
    },
    (effect, { operation }) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isTextGenerationError(cause)
            ? cause
            : new TextGenerationError({
                operation,
                detail: "Hermes ACP text generation failed.",
                cause,
              }),
        ),
        Effect.scoped,
      ),
  );

  return TextGenerationOperations.fromRunner("HermesTextGeneration", runHermesJson, {
    timesResponse: true,
  });
});
