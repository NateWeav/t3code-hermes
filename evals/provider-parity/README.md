# Provider parity

Scores how close the Hermes provider is to Claude and Codex in T3 Code, as one number out of 100 and a ranked list of what to fix next. It measures the integration, not the model: Hermes and Claude run the same model.

## What it measures

| Layer       | Source                                                                                                                                | Cost                  | Scored                                                                                           |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------ |
| Conformance | Committed replay fixtures, replayed through `HermesAdapterV2` and checked against the Claude or Codex assertion for the same scenario | Free, about a minute  | Nine facets: turns, tools, approvals, control, planning, subagents, background, context, threads |
| Features    | Every built-in provider created in an empty sandbox and asked what it offers                                                          | Free, seconds         | Its own feature score, beside the parity score                                                   |
| Live        | The Hermes recorder run live against a benchmark Hermes home, checked against the same assertions                                     | Haiku tokens          | Reliability (share of samples that pass); feeds next steps                                       |
| Stack       | A fresh T3 server with Claude, Codex and Hermes instances, the same three prompts each, timed from the server's database              | Haiku and Luna tokens | Latency against Claude, reliability                                                              |
| Field       | Your own T3 Hermes history, opened read-only                                                                                          | Free                  | Tracked, not scored                                                                              |

A scenario counts as **parity** when Hermes passes the same assertion function a reference provider's fixture uses. Passing only a Hermes-specific assertion counts half. The summary also reports **Claude Code coverage**: how many scored scenarios that have a Claude fixture are at parity. Every one of them at parity is the bar for "on par with Claude Code". Scenarios are classified in [scenarios.ts](scenarios.ts): `applicable`, `twin` (the prompt names another provider's tools, so it scores 0 until a Hermes-worded twin exists), or `na` with a reason. Declared capability flags are reported as a gap map and never scored; a flag Hermes does not declare but a scenario at parity shows, such as steering it negotiates when the session starts, is listed apart from the gaps.

Reliability counts every scenario with two or more live samples, including those that never pass. `usage_limit` is skipped live, because it needs an account that is out of usage.

No scenario compares these with Claude or Codex yet: reasoning display, image attachments, forking a thread, switching model or effort mid-thread, and a Hermes gateway restart. The score says nothing about them.

## Features

The scenarios above replay turns, so they cannot see that a provider has no sign-in or hides rewind. The feature matrix compares what each provider offers in the product, for every driver in `BUILT_IN_DRIVERS`. The parity score never includes it.

[parityFeatures.ts](../../apps/server/scripts/parityFeatures.ts) collects the facts on each run. It creates each driver in a temporary home with an empty environment, no network and no provider CLI, and reads its snapshot, adapter, usage reader and the server's own registries. A mock ACP agent stands in for the agents T3 Code launches over ACP. [features.ts](features.ts) turns the facts into rows.

- **Score**: of the features Claude, Codex or Antigravity has, the share this provider has. A feature none of them has is shown and not scored.
- **`n/a`**: the provider cannot have the feature, or it depends on the agent the user configures. The reason is in `features.ts`.
- **`yes` for text generation**: the provider's own code took the request. Without a CLI, the sandbox cannot check the text that comes back.
- **`?`**: the probe could not tell, usually because the provider needs its CLI to get that far. It counts neither way.
- **Snapshot contradicts the provider's code**: the snapshot tells clients something the adapter or text generation does not back up, in either direction.

Three facts have no object to read, so they come from the source files a driver imports by relative path: whether it sets the `usage_limit` failure class, whether it sets an idle timeout on the session, and whether the session decides if it can resume. Support added only in a shared package will not show up there.

A new built-in driver gets a column by itself. With `--baseline`, a provider, feature or `yes` that disappeared is listed under **Feature regressions**. To add a row, add a fact to `parityFeatures.ts` and a reader to `features.ts`. Do not type in which provider has it. The fact must be something a client or the server acts on: a snapshot flag nothing reads any more scores providers on a control nobody has.

## Set up the benchmark Hermes home

Live and stack runs never touch your real Hermes profile. Create a standalone `HERMES_HOME` outside `~/.hermes`, so it gets its own idle-exit gateway:

```yaml
# ~/.hermes-bench/config.yaml
model:
  default: claude-haiku-5-5
  provider: custom:cliproxyapi-claude
  base_url: <Anthropic-compatible endpoint>
  api_mode: anthropic_messages
custom_providers:
  - name: cliproxyapi-claude
    base_url: <Anthropic-compatible endpoint>
    key_env: CLIPROXYAPI_API_KEY
    model: claude-haiku-5-5
    # The lifecycle and nested-model twins run a subagent on the second model.
    models: { claude-haiku-5-5: {}, claude-haiku-4-5-20251001: {} }
    discover_models: false
    api_mode: anthropic_messages
```

Put `CLIPROXYAPI_API_KEY=...` in `~/.hermes-bench/.env` (mode 600). Keep the provider name: committed fixtures pin the model id `custom:cliproxyapi-claude:claude-haiku-5-5`. A subagent can run only on a model the profile lists, so keep both. The recorder refuses `~/.hermes` and its profiles. A new home builds its own Python environment on first launch, which can outlast a recorder run; if Hermes then reports that no dependency environment is committed, run `HERMES_HOME=<home> hermes pm repair` once.

Hermes layers a machine-wide `/etc/hermes/config.yaml` over every home, so live and stack runs point `HERMES_MANAGED_DIR` at an empty directory in the benchmark home. A gateway that is already running keeps the environment it started with, so stop it once (`HERMES_HOME=~/.hermes-bench hermes gateway stop`).

## Run it

From `evals/`:

```bash
pnpm provider-parity --out runs/<name>                      # conformance only
pnpm provider-parity --out runs/<name> --live --samples 2   # + live Hermes runs
pnpm provider-parity --out runs/<name> --stack              # + stack latency suite
pnpm provider-parity --out runs/<name> --field              # + your history
pnpm provider-parity --out runs/<name> --all --baseline runs/<prev>
```

`--scenario a,b` narrows live runs. `--references` also replays the Claude and Codex fixtures. `--hermes-home` defaults to `~/.hermes-bench`, and `T3_HERMES_BIN` points the live runs and the stack suite's Hermes at another `hermes`, such as a patched scratch checkout's `.venv/bin/hermes`; `--db` defaults to `$T3HERMES_HOME/userdata/statev2.sqlite`. A run writes `scorecard.json` and `summary.md`; pass the run directory to `--baseline` next time to see deltas and regressions.

One live sample of every scenario takes about 15 minutes. The stack suite takes 5 to 10 minutes and runs real Claude and Codex turns.

## Climb it

1. Run with `--live` and read **Next steps** in `summary.md`. They are ranked by headline points gained.
2. A scenario that passes live but has no fixture is free points: record it into the fixtures with `node scripts/record-hermes-acp-replay-fixture.ts --hermes-home ~/.hermes-bench --scenario <name>` from `apps/server`, then add a `hermes` variant to [the fixture registry](../../apps/server/testkit/fixtures/index.ts) using the assertion the live run passed.
3. A scenario that fails live is a real gap. Fix it in the Hermes adapter or ACP support, or with a Hermes patch under `infra/hermes/`, then record it.
4. A `twin` scenario needs a Hermes-worded prompt: add a `hermes_<name>` fixture whose hermes variant reuses the reference assertion, and set `twin` in `scenarios.ts`.
5. Rerun with `--baseline` and show the delta in the PR. No facet may regress.

Rules that keep the number honest:

- Never edit a reference assertion or its fixtures to let Hermes pass. Shared assertions must keep passing for every provider that uses them.
- A variant's `assertOutput` is the user-visible contract that parity compares. Checks of one provider's wire frames, native ids or token ledgers go in that variant's `assertProviderDetails`, which replay also runs. Moving a reference's wire checks there keeps them, and lets other providers share the rest.
- Fixtures come only from the recorder, never from hand edits.
- A Hermes-only assertion scores half; say why in the PR.
- Changing a classification in `scenarios.ts` needs a reason in the entry.

`run.test.ts` tests the grader and runs in CI.
