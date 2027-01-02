# Usage and limits

Open **Usage** (`mod+u`) and enable **Show in Usage** for each provider you want scanned under **Settings → Providers**. This allows reading local history and, for some providers, sign-in data. Costs estimate API prices and can differ from your bill. `/wrapped` shows your year.

Scanned history defaults to 92 days. Change `usageHistoryRetentionDays` in `userdata/settings.json`. **All time** (`mod+Shift+5` on web and desktop) shows everything kept from the first recorded day, by week past 90 days and by month past a year.

Turn on **Merge providers** to show a model used through several providers, such as Claude Code and Hermes, as one row with combined cost and tokens. Only models with the same ID merge.

Use **Breakdown → Project** on web and desktop, or **By project** on mobile, to compare projects for the selected period. Switch between **Cost** and **Tokens** to change the ranking. Usage that can't be linked to a T3 project stays in the totals under **Unattributed**.

For Hermes, **Show in Usage** covers the instance's home (its **Config folder**, `HERMES_HOME`, or `~/.hermes`) and every profile in it, except a profile that is the home of an instance you have turned off or not allowed. If two Hermes instances share a database, allowing either one includes it.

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

## Read usage from the CLI

Run these commands on the machine hosting your T3 Code server. Each prints one JSON object for the running local environment. Use `--base-dir /path/to/t3-home` or `T3CODE_HOME` to select another local server.

```sh
t3 usage limits
t3 usage tokens
t3 usage cost --since 2026-09-01 --until 2026-09-26
```

`limits` reads cached quotas, counts duplicate accounts once, and reports remaining percentages, reset times, and when each account was checked. HTTP quotas appear under `quotaSources`. Check `notices` for failed readings. The command never refreshes providers or spends reset credits.

Dates are inclusive UTC. Check `unpricedRecords` for missing prices and `accessRequests` for providers awaiting permission.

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

Use `/usage-limits` for the current model. Pure API keys rarely report quotas. Antigravity can count the same Google account once per environment. It hides Claude and GPT limits until you use some of them. To always see them, turn on **Other models** in the **…** menu next to Antigravity. **Use reset** spends banked Codex or Claude reset credits where supported.

**OpenCode Go (Hermes fork)**: Also shows rolling, weekly, and monthly Go limits when local credentials expose them. If the provider API is unavailable, finalized costs in the local `opencode.db` supply an estimated fallback, identified in the window label and pooled separately from provider-reported windows. Set `OPENCODE_GO_WORKSPACE_ID` and `OPENCODE_GO_AUTH_COOKIE` (a sensitive session credential) only when the dashboard source is needed.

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
