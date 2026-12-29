# Usage and limits

Track token usage, cache hit rates, estimated API-equivalent costs, and pooled subscription quotas across all connected environments.

- **Open Usage**: Click **Usage** in the sidebar, press `mod+u` (web/desktop outside terminals), or pick **Usage** on mobile.
- **Quick shortcuts** (web/desktop on Usage): `C` (Cost), `T` (Tokens), `L` (Limits), `mod+Shift+1/2/3/4/5` (24h / 7d / 30d / 90d / all time), `Esc` (back).

## Understand your usage

Usage aggregates history across Codex, Claude Code, Grok Build, Hermes, OpenCode, Antigravity, GitHub Copilot, Pi, and Muse Code from your selected environments. Estimates reflect API-equivalent rates (not your subscription bill); **Premium** shows Fast/Ultrafast surcharge, and **Other** shows unsplit provider-reported costs.

Turn on **Merge providers** to show a model used through several providers, such as Claude Code and Hermes, as one row with combined cost and tokens. Only models with the same ID merge.

Use **Breakdown → Project** on web and desktop, or **By project** on mobile, to compare projects for the selected period. Switch between **Cost** and **Tokens** to change the ranking. Usage that can't be linked to a T3 project stays in the totals under **Unattributed**.

- **Cache savings** compare the price of cached input with the full input price. A provider can report the total charge even when those rates are missing. Usage then shows **Unavailable** for savings. A partial amount covers only the cached input with known rates.
- **Show in Usage**: T3 Code reads an agent's local history only for agents you have turned on and allowed. The first time you open Usage, it asks which agents to include; change your answer per agent with **Show in Usage** in **Settings → Providers**. For Hermes, this covers the instance's home (its **Config folder**, `HERMES_HOME`, or `~/.hermes`) and every profile in it, except a profile that is the home of an instance you have turned off or not allowed. If two Hermes instances share a database, allowing either one includes it. Grok Build, OpenCode Go, and Antigravity limits, Claude reset credits, and matching Claude limits to your account read the agent's sign-in, so they also wait for this permission.
- **Retention**: Servers keep scanned usage history for **92 days** by default (preserving Claude history after Claude's 30-day cleanup). Change `usageHistoryRetentionDays` in `<t3-home>/userdata/settings.json` (e.g. `365` or `"unlimited"`). **All time** shows everything kept from the first recorded day, by week past 90 days and by month past a year.
- **Legacy Grok Build ACP**: Usage history stays visible for instances previously granted usage access.
- **Custom data directories**: Honors `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`, `HERMES_HOME`, `COPILOT_HOME`, `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`, `OPENCODE_DATA_DIR`, `ANTIGRAVITY_DATA_DIR`, and `XDG_DATA_HOME` (Muse). Use absolute or `~/` paths. Set `T3CODE_HOST_ID` to pin a container's host identity.
- **Exclusions**: Codex and Claude Code 2.0.63+ text-generation runs (titles, commits, PR text, review guides) are not included.
- **Offline machines (Hermes fork)**: A server keeps a copy of the usage of every machine it is [linked](./remote-access.md#link-another-environment) to, and refreshes it every 15 minutes while that machine answers. When the machine is off, Usage shows the copy and says how old it is, so link your other machines from one that stays on. A machine that answers always replaces its copy, and unlinking it removes the copy.
- **Imported history (Hermes fork)**: To count usage from a machine the server can't scan, such as an old laptop, drop a JSON file in `<t3-home>/userdata/usage-imports/`. It shows as its own source under the `hostId` it names. Deleting the file removes that usage. Records that carry the provider's own `dedupeKey` (Claude: `<message id>:<request id>`) count once if the same response is also in a transcript the server reads.

```json
{
  "version": 1,
  "hostId": "old-laptop",
  "records": [
    {
      "provider": "claude",
      "timestamp": "2026-07-20T15:22:42Z",
      "model": "claude-sonnet-5",
      "sessionId": "a000659a-…",
      "uncachedInputTokens": 12,
      "cachedInputTokens": 20480,
      "cacheCreationTokens": 1024,
      "outputTokens": 310,
      "dedupeKey": "msg_…:req_…"
    }
  ]
}
```

A file with any invalid record is skipped as a whole and reported under the Usage source warnings.

## See your year in Wrapped

**T3 Code Wrapped 2026** is a short story about your year: your models, your hours, and what your agents did across all your computers. It ends with a card you can share.

- **Open it**: Click the gift in the sidebar, run **Open Wrapped 2026** from the command palette, or type `/wrapped` in the composer. On mobile, it is at the top of **Usage**.
- **All your computers**: Every connected environment counts. One that is offline still counts if this device read it before. An environment on an older T3 Code is read from its threads, so some numbers are missing.
- **Other tools**: Wrapped can compare T3 Code with what your agents cost everywhere. That uses the same permission as Usage, so it asks first. Changing it later in **Settings → Providers** changes both.
- **Prices** are API-equivalent estimates, not what you paid, and start when T3 Code began storing token counts.
- **Privacy**: Rankings are looked up on your device, so Wrapped itself sends no numbers anywhere. The card has no project names, computer names, or prices.

## Read usage from the CLI

Run these commands on the machine hosting your T3 Code server. Each prints one JSON object for the running local environment. Use `--base-dir /path/to/t3-home` or `T3CODE_HOME` to select another local server.

```sh
t3 usage limits
t3 usage tokens
t3 usage cost --since 2026-09-01 --until 2026-09-26
```

`limits` reads cached quotas, counts duplicate accounts once, and reports remaining percentages, reset times, and when each account was checked. HTTP quotas appear under `quotaSources`. Check `notices` for failed readings. The command never refreshes providers or spends reset credits.

`tokens` and `cost` report daily totals by model. Each date defaults to today in UTC. Both dates are inclusive. Token totals count reasoning tokens once. Costs estimate what the same usage would cost at API rates. In `cost`, check `cacheSavingsStatus` before using `cacheSavingsUsd`. Check `unpricedRecords` for records with no known price and `accessRequests` for providers awaiting usage access in the app.

## Custom model prices and filtering

- **Custom prices & model mapping**: Open the environment dropdown on **Usage → Model prices** (or click **Set price** on an unpriced model) to set USD per million input/output/cache tokens, or set **Map to** to merge a preview/alias model ID into a target model's totals.
- **Filter models**: Add `usageModelFilter` to `<t3-home>/userdata/settings.json` (applied before **Map to**):

```json
{
  "usageModelFilter": {
    "include": [{ "provider": "claude", "model": "orbit-1" }, { "model": "orbit-2" }],
    "exclude": [{ "model": "drift-9" }]
  }
}
```

## Subscription limits

**Usage → Limits** pools subscription quotas per provider across connected environments and hubs (deduplicating the same account signed in on multiple machines).

- **In chat**: Run `/usage-limits` in the composer to view the current model's snapshot without running the agent, or enable **Settings → Appearance → Thread details → Usage limits** (web/desktop). Drag the grip at an item's left edge to move it on the thread details card.
- **Reset credits**: Click an account segment/row to inspect plan details and redeem banked Codex/Claude reset credits via **Use reset** (Claude resets unavailable on macOS Keychain logins).
- **Provider notes**:
  - **OpenCode**: OpenCode 2 servers with usage reporting show Go allowances and Console budgets for the connected workspace. Local servers can also report Go usage from a Go API key (`OPENCODE_API_KEY`).
  - **OpenCode Go (Hermes fork)**: Also shows rolling, weekly, and monthly Go limits when local credentials expose them. If the provider API is unavailable, finalized costs in the local `opencode.db` supply an estimated fallback, identified in the window label and pooled separately from provider-reported windows. Set `OPENCODE_GO_WORKSPACE_ID` and `OPENCODE_GO_AUTH_COOKIE` (a sensitive session credential) only when the dashboard source is needed.
  - **Grok Build**: Reports monthly Auto + API quotas via `CURSOR_AUTH_TOKEN` or default-endpoint sign-in/`CURSOR_API_KEY`.
  - **Antigravity**: Google sign-ins report the Gemini and Claude/GPT 5-hour and weekly limits through `agy usage`, which needs Antigravity 1.5.22 or newer. The same Google account is not matched across environments, so it can appear once per environment. Managed accounts for which Google returns no quota numbers show a single note with a link instead.
  - **Muse Code**: Reports session/weekly limits after running in a thread (not persisted across restarts).
  - Pure API-key accounts generally do not report subscription limits.
- **Mobile widget**: Add the **Subscription usage** widget on iOS or Android to monitor Codex and Claude quotas from your home screen.

## Usage alerts (Hermes fork)

Turn on **Settings → General → Usage alerts** to be warned before a subscription runs out, on this device only.

- **Alerts**: Each alert covers one or more providers (Claude, Codex…) or one or more models. A model alert matches the model however a hub or agent prefixes it, so `claude-opus-5-5` also matches `custom:cliproxy:claude-opus-5-5`. Per limit window (Session, Weekly, Monthly, Other) set the room left at which it warns; Off ignores that window. When several alerts cover a thread, the earliest-warning threshold wins.
- **Sidebar**: A matching thread's card breathes orange once a window is at or below its threshold and pulses a deeper orange, faster, when the window is spent. This outranks the status ring and shows even with status rings off.
- **Banner**: The open thread shows a warning above the composer with the windows that tripped, styled like the Usage card. **Pause** stops the running turn, like the Stop button. Dismissing it hides it until the alert changes.
- **Threads to warn**: **All matching threads** (default) warns before you start a turn; **Running threads only** marks only threads working on the model right now.
- Limits come from the same sources as **Usage → Limits**, so alerts need a provider or hub that reports subscription limits.

## Connect a CLIProxyAPI hub

Open **Settings → Providers → Usage sources → Add source → CLIProxyAPI hub** (on mobile, **Settings → Environments → CLIProxyAPI hubs → Add hub**, or **Settings → Providers → Usage sources → Add usage source** to choose the environments yourself) and enter the hub URL and management key. T3 adds the hub to every connected environment you manage, so use a URL they can all reach. An environment that was offline or paired later shows the hub as missing until you edit the hub and enter its key again (on mobile, add it again with its key). Editing, turning off, or removing a hub on web and desktop applies everywhere. Pools Codex, Claude, and Grok accounts under **Usage → Limits** (including Codex **Use reset**). The thread details card can display a hub's limits from another connected environment when the provider uses the same hub URL.

Hermes has no endpoint of its own, so a Hermes thread shows the hub accounts of the provider its model names. When a Claude or Codex turn stops on a usage limit without a reset time, T3 asks the hub when the model's next account comes back, so **Resume at reset** and auto-resume work through the hub. Codex would otherwise wait out a long hub cooldown inside the turn, so T3 stops that turn as Limited instead.

If Claude threads run through the hub, also [set it up to keep Claude's prompt cache](./providers-claude.md#openrouter-and-local-routers).

## Connect an HTTP quota source

Open **Settings → Providers → Usage sources → Add source → HTTP quota source** (**Add usage source** on mobile) with a GET endpoint (and optional bearer token) returning:

```json
{
  "version": 1,
  "accounts": [
    {
      "id": "primary",
      "label": "My coding plan",
      "providerInstanceId": "work-codex",
      "windows": [
        {
          "id": "monthly",
          "kind": "monthly",
          "label": "Monthly budget",
          "usedPercent": 35,
          "resetsAt": "2026-12-01T00:00:00Z"
        }
      ]
    }
  ]
}
```

`kind` is `session`, `weekly`, `monthly`, or `other`. Setting `providerInstanceId` binds the quota windows to that instance's thread details card.
