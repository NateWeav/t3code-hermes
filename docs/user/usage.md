# Usage and limits

Track token usage, cache hit rates, estimated API-equivalent costs, and pooled subscription quotas across all connected environments.

- **Open Usage**: Click **Usage** in the sidebar, press `mod+u` (web/desktop outside terminals), or pick **Usage** on mobile.
- **Quick shortcuts** (web/desktop on Usage): `C` (Cost), `T` (Tokens), `L` (Limits), `mod+Shift+1/2/3/4/5` (24h / 7d / 30d / 90d / all time), `Esc` (back).

## Understand your usage

Usage aggregates history across Codex, Claude Code, Grok Build, Hermes, OpenCode, Antigravity, Pi, and Muse Code from your selected environments. Estimates reflect API-equivalent rates (not your subscription bill); **Premium** shows Fast/Ultrafast surcharge, and **Other** shows unsplit provider-reported costs.

Turn on **Merge providers** to show a model used through several providers, such as Claude Code and Hermes, as one row with combined cost and tokens. Only models with the same ID merge. Hermes reads the server's Hermes home (`HERMES_HOME`, or `~/.hermes`) and every profile in it.

Use **Breakdown → Project** on web and desktop, or **By project** on mobile, to compare projects for the selected period. Switch between **Cost** and **Tokens** to change the ranking. Usage that can't be linked to a T3 project stays in the totals under **Unattributed**.

- **Usage access** lets T3 Code read local history for the agents you allow. On desktop and web, **Limits** shows available balances even if another agent still needs permission. Open **Cost** or **Tokens** to answer pending requests. You can change your answer in **Settings → Providers → Usage access**. Grok Build, OpenCode Go, and Antigravity limits, Claude reset credits, and matching Claude limits to your account read the agent's sign-in, so they also wait for this permission.
- **Retention**: Servers keep scanned usage history for **92 days** by default (preserving Claude history after Claude's 30-day cleanup). Change `usageHistoryRetentionDays` in `<t3-home>/userdata/settings.json` (e.g. `365` or `"unlimited"`). **All time** shows everything kept from the first recorded day, by week past 90 days and by month past a year.
- **Legacy Grok Build ACP**: Usage history stays visible for instances previously granted usage access.
- **Custom data directories**: Honors `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`, `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`, `OPENCODE_DATA_DIR`, `ANTIGRAVITY_DATA_DIR`, and `XDG_DATA_HOME` (Muse). Use absolute or `~/` paths. Set `T3CODE_HOST_ID` to pin a container's host identity.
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

## Custom model prices and filtering

- In **Usage → Cost** or **Tokens**, use the environment and provider filters to choose which history to include. Open the environment menu and select **Model prices** to set prices per million tokens or map a model alias to another model. You can also click **Set price** on an unpriced model.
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

On desktop and web, **Usage → Limits** shows all connected environments together. Each account has one row with its balances and reset times. Filters in **Cost** and **Tokens** do not affect this view.

- If several machines report the same account, T3 Code shows the latest reading once and names the machine that supplied it. Separate workspaces stay separate, even when they share an email.
- A **locked** balance becomes usable when the other limit clears. Its own refill can happen at a different time. **Last reported** means the reset time has passed. Refresh to get the current balance.
- To see how much quota you have used, turn on **Settings → General → Display → Show usage consumed**.
- Select **Use reset** beside a banked Codex or Claude credit and confirm to spend it. Claude resets are unavailable on macOS Keychain logins.
- **In chat**: Run `/usage-limits` in the composer to view the current model's snapshot without running the agent, or enable **Settings → Appearance → Thread details → Usage limits** (web/desktop). Drag the grip at an item's left edge to move it on the thread details card.
- **Provider notes**:
  - **OpenCode**: OpenCode 2 servers with usage reporting show Go allowances and Console budgets for the connected workspace. Local servers can also report Go usage from a Go API key (`OPENCODE_API_KEY`).
  - **OpenCode Go (Hermes fork)**: Also shows rolling, weekly, and monthly Go limits when local credentials expose them. If the provider API is unavailable, finalized costs in the local `opencode.db` supply an estimated fallback, identified in the window label and pooled separately from provider-reported windows. Set `OPENCODE_GO_WORKSPACE_ID` and `OPENCODE_GO_AUTH_COOKIE` (a sensitive session credential) only when the dashboard source is needed.
  - **Grok Build**: Reports monthly Auto + API quotas via `CURSOR_AUTH_TOKEN` or default-endpoint sign-in/`CURSOR_API_KEY`.
  - **Antigravity**: Google sign-ins report 5-hour and weekly limits through `agy usage` (Antigravity 1.5.22 or newer). Gemini has its own limits. Claude and GPT share a separate allowance. T3 Code matches the account across machines when each reports the same email. Without an email, the account can appear more than once.
  - **Muse Code**: Reports session/weekly limits after running in a thread (not persisted across restarts).
  - Pure API-key accounts generally do not report subscription limits.
- **Mobile widget**: Add the **Subscription usage** widget on iOS or Android to monitor Codex and Claude quotas from your home screen.

## Connect a CLIProxyAPI hub

Open **Settings → Providers → Usage providers → Add hub** (on mobile, **Settings → Environments → CLIProxyAPI hubs → Add hub**) and enter the hub URL and management key. T3 adds the hub to every connected environment you manage, so use a URL they can all reach; an environment that was offline or paired later shows the hub as missing until you add it again with its key. Removing a hub removes it everywhere. Pools Codex, Claude, and Grok accounts under **Usage → Limits** (including Codex **Use reset**). Configure the provider's endpoint to the same URL if you want threads to display that hub's limits.

Hermes has no endpoint of its own, so a Hermes thread shows the hub accounts of the provider its model names. When a Claude or Codex turn stops on a usage limit without a reset time, T3 asks the hub when the model's next account comes back, so **Resume at reset** and auto-resume work through the hub. Codex would otherwise wait out a long hub cooldown inside the turn, so T3 stops that turn as Limited instead.

## Connect an HTTP quota source

Open **Settings → Providers → Usage providers → Add HTTP source** with a GET endpoint (and optional bearer token) returning:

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
