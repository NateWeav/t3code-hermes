# Providers

## Choose the integration shape

Generic [ACP](../user/providers-acp.md) follows the spec. No per-agent branches, private APIs or
vendor credential and history readers. Report violations upstream with a minimal transcript and
spec section. Fix misleading T3 permission claims here.

A dedicated driver needs explicit maintainer approval. Precedent grants no exception.
Reserve [ACP flavors](../../packages/provider-acp) for first-party extensions and native
[adapters](../../packages/provider-core/src/server/ProviderAdapter.ts) for non-ACP protocols.
Use `ProviderHost` instead of importing the server. Keep client exports browser and mobile safe.

The Hermes fork adds the `hermes` driver. Its
[adapter](../../apps/server/src/orchestration-v2/Adapters/HermesAdapterV2.ts) runs `hermes acp` on
the shared ACP adapter, supports several instances and reads credentials from Hermes' own
`HERMES_HOME` (normally `~/.hermes`). An instance's config folder wins over its `HERMES_HOME`
variable, resolved for every reader by
[hermesLaunch.ts](../../apps/server/src/hermes/hermesLaunch.ts). T3 Code never manages Python or `uv`
itself. Updates run through Hermes's own updater or, for self-managed official `stable` checkouts,
Hermes's own `pm` under `UpdateLock` via
[hermesFastUpdate.ts](../../apps/server/src/hermes/hermesFastUpdate.ts) to skip standalone TUI/Web
UI Node builds. Keep Hermes-specific model, mode, compaction and slash-command translation in that
adapter and the [Hermes ACP support](../../apps/server/src/provider/acp/HermesAcpSupport.ts), never
as Hermes branches in orchestration.

## Review boundaries

- Isolate caches, sessions and credentials by instance. Strip unconfigured ambient credentials.
  Scope native IDs to session and thread. Route late updates by subagent. Never settle its parent.
- Pass the thread's authenticated T3 MCP server to the provider. Keep turns running if it's unreachable.
- [Shared processes](../../packages/provider-acp/src/server/SharedAcpProcess.ts) must isolate cwd,
  MCP credentials, cancellation and cleanup. Never put thread credentials in shared env.
  Give `agy` a private process for MCP commands because it keeps them alive past session close.
- Expose only permission modes the provider enforces natively. Never emulate a mode by
  auto-answering approvals. Fall back to Supervised if a saved mode disappears.
  Preserve native option IDs and always allow users to decline.
- Never prompt a native session that is looser than the thread's mode. Some agents fix a session's
  approval bypass when it opens. If the bypass can't be confirmed off, start a fresh native session
  with a context handoff. Fail the turn if a stricter mode does not apply. A logged warning leaves
  the thread claiming a mode nothing enforces.
- ACP agents reach T3 through the
  [`acp-mcp-bridge`](../../apps/server/src/mcp/AcpMcpStdioBridge.ts), whose `fetch` and Hermes both
  end a call at 300 seconds. The bridge sends `t3-mcp-call-limit-ms` so blocking waits
  (`delegate_task` wait, `t3_thread_wait`, `request_secret`) return their timed-out result first.
  Hermes and Antigravity report a summary in place of the MCP result, so the server keeps the ids
  clients read in `McpProviderSessions` and the ACP adapter restores them.
- Advertise only supported capabilities. Plan mode requires plan cards.
  Wait for advertised options. `Default` clears model selection.
- Keep probes passive. Never start MCP, hooks or login in background checks. Update only proven
  installer-owned binaries. Keep uploads outside the workspace.
- Gate Stop on the provider's turn-start signal. Settle pending tools, subagents and requests
  on every exit. Check pending work and listening servers before recycling a process.
- Report quota limits as `usage_limit` with the reset time when known. When the provider tells a
  short rate limit apart, keep the ordinary failure class and set `rateLimited` on the event.
- Bump `updatedAt` on every [manifest](../../apps/server/src/provider/model-manifest.json) edit.
  Replay real recordings through orchestration. Register every adapter in `adapterContract`.
- A captain only talks and coordinates. Leave out T3's general instructions and remove the agent's own
  tools where the provider allows it. Never narrow the modes of the threads it runs.
