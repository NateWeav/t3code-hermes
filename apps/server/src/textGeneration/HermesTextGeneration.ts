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
import { isHermesReasoningLevel } from "../hermes/hermesReasoning.ts";
import { HERMES_REASONING_OPTION_ID } from "../hermes/hermesReasoningOptions.ts";
import {
  applyHermesAcpModelSelection,
  currentHermesModelIdFromSessionSetup,
  makeHermesAcpRuntime,
  resolveHermesAcpBaseModelId,
} from "../provider/acp/HermesAcpSupport.ts";

const HERMES_TIMEOUT_MS = 180_000;

const isTextGenerationError = Schema.is(TextGenerationError);

export const makeHermesTextGeneration = Effect.fn("makeHermesTextGeneration")(function* (
  hermesSettings: HermesSettings,
  environment: NodeJS.ProcessEnv = process.env,
) {
  const random = yield* SecureRandom.SecureRandom;
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const runHermesJson: TextGenerationOperations.Runner = Effect.fn(
    "HermesTextGeneration.runHermesJson",
  )(
    function* (request) {
      const { operation, cwd, prompt, modelSelection } = request;
      const outputRef = yield* Ref.make("");
      const runtime = yield* makeHermesAcpRuntime({
        hermesSettings,
        environment,
        childProcessSpawner: commandSpawner,
        cwd,
        clientInfo: { name: "t3-code-git-text", version: "0.0.0" },
      }).pipe(Effect.provideService(SecureRandom.SecureRandom, random));

      yield* runtime.handleSessionUpdate((notification) => {
        const update = notification.update;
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
        return yield* runtime
          .prompt({ prompt: [{ type: "text", text: prompt }] })
          .pipe(TextGenerationOperations.timeoutResponse(request));
      }).pipe(
        Effect.timeoutOption(HERMES_TIMEOUT_MS),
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

  // Hermes ACP sessions have no read-only tool mode, so an investigation could change the
  // checkout; refuse instead of answering blind, as Cursor and Grok do.
  return TextGenerationOperations.fromRunner(
    "HermesTextGeneration",
    TextGenerationOperations.withoutInvestigation("Hermes", runHermesJson),
    { timesResponse: true },
  );
});
