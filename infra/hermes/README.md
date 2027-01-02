# Hermes patches

Patches this fork carries against [Hermes Agent](https://github.com/NousResearch/hermes-agent)
itself, for behaviour T3 Code depends on that stock Hermes does not provide. They are here rather
than vendored because Hermes is a separate project on its own release cadence; drop each one once
upstream carries the change.

The server embeds them, and the Hermes panel's Patches tab applies and removes them for you.

`hermes acp`, which T3 Code spawns, is a viewer of the Hermes gateway since Hermes v0.22.1
(2026-10-14): `HermesACPAgent()` builds `GatewayACPAgent` (`acp_adapter/gateway_server.py`), turns
run in the gateway daemon, and the in-process ACP server (`HermesACPAgent` with a `SessionManager`,
`acp_adapter/events.py`'s callbacks) runs only in Hermes's tests. A patch to that server applies
cleanly, passes its tests, and does nothing.

## Versions

`hermes update` follows Hermes `main`, so users' checkouts sit anywhere along it, and one patch
text stops fitting within days. Each patch therefore ships several versions, one directory per
patch, listed in [`patches.json`](./patches.json). Each version records the Hermes commit it was
made and verified against: applied there alone and together with the other patches, and its tests
passed. The server reverses an applied version, or applies the newest version that fits the
checkout, so an older checkout keeps working with an older version. Whenever the manifest changes,
every version other than a patch's newest whose `hermesCommitDate` is more than 30 days old is
deleted.

A patch current Hermes no longer needs, or no longer runs, is retired rather than deleted: it keeps
its entry and every version, with `"retired": true`. The tab lists it only where it is still
applied, offering Remove, and Update Hermes takes it off without putting it back, so a checkout
that has it is never left with changes T3 Code cannot name. Delete the entry once no supported
checkout can still carry it.

T3 Code tells people whose Hermes lacks a patch, unless they removed it. A patch that changes what
Hermes does, rather than what T3 Code can show or how fast it is, sets `"optional": true` and is
only ever put back for someone who had it.

[`added-blobs.json`](./added-blobs.json) lists every file any version ever added, by content.
`hermes update` can drop the patches and leave those files behind, where they would block applying
newer versions; the list lets T3 Code tell them from the user's own files after the version that
wrote them is deleted. The generator appends to it. Never remove entries.

[`hermes-patches.yml`](../../.github/workflows/hermes-patches.yml) keeps the newest versions
current. Every three hours it checks each live (not retired) one against Hermes `main`: it must
apply (alone, or on the patches before it when it builds on them), must not reverse-apply (which
means upstream now carries it), must stack in manifest order, and must not fail a patch-relevant
Hermes test that passes on unpatched `main`. A patch that changes `acp_adapter/` must also ship a
test that builds the agent as `hermes acp` does (`HermesACPAgent()` with no arguments, or
`GatewayACPAgent`) or runs `hermes acp` through the `editor` helper of
`tests/acp_adapter/test_gateway_sessions.py`, and no test that forces the in-process server
(`HermesACPAgent.__new__(HermesACPAgent, ...)`, `session_manager=`). Drift files a
`hermes-patch-drift` issue, and the maintainer's resolver (a T3 Code webhook task) answers it with
a PR that adds a rebased version, or deletes a patch upstream made obsolete, and applies the 30-day
rule. To run the same check locally against a clean Hermes checkout outside `~/.hermes` (Hermes's
test guard fails tests run from under it):

```bash
node .github/scripts/hermes-patch-drift.cjs check --hermes <checkout> --state /tmp/state.json
(cd <checkout> && uv sync --locked --python 3.14 --extra all --group dev)
node .github/scripts/hermes-patch-drift.cjs test --hermes <checkout> --state /tmp/state.json \
  --python <checkout>/.venv/bin/python
node .github/scripts/hermes-patch-drift.cjs report --state /tmp/state.json --body /tmp/drift.md
```

Skip the two middle commands for an apply-only check; `report` then reports no test results.

To add a version, rebase the patch onto a newer Hermes commit, save it as
`<patch-id>/<first 12 characters of the commit>.patch`, and list it first under that patch in
`patches.json` with the commit and its UTC committer date
(`TZ=UTC git log -1 --format=%cd --date=format-local:%Y-%m-%dT%H:%M:%SZ <commit>`). A new patch also
needs its id, title, and `neededFor` text there; patch order is the order the tab shows and the
order the patches stack in. Then run `node scripts/generate-hermes-patches.ts`, which rejects an
inconsistent manifest; a server test fails until the generated file matches.

The Patches tab picks the version for you, and is the easier way. To apply one by hand, go through
the versions listed in `patches.json` in order and use the first that both fits and has a
`hermesCommit` your checkout already contains:

```bash
cd ~/.hermes/hermes-agent
git merge-base --is-ancestor <hermesCommit> HEAD && echo contained
git apply --check /path/to/t3code/infra/hermes/<patch-id>/<version>.patch
git apply /path/to/t3code/infra/hermes/<patch-id>/<version>.patch
```

If no version passes both checks, apply a version only when it is the one version that passes
`--check`. When several pass, they can be changing different code, so use the Patches tab,
which refuses when it can't tell them apart.

## `acp-central-ssh-execution`

**Needed by:** a single central T3/Hermes server that executes terminal and file tools on a remote
SSH host without launching T3 or Hermes on that target.

Hermes already has an SSH terminal backend, but its default behavior mirrors local credentials,
skills, and cache into the remote user's `~/.hermes`. Hermes's `terminal.ssh_sync_files: false`
keeps those files on the central Hermes host. This patch lets such a target go without `scp`, and
keeps an ACP session's tools in the profile's remote `terminal.cwd` when T3 reopens the session from
a different project folder: T3's folder is a path on the central host, which the target does not
have.

The gateway runs the tools from its Hermes home's `config.yaml` (and `.env`). Terminal variables on
the T3 provider instance never reach it, and a Hermes with only those set runs its tools on the
central host without saying so. So give each SSH target its own Hermes home and point a Hermes
provider instance at it.

Example `config.yaml` in `~/.hermes/profiles/aeris-core` (configure its model like any profile):

```yaml
terminal:
  backend: ssh
  ssh_host: 192.168.1.5
  ssh_user: aeris
  ssh_key: /home/aeris/.ssh/id_ed25519_aeris_core_fleet
  cwd: /home/aeris/meridian-news-v3-standalone
  ssh_sync_files: false
```

Example provider-instance environment in T3 Code:

```text
HERMES_HOME=/home/aeris/.hermes/profiles/aeris-core
```

The remote target needs only SSH, Bash, and the project toolchain (not even `scp`). It does not need
Node, T3, the Hermes binary, provider credentials, memories, or a `.hermes` directory.

Earlier versions also added the config key itself. Its `2a99d9c5d7` version (`main`,
2026-12-02) is the change in `terminal_backends/`, where upstream moved the terminal backends
(`b85ac0f579`). Its `9dcc0aec47` version (`main`, 2026-12-08) is the same change after upstream made
the SSH backend drop a silent peer (`d2ecc0d4e7`) and kill timed-out commands on the host
(`d64bf48142`). Its `db9f3792a8` version (`main`, 2026-12-10) adds `ssh_sync_files` to the one
`terminal.*` bridge map upstream unified in `hermes_cli/terminal_env.py` (`52dc8158ca`). Its
`4596a3ebbf` version (`main`, 2026-12-16) drops its `terminal_backends/backends.py` change, since
upstream passes `ssh_sync_files` to `SSHEnvironment` itself (`8c3de149ed`). Its `364f658202`
version (`main`, 2026-12-18) drops the `terminal.ssh_sync_files` config key, its env bridge, and
their tests, since upstream now defines and bridges the key on every surface (`9b57a85c8f`); it keeps
the optional `scp` check and the ACP remote-cwd change. Its `c7c285646a` version (`main`, 2026-12-29)
keeps the remote directory in upstream's new `workspace_terminal`, which now decides what a moved
session's terminal does (`592bee29c4`), beside upstream's login-shell handling in the SSH backend
(`466a5a7289`, `5d65b1ea4a`). Two upstream SSH tests stub the `scp` check, so their stubs now take its
new argument.

After applying the patch, stop that home's gateway (`HERMES_HOME=<home> hermes gateway stop`) so the
next `hermes acp` starts one with the patched code, and restart the T3 Code server. Terminal changes
apply to new sessions and when a session is resumed. Configure each approved SSH target as a
separate Hermes provider instance; do not change the default Hermes instance away from local
execution.

## `acp-delegation-progress`

**Needed by:** live progress for the subagents Hermes delegates to, and whole search and MCP tool
results. Without it, `hermes acp` drops the gateway's `subagent.*` events and suppresses
`delegate_task`'s structured arguments and results, so T3 Code parses the readable text and shows
background subagents as idle once dispatched. It also suppresses every other JSON result, and its
readable text cuts a string over 500 characters and a web search over 5,000, so T3 Code never gets the
rest.

The patch keeps the existing human-readable content while exposing `rawInput` arguments and parsed
`rawOutput` results, and projects the gateway's per-child events as bounded snapshots in
`rawOutput.hermesDelegation` on the parent call. The gateway stamps each top-level child's events
with its `delegate_task` call id (`parent_tool_call_id`), so children are never matched by goals,
task indices, or order: overlapping delegations can have identical goals, and unknown or conflicting
ownership is dropped. A nested child (only in a profile that raises `delegation.max_spawn_depth`
above its default of 1) reports through the same call, naming the `parent_id` that spawned it, and
is forwarded only when the call already owns that parent; T3 Code shows it in its parent's thread.
Versions before `27cbcb122ff4` drop nested children. Background children keep reporting after the
turn that spawned them ends.
Registry-forced stalls and worker crashes report a terminal event per child, with the same secret
redaction as other live child progress, so detached work cannot stay falsely active. A child already
gone from the registry is lent a record for that one event; from version `ff2591a04602` (`main`,
2026-11-12) removing the loan leaves the record Hermes keeps to continue that child untouched. A
parent result with `status: "dispatched"` only acknowledges launch; child lifecycle events settle
each subagent. Its `da9c2bd62f` version (`main`, 2026-11-18) is the same change, with its test
pointing the delegation ledger at a scratch profile through `_scope`, which replaced `_db_path`
upstream (`f1cd9b0703`). Its `c700d85c43` version (`main`, 2026-12-01) is the same change after
upstream moved the delegation runtime to `agent/subagents/` (`4ae91d1a13`) and the tool progress
relay to `tools/context.py` (`9c5fe135c6`), which now also carries the running call's id.
Its `2a99d9c5d7` version (`main`, 2026-12-02) is the same change, with its test importing the process registry from
`terminal_backends/` (`ea4f672368`), since Hermes's test suite refuses moved module names.
Its `748600bffe` version (`main`, 2026-12-04) is the same change beside upstream's return-type
annotation for `bound_tool_progress` in `tools/context.py` (`0229d11868`).
Its `28e866ada7` version (`main`, 2026-12-18) is the same change after upstream registers every unit
of a `delegate_task` call before launching any (`03c49b530e`): the finalization observer
now travels in each unit's registration fields (`_unit_fields`) instead of the removed `_dispatch_admitted`,
and its test dispatches through those fields rather than the removed `_dispatch_unit`. From this version a
call is evicted from the viewer's bounded call list only once its children finished (unless every older call
still has one running), and a child past the per-call cap is never recorded as the call's, so a live
background child keeps its progress and its approvals keep naming its call.
Its `0f69cbb382` version (`main`, 2026-12-22) is the same change after upstream removed the in-process
ACP server (`0c43b13594`): `tools.py` lost the edit-diff and snapshot parameters that server used, and the
patch's tests build `GatewayACPAgent()`, which `acp_adapter/entry.py` now constructs directly.
Its `50deabc208` version (`main`, 2026-12-24) is the same change beside upstream's queued fan-outs
(`9f3d4bf261`): the finalization observer travels with each unit's new queue, stop and release hooks. Upstream
now reports a child that never started as finished itself, and the relay's one terminal event per child keeps
that from showing twice. Its `000940c75f` version (`main`, 2026-12-25) is the same change after upstream
removed the queued fan-outs again (`01d014afb4`): the observer sits beside the `never_started` and `children`
hooks upstream kept. Its `e0067c59dc` version (`main`, 2026-12-28) also sends the parsed result of
`web_search`, `search_files` and MCP tools as `rawOutput`, beside the same readable text. Its `eb711742b4`
version (`main`, 2026-12-29) is the same change beside the edited line upstream now reports when a file tool
finishes (`64f8aa80f2`, `16455b5238`, `f4adb7ef4a`).
Progress sent while T3 Code was disconnected is not replayed, but the gateway still hands each
result to the agent in a turn of its own.

Restart the Hermes gateway as well as the T3 Code server after applying the patch: the gateway
publishes the events and must run the patched code. An unpatched gateway sends no call ids, so the
viewer drops every child event. No configuration changes are required.

The patch's `tests/acp_adapter/test_gateway_delegation_progress.py` and `test_delegation_tools.py`
build the agent as `hermes acp` does and drive the real executor, child relays, event stream, stale
monitor, and background worker. Run them with `tests/gateway/test_local_viewer_events_turn.py` in a
scratch checkout with an isolated `HERMES_HOME` and `PYTHONDONTWRITEBYTECODE=1`, never in the live
install.

## `acp-editor-delegation`

**Needed by:** subagents that answer inside the turn, and subagents that launch their own, as
Claude's do. Stock gateway sessions run every top-level `delegate_task` in the background: the
parent ends its turn, and the results come back in a turn the gateway runs later. Stock children
cannot delegate, because `delegation.max_spawn_depth` defaults to 1 and is profile-wide.

T3 Code asks for both in `initialize` (`clientCapabilities._meta.hermes.delegation`:
`foreground`, `maxSpawnDepth`), and `hermes acp` passes them to `session.create` as `delegation`
only when the gateway lists that field, so an older gateway is never sent it. In such a session:

- `delegate_task` takes `background`, chosen per call like Claude's `run_in_background`. The
  default (`false`) waits for the children inside the call, so the parent answers in the same turn.
  Stopping the turn stops them, as it already does for an orchestrator child's workers.
  `background: true` detaches them as before. A profile set to `delegation.gateway_mode: inline`
  keeps joining every call.
- Subagents nest up to the requested depth. The profile's `max_spawn_depth` is a floor, not a cap:
  its default of 1 is a default for chat sessions rather than a user choice, and capping by it would
  make the setting do nothing on a default profile. To keep a profile's editor sessions flat, set
  `delegation.orchestrator_enabled: false`, which still makes every child a leaf.

Both settings freeze into the session when it is created, so only sessions created after the patch
is applied and the gateway restarts get them. Verified against hermes-agent `eaac327fac2c` (`main`,
2026-11-12), alone and after the other patches. Its `da9c2bd62f` version (`main`, 2026-11-18)
refuses a malformed `delegation` with `AuthorityRefusal`: upstream removed `hermes_state_runtime`
with the old session store (`be3d6affc8`), so the earlier version applies but fails the request. Its
`a15b971039` version (`main`, 2026-11-24) is the same change beside the `client` field upstream added
to the generated gateway contract's `CanonicalCreateParams` (`fe6b7dc93d`). Its `c700d85c43`
version (`main`, 2026-12-01) is the same change after upstream split `tools/delegate_tool.py` into
`agent/subagents/` (`4ae91d1a13`) and `tools/delegate_task_tool.py` (`8f1cc846c5`): the session's
settings move to `agent/subagents/session_delegation.py`, and the model's `background` choice to
`tools/delegate_task_tool.py`. Its `2a99d9c5d7` version (`main`, 2026-12-02) is the same change in `tools/toolsets.py`, where
upstream moved `toolsets.py` (`2c25d8f5e6`). Its `0bdba42813` version (`main`, 2026-12-04) is
the same change beside the `project_id` field upstream added to `session.create`'s parameters
(`2824e62cc2`). Its `9dcc0aec47` version (`main`, 2026-12-08) is the same change after upstream
built agents for a session with the user's computer (`72e16ec21f`): the session's delegation scope
joins `user_device_build_scope` around the agent build, and the session's `delegate_task` schema
is applied after the `device` parameter. Its `ed5af24985` version (`main`, 2026-12-19) is the same change
beside upstream's `session/close` fencing, which now adopts a created session with `allow_open=True`
(`5bf6b8c7ff`). Its `ba047d225c` version (`main`, 2026-12-20) is the same change after upstream gave a
computer-use-only agent the desktop notebook tool definition (`e94357b6c4`): the session's `delegate_task`
schema is applied after that mapping. Its `0f69cbb382` version (`main`, 2026-12-22) is the same change
beside the `request_id` upstream now passes to `delegate_task`, so a resent call returns its original receipt
(`113c022353`). Its `50deabc208` version (`main`, 2026-12-24) is the same change beside the `fail_fast` argument
upstream now passes there (`9f3d4bf261`). Its `000940c75f` version (`main`, 2026-12-25) is the same change
after upstream removed that argument (`01d014afb4`). Its `bf905263d8` version (`main`, 2026-12-28) is the same
change beside the longer wait upstream gave the calls that start an editor's MCP servers (`851f129ddd`,
`b7febd05e6`). Its `92c0b28d45` version (`main`, 2026-12-29) also registers `background` with Hermes's
argument check: earlier versions honour the parameter but have the result tell the model it is "not a
parameter of delegate_task and was probably ignored". Its `355036fdea` version (`main`, 2026-12-31) is the same
change after upstream moved the check that a toolset list leaves a subagent some tool into `_cap_gives_tools`
(`cf37294273`), which also judges a plugin's list. It also lets a nested subagent continue a child it launched:
earlier versions check `action="continue"` against the profile's depth only, and refuse it. The patch's `tests/acp_adapter/test_gateway_editor_delegation.py` drives a real gateway daemon and a
real `hermes acp` process against a loopback model, covering foreground and background calls, a
stock editor, each depth case, and a stop during a foreground call. Run it in a scratch checkout, as
for `acp-delegation-progress`.

## `acp-subagent-approvals`

**Needed by:** approvals that show under the subagent that asked, as Codex's do. A subagent that
runs while its parent's turn is open (a foreground call from `acp-editor-delegation`, or any call
under `delegation.gateway_mode: inline`) already asks on its parent's approval route, so stock
`hermes acp` sends its dangerous-command or edit approval as an ordinary `session/request_permission`
that names no subagent. T3 Code then shows it as the parent's own.

The patch stamps the asking child's `subagent_id` on the gateway's approval prompt, and the viewer
sends it as `_meta.hermes.subagent` on the permission request: `subagentId`, plus `toolCallId`, the
`delegate_task` call whose `hermesDelegation` updates report that subagent, when the viewer saw it
start (it needs `acp-delegation-progress`). A nested subagent is named the same way and reports on
its top-level ancestor's call. T3 Code hangs the approval off that subagent's row in the parent's
thread.

A background subagent that asks after its parent's turn ended has no one to ask, as before: Hermes
denies the edit, or holds the command pending and the subagent never runs it. Restart the Hermes
gateway after applying the patch. The patch's `tests/acp_adapter/test_gateway_subagent_approvals.py`
drives a real gateway daemon and `hermes acp` process, covering a child, a grandchild, the parent's
own approval, and a background child. Run it in a scratch checkout, as for `acp-delegation-progress`.

The patch is listed last. Its `ca4360692055` version applies alone and after the patches made
before `acp-subagent-model-continue`. Its `90d6b98fd8` version (`main`, 2026-11-06) is the same
change on top of every other patch, including `acp-subagent-model-continue`, which changes the same
child run, and applies only after them. Its `466591fe65` version (`main`, 2026-11-09) is the same
again on newer `main`, its `a2fa0a4b64` version (`main`, 2026-11-10) is the same again on top of
that patch's `a2fa0a4b64` version, and its `9373dc1e31` version (`main`, 2026-11-11) is the same on
newer `main` and that patch's `9373dc1e31` version. That version also stacks unchanged on that
patch's `56ac7b5d51` and `eaac327fac2c` versions. Its `ff2591a04602` version (`main`, 2026-11-12)
is the same on newer `main` and that patch's `ff2591a04602` version. Its `c700d85c43` version
(`main`, 2026-12-01) is the same on upstream's `agent/subagents/child_run.py` (`4ae91d1a13`) and that
patch's `c700d85c43` version. Its `2a99d9c5d7` version (`main`, 2026-12-02) is the same in `approval/gateway_wait.py`, where
upstream moved the approval gate (`074383f218`), on the `2a99d9c5d7` versions of the patches before it.
Its `c6cb6ebd52` version (`main`, 2026-12-07) is the same change after upstream raised every gateway
approval card through `GatewayACPAgent._ask_card`, which closes the card when the prompt settles
elsewhere (`48e5655532`): the subagent `_meta` now passes through that helper to
`request_permission`. Its `fbf419de31` version (`main`, 2026-12-16) is the same change after
upstream gave `delegated_child_context` a keyword-only `delegation_id` that keeps a child's
execute_code kernels across compression (`9da81b60af`, `41ded8e316`): `subagent_id` is now a
keyword beside it. Its `28e866ada7` version (`main`, 2026-12-18) is the same change beside upstream's
restored-prompt deadline stamps in `gateway/session_pending_controls.py` (`ffd59c92cb`). Its `eb711742b4`
version (`main`, 2026-12-29) is the same change after upstream let an approval end with the call that asked
for it (`41961e6d5e`): a request that already ended is still never shown. Its `a0a2b9da45` version
(`main`, 2027-01-01) is the same change after upstream announced each approval card with a `tool_call`
before asking (`81c4ea5d89`): the subagent `_meta` stays on the permission request only.

## `acp-fast-mode`

**Needed by:** the Fast Mode toggle for Hermes models. Stock Hermes applies `/fast` only in its CLI,
TUI, and gateway, never in ACP sessions, and sends fast-mode parameters only to the first-party
endpoints that bill for them, so a proxy that forwards `service_tier` (such as CLIProxyAPI) never
gets it.

The patch adds a per-session `fast_mode` ACP config option (`on`/`off`). `hermes acp` is a viewer
of the Hermes gateway, so the option becomes that session's `/fast` on the gateway, which applies
it through the same route gate as `/fast` on each turn. The gateway forgets a session's `/fast`
when it restarts or the conversation resets, so the choice is sent again before every prompt. It
is deliberately not advertised in `configOptions`, since Zed would render it in place of the model
picker; instead, picker rows whose route takes fast mode carry `_meta.hermes.fastMode: true`, which
is how T3 Code knows where to offer the toggle. It also lets a custom endpoint opt in:

```yaml
custom_providers:
  - name: cliproxyapi
    base_url: http://localhost:8317/v1
    capabilities:
      fast_mode: true
```

Applying the patch from T3 Code's Patches tab writes that opt-in for every custom endpoint whose
root identifies as CLIProxyAPI (an unauthenticated `GET /` answering `"CLI Proxy API Server"`), with
a trailing `# added by T3 Code` marker; removing the patch deletes only marked flags. Applying it
with `git apply` leaves `config.yaml` alone.

The opt-in covers `service_tier: priority` (OpenAI and xAI models) only. Anthropic's `speed: fast`
is a Messages API parameter, and custom endpoints speak chat completions, so Claude models behind a
proxy stay ungated.

Hermes now advertises its own session-scoped **Service tier** picker in `configOptions` (upstream
`42500a10d9`), shown only on routes the fast-mode gate admits. The patch keeps `fast_mode` beside it:
T3 Code's toggle still needs the per-row `_meta` tags, the per-prompt re-pin, and the endpoint
opt-in, which also makes that picker appear for an opted-in proxy. Verified against hermes-agent
`27cbcb122f` (`main`, 2026-11-04), alone and after the other patches. Its `ff2591a04602` version
(`main`, 2026-11-12) is the same change, with its test's stand-in runner given the per-profile
channel config lookup upstream's `/model` now reads (`8da8ca8d7a`). Its `0e8e42164063` version
(`main`, 2026-11-18) is the same change on upstream's `fallback_model_state` picker fallback
(`730d593fe3`) and the `tier` argument its route gate now takes (`786314cef1`). Its `model_state`
hunk starts below the `def` line, which `acp-model-picker-reuse` renames, so it still reverses with
that patch installed. Its `e6b00677ca` version (`main`, 2026-12-26) is that same text, still correct
there. Its `bf905263d8` version (`main`, 2026-12-28) is the same change beside the
editor MCP wait constant upstream added to `acp_adapter/gateway_server.py` (`851f129ddd`). Its `eb711742b4`
version (`main`, 2026-12-29) is the same change beside the failed-turn helper upstream added there
(`73848b5b27`).

Restart the Hermes gateway and the T3 Code server after applying the patch: the gateway runs the
fast-mode gate and the endpoint opt-in. The patch's `tests/acp_adapter/test_fast_mode.py` drives the real config, gate,
ACP gateway viewer, and gateway session controls, with only the model inventory and the model call
stubbed; run it with the rest of `tests/acp_adapter/` in a scratch checkout, as for
`acp-delegation-progress`.

## `acp-reasoning-once`

**Needed by:** Hermes reasoning that appears only as reasoning. With `display.show_reasoning` on,
the gateway adds the turn's last reasoning to the start of the final reply as a `💭 **Reasoning:**`
code block for messaging platforms. Local viewers skip that block because they already stream
`reasoning.delta`. ACP sessions were kept as an exception on the assumption that editors have no
reasoning event, but the ACP gateway bridge streams `reasoning.delta` as thought chunks. A
reasoning model's ACP reply therefore repeated its reasoning as reply text. Because that final text
no longer began with what had streamed, the bridge also sent the whole reply a second time.

The patch removes the ACP exception. Verified against hermes-agent `ff2591a046` (`main`,
2026-11-12), alone and after the other patches, where it also keeps the block out of the separate
reasoning message upstream sends after a streamed reply. Its `ae2a81ccc00e` version (`main`, 2026-11-16) removes it
from `_show_reasoning_for_source`, where upstream moved it; that check now also stops a reply's live
deltas when reasoning shows, so without the patch an ACP session with `show_reasoning` on would also
stop streaming its answer. Its `da9c2bd62f` version (`main`, 2026-11-18) is the same, after upstream
renamed the store refusal that check caught. Its `e6b00677ca` version (`main`, 2026-12-26) is that same
text, still correct there. Its `bf905263d8` version (`main`, 2026-12-28) is the same, beside a constant upstream added above that check (`559dd3bcf4`). Its `2ffd0f13a1` version (`main`,
2026-12-30) is the same, above the public pull request check upstream added there (`fb9a6a2bb2`). Restart the Hermes gateway after applying it. Run
the patch's `tests/gateway/test_local_viewer_reasoning.py` in a scratch checkout, as for
`acp-delegation-progress`.

## `acp-lost-turn-refusal`

**Needed by:** recovering a Hermes session after a gateway restart loses a turn. Hermes fences the
lost turn as `unknown` and refuses each later ACP prompt until someone sends
`/discard <admission>`. T3 sends that discard itself when the user's next message is refused
unsubmitted, then resends the message. Stock `hermes acp` only re-reads the fence when the prompt
reconnects, after its own fence check. So the first prompt after a restart is queued behind the lost
turn while ACP reports it failed. The discard then runs it without the prompt open.

The patch refuses a prompt whose reconnect just adopted a lost turn, and withdraws its own input if
it is queued behind a lost turn before refusing. Either way the refusal says nothing was submitted.
Without it, T3 discards the lost turn so the queued input runs once, and shows its reply as a
continuation instead of resending it. Verified against hermes-agent `d02acbd703` (`main`,
2026-12-21), alone and after the other patches. New `hermes acp` processes pick it up; restarting the gateway is not required. Run the
patch's `tests/acp_adapter/test_gateway_queued_unknown.py` in a scratch checkout, as for
`acp-delegation-progress`.

## `acp-launch-yolo-resume`

**Needed by:** Full access on an existing Hermes thread. T3 Code launches `hermes acp` with
`HERMES_YOLO_MODE=1` for Full access, and a runtime-mode change relaunches it and reopens the
session. Stock Hermes freezes that flag into a session's policy only when `session.create` makes
it, so a reopened session keeps the approval mode it was created with: switched to Full access it
keeps asking for approval, and its subagents (which cannot ask) keep denying dangerous commands;
switched away it would keep approving everything, so without the patch T3 Code moves the thread to
a fresh Hermes session instead. Plan mode on a Full access thread is such a switch.

The patch sets the session's `/yolo` on the gateway (`config.set yolo`) whenever `hermes acp`
loads, resumes, or forks a session: on under `HERMES_YOLO_MODE`, off otherwise. It is the same
persisted, session-scoped bypass as `/yolo` in the TUI, so it survives a gateway restart and
covers the session's subagents. A gateway that refuses it fails the reopen instead of running in
the wrong mode.

Verified against hermes-agent `27cbcb122f` (`main`, 2026-11-04), alone and after the other patches.
Its `da9c2bd62f` version (`main`, 2026-11-18) is the same change, with its test run outside the
checkout as upstream's gateway-authority tests now are. Its `2a99d9c5d7` version (`main`, 2026-12-02) is the same change, with
its test reading the session's `/yolo` from `approval.gate` (`074383f218`). Its `951eee5fbe` version (`main`,
2026-12-18) is that same text, still correct there. Its `ed5af24985` version (`main`,
2026-12-19) is the same change after upstream's `session/close` fencing (`5bf6b8c7ff`): a reopen or fork
still adopts with `allow_open=True`, which clears an earlier close, and then pins `--yolo`. Its `0f69cbb382`
version (`main`, 2026-12-22) is the same change beside the transcript replay upstream moved to
`acp_adapter/history.py` when it removed the in-process server (`0c43b13594`). New `hermes acp` processes pick it up;
restarting the gateway is not required. Run the patch's
`tests/acp_adapter/test_gateway_launch_yolo_resume.py` in a scratch checkout, as for
`acp-delegation-progress`.

## `acp-editor-clarify`

**Needed by:** Hermes asking a clarifying question that T3 Code shows as a question card with
choices. Stock Hermes leaves its `clarify` tool out of ACP sessions (the `hermes-acp` toolset), so
Hermes asks in its reply and the user answers with a new message. The gateway viewer can already
answer `clarify` (as an `elicitation/create` form when the client advertises `elicitation.form`),
but the tool policy never offered it.

The patch has `hermes acp` tell the gateway, at `session.create`, that its editor answers forms
(`editor.clarify`, sent only to a gateway that advertises `acp-editor-clarify-v1`). The gateway
then adds `clarify` to that session's tools, and keeps it when it refreshes the session's tools
from the profile. Editors without form elicitation get the stock toolset. `agent.disabled_toolsets:
[clarify]` still turns it off. Only sessions created after the patch get the tool. T3 Code hides
the `clarify` tool call itself, since the question already shows as its own card.

Verified against hermes-agent `44ec783afd` (`main`, 2026-11-06), alone and after the other
patches. Its `90d6b98fd8` version (`main`, 2026-11-06) is the same change on top of
`acp-editor-delegation`, which edits the same `session.create` call, and applies only after it;
its `981791d9d4` version (`main`, 2026-11-07) is the same again on current `main`; its
`227845ae31` version (`main`, 2026-11-14) adds the capability after upstream's
`session-list-cursor-v1`; its `da9c2bd62f` version (`main`, 2026-11-18) refuses a malformed
`editor.clarify` with `AuthorityRefusal`, upstream's name for the store refusal since `be3d6affc8`;
its `a15b971039` version (`main`, 2026-11-24) adds the capability after upstream's
`client-identity-v1` and `client-activity-v1` (`dcc20cede9`); its `c700d85c43` version (`main`,
2026-12-01) is the same change on `acp-editor-delegation`'s `c700d85c43` version; its `2a99d9c5d7`
version (`main`, 2026-12-02) is the same on that patch's `2a99d9c5d7` version; its `9dcc0aec47`
version (`main`, 2026-12-08) is the same on that patch's `9dcc0aec47` version, after upstream closed
an editor's approval card when the prompt settles elsewhere (`48e5655532`); its `111c23a347` version
(`main`, 2026-12-17) adds the capability after upstream's `slash-exec-attachments-v1` (`0aa5ca03ed`);
its `ed5af24985` version (`main`, 2026-12-19) is the same on `acp-editor-delegation`'s `ed5af24985` version; its
`bf905263d8` version (`main`, 2026-12-28) is the same after upstream moved the client's own toolsets to
`client_surface_toolsets` (`a04f590095`) and gave `session.create` a longer wait (`851f129ddd`).
Restart the Hermes gateway after applying it: the gateway decides the session's tools.
Run the patch's `tests/acp_adapter/test_gateway_editor_clarify_toolset.py` in a scratch checkout,
as for `acp-delegation-progress`.

## `acp-terminal-output`

**Needed by:** a Hermes shell command's output while it runs. Stock Hermes projects only a tool's
start and its result to ACP viewers, so a command's card stays empty until it finishes.

ACP v1 has no update that appends to a tool call (`content` replaces the card), so the patch uses
the convention codex-acp and claude-agent-acp use for an editor that advertises
`clientCapabilities._meta.terminal_output: true`, as T3 Code and Zed do: `tool_call_update`
frames carrying `_meta.terminal_output` (`terminal_id`, `data`), then `_meta.terminal_exit`. Zed
creates the terminal only from a `tool_call`, so before a call's first output the patch announces
the call again (editors upsert it) with `_meta.terminal_info` and a `terminal` content block. A
client without the capability sees no change. The result still arrives as the call's content when
it completes and replaces the live view.

A foreground `terminal` command's drained output is teed, as the gateway's new `tool.output`
event, to the running call's viewers: at most four batches a second, whole lines only, newest 8 KiB
of a flood, with the result's own secret redaction. Colour is kept unless an escape sequence split
a secret, and the shell wrapper's marker lines are cut. Streaming stops for the rest of a command
once its output shows `PRIVATE KEY` (any PEM, OpenSSH or PGP private-key header), since a key spans
lines. Since the `064c0c9df2` version, a line the size limit cuts is dropped rather than shown from
the cut: redaction needs the whole secret, so earlier versions could show the end of one. Turns run
by a managed worker (bypass sessions, or `gateway.managed_workers`) do not stream yet.

Verified against hermes-agent `53a6ced422` (`main`, 2026-11-06), alone and after the other patches.
Its `90d6b98fd8` version (`main`, 2026-11-06) is the same change on top of `acp-editor-delegation`
and `acp-editor-clarify`, and applies only after them. Its `778dc708c2` version (`main`,
2026-11-14) is the same change beside the MCP form asker upstream now binds around each tool call.
Its `da9c2bd62f` version (`main`, 2026-11-18) tees output only after the collector cuts the
cwd-fallback line a sandbox backend prints ahead of the command (`065f5abbb3`), so that line is
never streamed. Its `502009cc3f` version (`main`, 2026-11-19) is the same change beside the faster
early poll upstream gave the command wait loop (`704705ba8d`). Its `084fe447a3` version (`main`,
2026-11-30) is the same again after upstream moved the MCP form asker to `tools/mcp/` (`775a797e2a`).
Its `c700d85c43` version (`main`, 2026-12-01) binds the `tool.output` sink in `tools/context.py`,
which took `agent/tool_progress_relay.py` (`9c5fe135c6`), and stacks on the `c700d85c43` versions
of `acp-editor-delegation` and `acp-editor-clarify`. Its `2a99d9c5d7` version (`main`, 2026-12-02) moves the tee to
`terminal_backends/` (`b85ac0f579`) and reads output after upstream's exact-value secret scrub and
closing-control-line cut (`64b8e502e0`, `44340e89a7`), so a masked sudo password is never streamed.
That collector holds back each trailing line break in case the wrapper's control line follows it, so
it also tells the live view when a held break ends a line; without that, a command that prints a line
and then waits never streams it. Its `d2cf716470` version (`main`, 2026-12-04) is the same change after
upstream built the output collector only once a spawn's exit fence is settled (`5b57cb7aac`) and moved
the MCP form asker to `tools/mcp/elicitation.py` (`b0f050c201`).
Its `748600bffe` version (`main`, 2026-12-04) is the same change after upstream dropped `Iterator`
from `tools/context.py`'s imports (`0229d11868`): its live-output binder is annotated with
`Generator`, as upstream's progress binder now is.
Its `ba7b9d22ec` version (`main`, 2026-12-06) is the same change after upstream recorded the
checkouts tools called from `execute_code` work in around each tool call (`2a48d4163c`), in the
same `with` that binds the live-output sink.
Its `9dcc0aec47` version (`main`, 2026-12-08) is the same change after upstream fired `on_tool_start`
just before that `with` (`2b76d088da`), and stacks on the `9dcc0aec47` versions of
`acp-editor-delegation` and `acp-editor-clarify`.
Its `7243d96d4d` version (`main`, 2026-12-18) is the same change after upstream replaced the data-use
collector in that `with` with one that carries all of a call's dispatch facts (`b3b4d4ab1a`).
Its `0f69cbb382` version (`main`, 2026-12-22) is the same change after upstream moved that `with` into the
dispatch step SDK execution wrappers call (`75106a929c`).
Its `bf905263d8` version (`main`, 2026-12-28) is the same change beside the longer wait upstream gave the calls
that start an editor's MCP servers (`b7febd05e6`).
Its `a0a2b9da45` version (`main`, 2027-01-01) is the same change after upstream kept reading the output pipe
of a command that leaves a process running (`2c56b15ad3`): the last batch is sent once that pipe is handed over.
Restart the Hermes gateway and the T3 Code server after applying it: the gateway runs the terminal
tool. The patch's `tests/acp_adapter/test_gateway_terminal_output.py` runs a real command through
the terminal tool, the gateway turn's progress callback and `GatewayACPAgent`; run it in a scratch
checkout, as for `acp-delegation-progress`.

## `acp-active-steering`

**Needed by:** steering a running Hermes turn. A message sent while Claude Code or Codex works
reaches the turn they are running; without this patch T3 Code stops the Hermes turn and starts it
again with the message. Stock Hermes has `/steer` (`session.steer`), but a turn reads a steer only
after a tool batch, so a turn that makes no tool call never sees it and the gateway runs the text as
a later turn of its own. A viewer is never told whether a steer landed, and a `/steer` sent before
the turn starts becomes an ordinary queued prompt.

- A turn reads a steer at its next model call, tools or not: a steer pending when the model answers
  becomes a user message after that answer, and the turn goes on to answer it. When nothing is
  pending then, the turn stops taking steers, so one sent later is refused and its sender sends it as
  the next prompt instead of it waiting unread for some later turn. The next turn takes steers again.
- `hermes acp` advertises `_meta.hermes.steer` and serves `_hermes/steer`. It steers the turn the
  editor's running prompt started, waiting for that turn to start when the steer overtook it, and
  answers `{"steered": true}` once the turn holds the text, `false` when no turn of the editor's took
  it. Unlike `/steer`, it sends no chat text.

T3 Code steers a patched Hermes natively and sends a refused steer as the next turn; without the
patch it keeps interrupt-and-restart steering. Verified against hermes-agent `ca43606920` (`main`,
2026-11-06), alone and after the other patches. Its `c700d85c43` version (`main`, 2026-12-01) is the
same change beside the per-turn tool tally upstream now resets as a turn starts (`ef485b15ce`). Its
`828504a251` version (`main`, 2026-12-09) also closes steer intake when the user's Stop ends the
turn, since upstream's Stop now drops the leftover steer without the drain that closed it
(`1e801ff623`), and updates upstream's steer tests that expect a text-only turn to hand its steer
back. Its `84dbce9988` version (`main`, 2026-12-10) is the same change beside the voice-review
effort upstream now clears as a turn starts (`62f6ce09dd`). Its `f5f0d577f4` version (`main`,
2026-12-12) is the same change after the finite-turn background-completion gate upstream added to
the stop gates (`15ae10a913`); the steer gate still runs last. `acp-unprompted-turns` and
`acp-command-approval` stack on it unchanged. Its `f66040252c` version (`main`, 2026-12-12) is the
same change on upstream's buffered steer parts, which now carry the mode a steer was spoken in
(`3f9bb112ff`), and beside the Stop decision upstream's turn-end settlement now returns
(`e70928564c`). A steer the stop gate delivers after a text answer is framed as upstream frames a
steer after a tool batch, so a spoken one stays a voice aside. Its Stop test reads the settlement,
and upstream's test of asides a voice turn ended before taking opens intake as a running turn has it.
Its `f40cda1702` version (`main`, 2026-12-15) is the same change beside the turn-completion observer
upstream now opens as a turn starts (`2906d8f3f6`); `acp-unprompted-turns` and
`acp-command-approval` stack on it unchanged. Its `7243d96d4d` version (`main`, 2026-12-18) is the
same change beside the shutdown label upstream now keeps on a Stop latched before a turn adopts its
agent (`18740c4a4e`). It also leaves a steer buffered when the turn has no model call left
(iteration budget spent, or a Stop requested), as upstream's finite-turn gate does, so the finalizer
hands it back as the next prompt instead of the turn taking it with nothing left to answer it.
Its `ed5af24985` version (`main`, 2026-12-19) is the same change after upstream advertised `session/close`
(`2c2e5810f4`) and counted in-flight submits per session instead of keeping a set (`5bf6b8c7ff`):
`initialize` keeps the `close` capability beside `_meta.hermes.steer`, and a steer still waits while a
submit for its session is in flight. `acp-unprompted-turns` and `acp-command-approval` get versions
for the same initializer and capability lines. Its `84a781747b` version (`main`, 2026-12-22) is
the same change on upstream's steer evidence (`10a3e72f9c`, `1b7b63581f`, `5cb1d70f1f`): a drained
ticketed steer, including the one the text answer's final drain takes, is `sent` until a model
response answers it, and its row stays staged until a request carries it, so a turn that ends first
hands it back unread. Upstream's `test_repair_reanchors_current_turn_user_idx.py` steers a turn it
drives by hand after a `run_conversation` turn, so it now opens intake as a running turn has it.
The viewer's bounded claim map no longer evicts a session's current admission, so a long turn
outlasting hundreds of other turn starts can still be steered. Its `0f69cbb382` version (`main`,
2026-12-22) is the same change beside upstream's `on_steer_drained` plugin hook (`f6ae6d57b8`). A steer
the text answer's final drain takes fires that hook too, at `before_request`, since the turn appends
it as a user row before its next model request, as upstream's other two drains do. Its `d657833cdf`
version (`main`, 2026-12-23) is the same change beside upstream's `begin_turn_steering`, which marks a turn
the user's own words joined (`_turn_user_steered`, `1b468cf314`): a steer refused after intake closed never
joined the turn, so it leaves that mark unset. Its `c1fd8fa5a7` version (`main`, 2026-12-23) is the same
change beside the send id upstream now keeps on each steer (`23cac18d0b`, `3bc9a36f20`): the row a steer
becomes after a text answer carries its id, and a refused steer gets none. Upstream's
`test_steer_leftover_identity.py` steers between turns by hand, so it now opens intake first. Its
`000940c75f` version (`main`, 2026-12-25) drops the classic CLI change and its test, since upstream now queues a
refused `/steer` as the next message itself (`d3a41c3c07`). Its `c7c285646a` version (`main`, 2026-12-29) is
the same change after upstream advertised `embeddedContext` for editor selections (`fd23fb6110`). Its
`355036fdea` version (`main`, 2026-12-31) refuses in `_buffer_steer`, where upstream now queues both a steer
and a redirect sent while a tool runs (`6882f67825`), so a redirect after intake closed is still refused.
Restart the Hermes gateway
after applying it: the gateway runs the turns that read steers. The patch's
`tests/acp_adapter/test_gateway_active_steer.py`
drives a real gateway daemon and a real `hermes acp` process with a loopback model: a steer sent right
after its prompt reaches that turn, which makes no tool call, and one sent after the turn ended is
refused. Run it with `tests/agent/test_steer.py`, `tests/agent/test_steer_stop_finalizer.py` and
`tests/agent/test_steer_replay_prefix.py` in a scratch checkout, as for `acp-delegation-progress`.

## `acp-unprompted-turns`

**Needed by:** a background wake shown as a run of its own. When a background job or subagent
finishes, the gateway runs a turn of its own to hand the result back. If the user's next message is
already queued behind that turn, the gateway runs the wake first, inside the message's ACP request,
and stock `hermes acp` projects both turns into that request with nothing marking where one ends.
T3 Code then showed the wake's reply as part of the queued message's reply.

The patch stamps each update of a turn this `hermes acp` did not submit with
`_meta.hermes.unprompted: true`. It knows its own turns by their admission, or, before the submit's
receipt arrives, by the `input_id` their pending row names. T3 Code shows stamped updates as a run
of their own; without the patch, the wake's reply stays in the queued message's run.

Verified against hermes-agent `ca43606920` (`main`, 2026-11-06), alone and after the other patches.
Its `90d6b98fd8` version (`main`, 2026-11-06) is the same change on top of `acp-active-steering`,
and applies only after it; its `c700d85c43` version (`main`, 2026-12-01) is the same on that patch's
`c700d85c43` version; its `ed5af24985` version (`main`, 2026-12-19) is the same on that patch's
`ed5af24985` version, beside upstream's per-session close state (`5bf6b8c7ff`, `c66caaa2d6`). Its
`e6763a6fd1` version (`main`, 2026-12-31) is the same change beside upstream's handling of malformed
prompt blocks (`1298ce6a24`), and applies alone.
The change is in `hermes acp` only, so new `hermes acp` processes pick it up; restarting the gateway
is not required. Run the patch's `tests/acp_adapter/test_gateway_unprompted_turn.py` in a scratch
checkout, as for `acp-delegation-progress`.

## `acp-command-approval`

**Needed by:** approval before each shell command in Supervised and Auto-accept edits threads, as
Claude Code asks before each Bash command. Stock Hermes asks an ACP editor before file edits and
before commands it flags as dangerous, but runs every other `terminal` command unasked, so a model
that writes a file with `printf … > file` skips the approval T3 Code's policy requires.

T3 Code advertises `clientCapabilities._meta.command_approval`, and the patched viewer records it
in the session's editor policy when `session/new` creates the session. That session's own turns
then ask before every `terminal` command and `execute_code` script whenever its mode is Default or
Accept Edits. Don't Ask runs them unasked, as it does its edits. Each command reaches T3 Code as a
command approval that its policy answers. "Allow for session" covers that one command, and no
grant is written to `config.yaml`. The guardian LLM of `approvals.mode: smart` never answers in the
editor's place. Delegated subagents and side tasks cannot ask, so they keep Hermes's own rule.

The gateway sends an edit's diff only on its approval request, so under Accept Edits or Don't Ask
(Auto-accept edits and Full access in T3 Code) a write that runs unasked showed no diff. The
patched viewer puts the change its arguments make on the write's card, and says so in `agentCapabilities._meta.command_approval`. T3 Code sets the session's
mode from its approval policy only when Hermes says so; with stock Hermes it leaves the session in
Default, and its policy answers each edit.

Only sessions created after the patch is applied ask before commands; an existing thread keeps
Hermes's own rule. Verified against hermes-agent `ca43606920` (`main`, 2026-11-06), alone and
after the other patches. Its `90d6b98fd8` version (`main`, 2026-11-06) is the same change on top of
`acp-editor-delegation`, `acp-editor-clarify`, `acp-terminal-output` and `acp-active-steering`, and
applies only after them; its `981791d9d4` version (`main`, 2026-11-07) is the same again on current
`main`; its `227845ae31` version (`main`, 2026-11-14) adds the capability after upstream's
`session-list-cursor-v1`, and stacks unchanged on `acp-terminal-output`'s `778dc708c2` version;
its `d1b46d718f` version (`main`, 2026-11-15) is the same again after upstream made answers to a
command the hardline scan could not finish one-shot, and keeps that rule for editor commands too;
its `4162ecf11f` version (`main`, 2026-11-15) is the same again after upstream made an `osascript`
program that can discard unsaved work one-shot too; its `da9c2bd62f` version (`main`, 2026-11-18)
is the same again with upstream's `AuthorityRefusal`; its `a15b971039` version (`main`, 2026-11-24)
adds the capability after upstream's `client-identity-v1` and `client-activity-v1` (`dcc20cede9`);
its `64a0dbbced` version (`main`, 2026-11-29) is the same again after upstream denied every approval
a detached fork (background review, side question, plugin fork) would ask a human for
(`17ce5d9af2`), and keeps the editor's per-command approval off in such a fork, so it runs commands
by Hermes's own rule instead of having each denied; its `c700d85c43` version (`main`, 2026-12-01) is
the same again on the `c700d85c43` versions of the patches it builds on; its `2a99d9c5d7` version
(`main`, 2026-12-02) is the same again in `approval/gate.py` and `approval/context.py`, where upstream
moved the approval gate (`074383f218`); its `9dcc0aec47` version (`main`, 2026-12-08) is the same
again on the `9dcc0aec47` versions of the patches it builds on, after upstream ran `device="user"`
tool calls on the user's computer (`7887037d80`) and closed an editor's approval card when the prompt
settles elsewhere (`48e5655532`); its `4596a3ebbf` version (`main`, 2026-12-16) is the same change
after upstream tagged a command approval with the named SSH machine it runs on (`8c3de149ed`); its
`111c23a347` version (`main`, 2026-12-17) adds the capability after upstream's
`slash-exec-attachments-v1` (`0aa5ca03ed`) and `acp-editor-clarify`'s `111c23a347` version; its
`ed5af24985` version (`main`, 2026-12-19) keeps the `session/close` capability upstream now advertises
(`2c2e5810f4`) beside its `command_approval` flag; its `ba047d225c` version (`main`, 2026-12-20) is the
same change after upstream built the gateway approval card in `_gateway_command_prompt`, naming where the
command runs and what its sandbox can reach (`f9a7fa4855`, `48a408bb67`), and withheld Always in shared
chats that opt out (`67ed59291f`). An editor's command still never offers Always, on top of that rule.
Its `0f69cbb382` version (`main`, 2026-12-22) is the same change after upstream removed the in-process ACP
server (`0c43b13594`), and with it the `edit_diff` parameter of `build_tool_start` that showed a write's
diff on its card: the patch now carries that parameter itself. Its `d657833cdf` version (`main`, 2026-12-23)
is the same change after upstream's approval gate learned to show cards for scheduled jobs (`a6f629b976`)
and moved the card's sandbox facts to `approval/boundary.py` (`a43cbad2e4`). Its `e6b00677ca` version
(`main`, 2026-12-26) is the same change after upstream's approval cards learned to carry a guarded file
write's diff (`18585f05a9`). It also makes "Allow for session" cover only the exact command or
`execute_code` script the editor was shown: earlier versions saved it under Hermes's own flag, so it also
covered other commands with that flag, and every later script. Its `bf905263d8` version (`main`, 2026-12-28)
is the same change beside the longer wait upstream gave the calls that start an editor's MCP servers
(`851f129ddd`, `b7febd05e6`). Its `c7c285646a` version (`main`, 2026-12-29) is the same change after
upstream advertised `embeddedContext` for editor selections (`fd23fb6110`). Its `5374f28e17` version
(`main`, 2026-12-30) is the same change beside upstream's `approvals.ask_in_local_turns` opt-in for
whole-script approval in local turns (`ddfdab1b0b`, `63411cb869`).
Restart the Hermes gateway after applying it: the gate runs there. Run the
patch's `tests/acp_adapter/test_gateway_command_approval.py` in a scratch checkout, as for
`acp-delegation-progress`.

## `acp-subagent-model-continue`

**Needed by:** choosing a subagent's model, and sending a finished subagent a follow-up, as Claude's
`Agent` model and `SendMessage` do. Stock `delegate_task` reserves `model` (children run on
`delegation.model` or the parent's model). Hermes `main` from 2026-11-12 has its own
`delegate_task(action="continue")` (`3c336ac979`, kept across gateway restarts by `f21b52fc68`), but
stock `hermes acp` drops the continued run's progress, because the child belongs to the call that
spawned it. It builds on `acp-delegation-progress`, whose viewer file it changes; apply that first.

- **Per-task model.** Each task may name a `model`: an id from the profile's model picker, or
  `<provider>:<model>` when several providers list it. Anything else is a tool error that lists what
  the profile can run, never a child on a guessed endpoint. The parent's own provider keeps its
  endpoint and key; another provider brings its own, resolved as `delegation.provider` is.
  `delegation.model` in `config.yaml` stays the default a task can override. A task naming neither
  runs on its launcher's model, so a nested subagent inherits its owner's. A managed scope
  (`/etc/hermes/config.yaml`) that pins `delegation.model`, `delegation.provider` or
  `delegation.base_url` wins: it is the administrator's policy, so `delegate_task` stops offering
  `model` and refuses a call that names another one. Only the default delegation backend offers it,
  since another backend routes every task itself. A task that names the model its default route already
  runs on keeps that route's endpoint. A continued child keeps its task's model, after a
  gateway restart too.
- **Continue.** Versions before `ff2591a04602` add `continue` to Hermes that has none:
  `delegate_task(action="continue", subagent_id, message)` runs a finished top-level child again on
  its own session, with the same `subagent_id`, child session and stored conversation, in the
  background, and its new answer arrives as a completion message. `list` shows the finished children
  that can be continued, and `steer`/`stop` on one point to `continue`. Finished children are kept
  in the gateway's memory only (the last 64), so after a gateway restart `continue` says the child
  is gone. From `ff2591a04602` the patch uses upstream's `continue` instead.
- **Viewer.** A `continue` call takes over the child it names: the child's new run reports on that
  call, and T3 Code maps it back to the original subagent by `subagent_id`.

Restart the Hermes gateway after applying it: `delegate_task` runs there. Verified against
hermes-agent `90d6b98fd86d` (`main`, 2026-11-06), alone after `acp-delegation-progress` and after
all the other patches. Its `466591fe65` version (`main`, 2026-11-09) is the same change on newer
`main`. Its `a2fa0a4b64` version (`main`, 2026-11-10) is the same change on upstream's shortened
`delegate_task` schema text, with `continue` named in the `action` documentation. Its `9373dc1e31`
version (`main`, 2026-11-11) is the same change on upstream's shorter core tool schemas, whose
prompt-surface token counts it re-baselines. Its `56ac7b5d51` version (`main`, 2026-11-11) is the
same change re-baselined again after upstream deferred `manage_connections` out of the core tool
list. Its `eaac327fac2c` version (`main`, 2026-11-12) preserves upstream's child context assembly
and desktop prompt snapshot while adding continuation on top. Its `ff2591a04602` version (`main`,
2026-11-12) drops its own `continue` for upstream's, keeps a task's `model` in the routing request
upstream re-resolves a continue from after a restart, and keeps the viewer change. Its `ae2a81ccc00e`
version (`main`, 2026-11-16) is the same change, reading delegation config through
`tools.delegate_tool_config`, where upstream moved it (`43dc9a0a28`). Its `da9c2bd62f` version
(`main`, 2026-11-18) is the same change, with its test's stand-in children saving their transcripts
through the storage interface, where upstream's `continue` now reads them. Its `ccd8fab2fa1d`
version (`main`, 2026-11-26) is the same change, with the prompt-surface snapshot re-baselined on
upstream's corrected `delegate_task` text (`8cccef5dea`). Its `c700d85c43` version (`main`,
2026-12-01) is the same change after upstream moved the delegation runtime to `agent/subagents/`
(`4ae91d1a13`) and the `delegate_task` schema to `tools/delegate_task_tool.py` (`8f1cc846c5`), with
the snapshot re-baselined on upstream's schema-stated limits and defaults (`ff63c0c8fd`,
`c5b7339ffa`). Its `2a99d9c5d7` version (`main`, 2026-12-02) is the same change, with its test importing the process
registry from `terminal_backends/` (`ea4f672368`) and the snapshot re-baselined on upstream's current
surfaces. Its `0bdba42813` version (`main`, 2026-12-04) is the same change, with the snapshot
re-baselined on upstream's desktop preview-pane prompt (`07a3fae04e`, `2a0aa64117`). Its `db9f3792a8`
version (`main`, 2026-12-10) is the same change, with the snapshot re-baselined on upstream's
`manage_connections` schema (`322b7d71e5`, `a5de1ff79a`, `a3dd43eddb`). Its `f66040252c` version
(`main`, 2026-12-12) is the same change, with the snapshot re-baselined after upstream moved the
`google-workspace` skill out of the bundled set (`94d7120b67`). Its `4596a3ebbf` version (`main`,
2026-12-16) is the same change, with the snapshot re-baselined on upstream's tool-search text
(`8dd0b8d93b`). Its `c2f4dd97f0` version (`main`, 2026-12-17) is the same change, with the snapshot
re-baselined on upstream's shorter desktop Claude prompt (`1b495bf270`, `9bbd3b36ae`). Its `28e866ada7`
version (`main`, 2026-12-18) is the same change on `acp-delegation-progress`'s `28e866ada7` version, which checks the
child cap before the viewer records ownership. Its `ba047d225c` version (`main`, 2026-12-20) is the same change,
with the snapshot re-baselined on upstream's computer-use prompt text (`829991ce7f`). Its `6bbb0aada3`
version (`main`, 2026-12-22) is the same change, with the snapshot re-baselined on upstream's
`delegate_task` text about the checks a child ran (`7243f028fa`). Its `0f69cbb382` version (`main`,
2026-12-22) is the same change beside upstream's profile-bound routing in `agent/subagents/routes.py`
(`53a255bd15`, `08ce3aa959`), with its test docstring naming `GatewayACPAgent()`. Its `d657833cdf` version
(`main`, 2026-12-23) is the same change, with the snapshot re-baselined on upstream's `tool_search` text for
scheduled jobs (`a6f629b976`). Its `50deabc208` version (`main`, 2026-12-24) is the same change beside the
per-task `key` upstream reserved in `agent/delegation_provider.py` (`9f3d4bf261`). Its `110042b2e1` version
(`main`, 2026-12-25) is the same change, with the snapshot re-baselined on upstream's `browser_exec` text for page
refs (`b3def30087`, `c93b9375f8`). Its `000940c75f` version (`main`, 2026-12-25) is the same change after
upstream dropped the reserved `key` (`01d014afb4`), with the snapshot re-baselined on its follow-through prompt
text (`1b2d193279`, `5b76dc9379`, `f81e41cbb5`). Its `bf905263d8` version (`main`, 2026-12-28) is the same
change, with the snapshot re-baselined after upstream reverted that `browser_exec` text (`258a970f18`,
`70a37e4255`). Its `c7c285646a` version (`main`, 2026-12-29) works with upstream's refusal of a call that
names a `model` or `provider` its tasks would not run on (`2870a0229a`, `f7c34286d4`, `8808ea38da`,
`5be7958960`). A task's own `model` still picks its route, and one the profile cannot run still refuses that
task alone. Where `model` is not offered (a managed pin, another backend, a profile route), upstream's check
replaces the patch's own, so a conflicting name now refuses the whole call instead of its task. Upstream's
`tests/tools/test_delegation_backends.py` expects the per-task rule on the default backend. Its snapshot is
re-baselined on upstream's prompt text for GPT models (`dde78e1f27`). Its `92c0b28d45` version (`main`,
2026-12-29) is the same change, with the snapshot re-baselined on upstream's `browser_exec` text for a
conversation's own tab (`2abbd42ce0`). Its `4a3640ef0b` version (`main`, 2026-12-29) is the same change, with
the snapshot re-baselined on upstream's batch guidance for GPT models (`b405815121`). Its `5374f28e17`
version (`main`, 2026-12-30) is the same change, with the snapshot re-baselined after upstream dropped the
Desktop settings line off non-Desktop prompts (`70474ba541`, `26cde6884e`). Its `e6763a6fd1` version
(`main`, 2026-12-31) is the same change, with the snapshot re-baselined on upstream's `clarify` text about
the background a question needs (`2a64832c56`). Run the patch's
`tests/gateway/test_delegation_task_model.py` and
`tests/acp_adapter/test_gateway_delegation_continue.py`
(which reuses the progress patch's `test_gateway_delegation_progress.py`) in a scratch checkout, as
for `acp-delegation-progress`.

## `acp-http-mcp`

**Needed by:** a fast thread start. The gateway binds an editor's HTTP and SSE MCP servers as it
binds stdio ones, but `hermes acp` never advertised `mcpCapabilities`, so T3 Code gave Hermes its
tools through `acp-mcp-bridge`, a process the gateway starts when the session is created and again
for its first turn: about half a second to two seconds each. The patch advertises
`mcpCapabilities.http` and `.sse`, and T3 Code then sends its MCP server as an HTTP server, with
the `t3-mcp-call-limit-ms` header the bridge sends (Hermes's HTTP client also ends a call at 300 s).
Without the patch T3 Code keeps the bridge.

Verified against hermes-agent `90d6b98fd86d` (`main`, 2026-11-06), alone and after the other
patches. Its `ed5af24985` version (`main`, 2026-12-19) is the same change beside the
`SessionCloseCapabilities` import upstream added (`2c2e5810f4`). Its `0f69cbb382` version (`main`,
2026-12-22) is the same change beside the `AuthenticateResponse` import upstream added (`0c43b13594`).
Its `c7c285646a` version (`main`, 2026-12-29) is the same change beside the `embeddedContext` capability
upstream advertises (`fd23fb6110`).
The change is in `hermes acp` only. The patch's
`tests/acp_adapter/test_gateway_editor_http_mcp.py` drives a real gateway daemon and `hermes acp`:
the model calls an HTTP MCP server's tool, which sees the editor's headers. Run it in a scratch
checkout, as for `acp-delegation-progress`.

## `acp-model-picker-reuse`

**Needed by:** a fast thread start. Every `session/new` reply, mode or model pick and gateway echo
of one carries the model picker, and `hermes acp` built it each time by reading every provider's
credentials (0.2 to 0.7 s, more while builds contend). A new thread's open, its mode pick and their
echoes built it up to four times within a second. With the patch, the builds for one model within
five seconds share one, and `hermes acp` builds the profile model's picker as it starts, so a
session opened later finds the inventory warm. A credentials change shows in a picker at most five
seconds late. No wire change; T3 Code needs nothing for it.

Verified against hermes-agent `90d6b98fd86d` (`main`, 2026-11-06), alone and after the other
patches. Its `da9c2bd62f` version (`main`, 2026-11-18) is the same change beside upstream's
`provenance_meta`, which now reads through the persistence interface. Its `0e8e42164063` version
(`main`, 2026-11-18) is the same change around upstream's `fallback_model_state` (`730d593fe3`); its
rename hunk carries one line less context, so it still applies alone and after `acp-fast-mode`,
which edits the line below it. Its `0f69cbb382` version (`main`, 2026-12-22) is the same change after
`acp_adapter/entry.py` started constructing `GatewayACPAgent()` directly (`0c43b13594`). The change is in
`hermes acp` only. Run the patch's `tests/acp_adapter/test_gateway_model_picker_reuse.py` in a scratch checkout, as for
`acp-delegation-progress`.

## `acp-context-length-reuse`

**Needed by:** a fast thread start on a custom model endpoint whose profile sets no
`model.context_length`. Hermes resolves the model's context window on every agent build: a new
session, its first turn, and the gateway's own lookups. On a custom endpoint each one probes it
(`/models`, the local-server checks, Ollama `/api/show`). An endpoint that publishes no window
answers the same way every time, and one that is slow to answer holds each new thread for the
probes' 3 to 5 s timeouts, often twice. With the patch, the gateway remembers the window per
provider, endpoint and model once every probe of a resolution got an answer. A resolution where a
probe failed (no connection, a timeout, a 5xx or 429) is not remembered, so the next one asks again.
`model.context_length` and per-model `custom_providers` windows still win. A window Hermes persists
(after a context overflow, or from a probe that found one) replaces the remembered one. A server
restarted with a different window shows after the gateway restarts. No wire change; T3 Code needs
nothing for it.

Verified against hermes-agent `c9b20d7bc08d` (`main`, 2026-11-13), alone and after the other
patches. Its `2a99d9c5d7` version (`main`, 2026-12-02) is the same change beside upstream's per-URL probe auth (`782dd9afd5`), and
keys the remembered window on the account the probes send, as upstream now keys their own caches
(`53c6c32fe7`). Its `0bdba42813` version (`main`, 2026-12-04) validates a persisted window with
upstream's relocated `validate_cached_context_length` (`e9a35d70f1`), and never remembers an offline
resolution (the idle context meter's, `model_metadata_http.offline`): it skips the probes, so storing
it would hand the next turn a guess. An offline read still reuses a window a turn remembered. Its
`98dab3df45` version (`main`, 2026-12-08) also keeps a remembered catalog name match a guess: upstream
now records such a match as unconfirmed so it is never saved as the endpoint's window (`6ef8804be7`,
`400d4920ca`), and the memo replays that mark, as it replays a default's, on each reuse. Its
`6c0c00d8fa` version (`main`, 2026-12-10) is the same change beside upstream's relocated llama.cpp
`/props` probe (`63d0b2bfe1`). Its `7243d96d4d` version (`main`, 2026-12-18) is the same change
after upstream moved `parse_context_limit_from_error` to `agent/model_metadata_cache.py`
(`e5e153dfe6`). Its `355036fdea` version (`main`, 2026-12-31) is the same change beside the flag upstream now
keeps for whether the last resolution was unconfirmed (`f0d90ab381`), which a reused window sets as a fresh
one does. Its `0e8d3a41d2` version (`main`, 2027-01-01) reads a persisted window with the caller's credential, as
upstream now keeps one per credential on a local endpoint (`a12e3c4e18`). An offline read no longer uses a
remembered window. It gave the idle context meter the previous server's window after the endpoint was edited,
and finding the entry meant looking the account up, which `a12e3c4e18` rules out because it can load and save a
credential pool. Run the patch's `tests/gateway/test_context_probe_memo_gateway.py` in a scratch checkout,
as for `acp-delegation-progress`.

## `acp-background-processes`

**Needed by:** background commands that stay listed on their thread for as long as they run. A
background `terminal` call completes the moment its process starts, and the gateway tells ACP
viewers nothing when the process ends. Without the patch T3 Code reads processes from the agent's
own tool results: it lists only one Hermes armed a completion wake for (`notify_on_complete`), and
drops every listed one at the next wake, because a wake names no process.

The patch has `hermes acp` report each process a `terminal` call starts as an `_hermes/process`
notification carrying the launching `toolCallId` and the `proc_…` id: `running` once the gateway's
`process.list` (what Hermes Desktop's status stack polls) shows it, then `exited` with `exitCode`
and `reason`. It reads the list every 5 s while it tracks a process, and at once when a turn
starts, since the gateway starts one when a process it was asked to notify about ends. `reason` is
`lost` when the gateway stops listing the process, refuses the read, or fails three reads in a row.
A process the gateway never lists is not reported. That covers a managed worker's (bypass sessions,
or `gateway.managed_workers`): it keeps processes in its own registry, which the daemon refuses to
read, so those sessions keep the stock behaviour.

T3 Code keeps every reported process listed until its own exit report, whatever wakes the agent in
between. `t3_background_wait` still holds a thread only on a process Hermes will wake for. The
gateway does the waking as before; the patch adds liveness, not delivery. Reports are not replayed,
so a process that started before this `hermes acp` attached (before a T3 Code restart, say) is not
listed.

Stop ends them. The patch serves an `_hermes/process_stop` notification that kills each process
reported for the session with the gateway's `process.kill` (Hermes Desktop's per-process Stop, which
does not wake the agent about the kill), and the exits are reported as any other. T3 Code sends it
on Stop, whether a turn is running or has ended, and takes those exit reports as confirmation: when
they do not arrive within 10 s, Stop reports the agent as unresponsive and the processes stay
listed. It sends nothing while Hermes has reported none, so stock Hermes sees no new message, and
Stop there leaves a listed process running as before.

It is a port of kvnloo's gateway version (hermes-agent `fix/acp-gateway-background-process`), which
keeps the wire shape proposed upstream in NousResearch/hermes-agent#130898; drop the patch once
upstream carries it. Verified against hermes-agent `95fc3e668f` (`main`, 2026-11-10), alone and
after the other patches. Its `2a99d9c5d7` version (`main`, 2026-12-02) is the same change, with its test peer importing the
process registry from `terminal_backends/` (`ea4f672368`). Its `53720f7b72` version (`main`, 2026-12-20) is
that same text, still correct there. The change is in `hermes acp` only, so new
`hermes acp` processes pick it up; restarting the gateway is not required. The patch's
`tests/acp_adapter/test_gateway_background_process.py` drives the agent `hermes acp` builds, and
`tests/gateway/test_acp_background_process.py` reads two real processes through a real gateway
owner and stops the one still running.
Run them in a scratch checkout, as for `acp-delegation-progress`.

## `acp-compaction-updates`

**Needed by:** seeing Hermes compact a long conversation on its own. The gateway publishes
`status.update` frames for it (`compacting`, repeated during a long summary, then `compacted`), but
stock `hermes acp` drops them, so the turn only appears to pause.

The patch shows each compaction as one tool call whose id starts with `acp-compaction:`, which T3 Code
renders as a compaction. ACP v1 has no compaction update, and an unknown update could break another
editor; a tool call is valid everywhere. The gateway publishes no end for an attempt that changed
nothing, such as one whose summary would be larger than what it replaces, so the turn's next output ends
that call as failed. A compaction outside a turn is not sent, and `/compress` already has its own reply.

Verified against hermes-agent `e0067c59dc` (`main`, 2026-12-28), alone, and after the other patches
there and at `e6b00677ca`. New `hermes acp` processes pick it up; restarting the gateway is not required.
Run the patch's `tests/acp_adapter/test_gateway_compaction.py` in a scratch checkout, as for
`acp-delegation-progress`.

## `acp-subagent-stop`

**Needed by:** Stop ending the subagents Hermes runs in the background. A detached `delegate_task` child runs
in the gateway, so neither the turn's cancel nor the end of `hermes acp` reaches it: after Stop it goes on
working, and can still change files.

The patch serves an `_hermes/subagents_stop` request. The gateway (`subagent.stop_all`) interrupts every
delegation the session dispatched, as Hermes's own `/stop` does, and waits up to 6 s for them to end. That
also cancels their automatic resumes and keeps their ends from starting a turn, so Hermes does not carry on
after a Stop. The session's processes and other sessions' subagents are left alone. The answer is
`{"stopped": true}` only when none of the session's still runs.

T3 Code sends it on Stop when the session has a background subagent running, once the turn's cancel has
settled, since until then the turn can launch another. Any other answer, or a Hermes without the patch, leaves those subagents marked as possibly still running instead of stopped. T3 Code asks only for
subagents it saw launch, so one that outlived a T3 Code restart is not stopped until another runs beside it.

It builds on `acp-active-steering`, whose `ext_method` it extends; apply that first. A session whose turns run
in a managed worker is refused, since its subagents live in the worker. Hermes's `serve_handler_ledger.json`,
a generated list of every gateway method, is left as it is: its total changes with each method upstream adds,
which would stop the patch from applying, so `tests/hermes_cli/test_serve_handler_ledger.py` fails on a
patched checkout. Restart the Hermes gateway after applying it. Verified against hermes-agent `baf8635867`
(`main`, 2026-12-28), `92c0b28d45` (`main`, 2026-12-29) and `2ffd0f13a1` (`main`, 2026-12-30, beside an import
upstream added in `f8280169ee`), after the other patches. The patch's
`tests/acp_adapter/test_gateway_subagent_stop.py` drives a real gateway daemon and `hermes acp` process with
two sessions, each with a running background subagent. Run it in a scratch checkout, as for
`acp-delegation-progress`.

## `acp-clean-replies`

**Needed by:** replies that hold only what the model wrote. Hermes puts a paragraph break before the first text after a
tool call, for surfaces that print a turn as one stream. `hermes acp` starts a new message there, so the break became two
blank lines at its top. Hermes also sent its notice that a session's editor MCP tools changed as message text, inside the
agent's reply.

The patch leaves the break out where it is added, for a session an editor created, and only when a tool call was shown
since the last text. A blocked call is never shown, and a redirect lands mid-message, so both keep the break. T3 Code
cannot remove it instead: Hermes also streams text the model began with blank lines, and the two look the same. A CLI or
gateway session keeps the break, even when T3 Code opens it.

The notice goes out as an ACP `notice` session update to a client that advertises `session.notices`, as T3 Code does, and
stays message text for any other.

Verified against hermes-agent `eb711742b4` (`main`, 2026-12-29), alone, `4a3640ef0b` (`main`, 2026-12-29), after the
other patches, and `c700d85c43` (`main`, 2026-12-01), alone. Its `e6763a6fd1` version (`main`, 2026-12-31) is the same
change beside upstream's handling of malformed prompt blocks (`1298ce6a24`).
Restart the Hermes gateway after applying it: the gateway runs the turns that add the break. The patch's
`tests/acp_adapter/test_gateway_reply_text.py` drives a real gateway daemon and `hermes acp` process. Run it in a scratch
checkout, as for `acp-delegation-progress`.

## Retired

**`acp-background-reports`** and **`acp-durable-completion-receipts`** hooked Hermes's in-process
ACP server: the first reported background `terminal` processes (`_hermes/process`) and woke the agent
when background work finished (`_hermes/notification`); the second kept a finished subagent's result
pending until a wake turn handed its ids back. Under the gateway viewer neither runs. The gateway
now does both jobs itself: it starts its own turn when a background process or subagent finishes
(`gateway/run_notifications.py`), which T3 Code shows through post-settle continuation, and keeps
async delegation results durable in its own store (`gateway/session_worker_delegation.py`).
`acp-background-processes` reports process status from the gateway viewer instead.

Remove the receipts patch before the one it builds on; the tab shows the second once the first is
off.

## `acp-turn-failure`

**Needed by:** the usage-limit notice, its reset time and automatic resume on a Hermes thread, as Claude and
Codex threads have, and errors that say what failed. The gateway knows why a turn failed (its
`message.complete` carries the `error_surface` Desktop draws its error card from), but `hermes acp` before
`73848b5b27` (`main`, 2026-12-28) answers the prompt with `admitted_turn_failed` and nothing else. Newer
Hermes sends that `error_surface` as `data.error_surface`, without the HTTP status, without the reset time
once a tool has run, and not for a reply recovered from its stored receipt.

The patch adds the reason to that error as `data.hermes.failure`: `kind` (Hermes's own failure code, such as
`rate_limit`, `billing`, `auth`, `timeout` or `context_overflow`), `httpStatus`, `resetsAt` (UTC ISO 8601)
and `provider`. A field Hermes does not know is left out. `resetsAt` is only ever the time the provider
gave (`Retry-After`, a reset header or body field), and is dropped once it has passed. A reply recovered
from its stored receipt carries the same reason.

Two gateway-side changes feed it. The HTTP status of the call that ended the turn now travels with the
result. And once a tool has run, Hermes removes the reset time from the card so Desktop does not offer to
resend the prompt; the patch keeps it as `limit_resets_at`, because T3 Code continues the conversation
instead of resending, and a limit is most often met partway through a turn.

A 429 that Hermes retries past is no failure and reports nothing. Hermes waits out a `Retry-After` of up to
10 minutes between its attempts (`agent.api_max_retries`, 3 by default), so a limit announced that way can
take a while to end the turn. On stock Hermes, T3 Code recognises only the reply in which Hermes says the
usage limit resets later, and shows that limit without a reset time.

CLIProxyAPI answers 503 `auth_unavailable`, with no reset time, once every account is spent. Hermes reads any
503 as an overloaded provider and spends its longer outage retries on it (`agent.auto_recovery_cycles`). T3
Code reports that failure as a usage limit when the proxy's text names `usage_limit_reached`.

Verified against hermes-agent `e6b00677ca` (`main`, 2026-12-26), alone and after the other patches. Its
`eb711742b4` version (`main`, 2026-12-29) adds `data.hermes.failure` beside upstream's `data.error_surface`,
with secrets masked the way upstream masks that field. Its `2ffd0f13a1` version (`main`, 2026-12-30) is the
same, beside the `compression_deferred` result field upstream added (`65a8fe1f9b`). Restart
the Hermes gateway and the T3 Code server after applying or removing it: the gateway works out the reason,
and the `hermes acp` processes T3 Code already started keep their old code. The patch's
`tests/acp_adapter/test_gateway_turn_failure.py` drives a real gateway daemon and `hermes acp` process
against a loopback model that refuses. Run it in a scratch checkout, as for `acp-delegation-progress`.

## `session-reset-policy`

**Needed by:** idle and daily resets of gateway conversations (Discord, Telegram and other chat
platforms). Hermes stopped rotating conversations on timers in `1d5d059410` and now reads nothing
under `session_reset`, so a chat only starts over on `/new` or `/reset`. At startup the gateway
warns about a config that still declares an idle or daily mode and points at the
`hermes-session-reset-policy` catalog plugin, which restores the policy unchanged.

This patch vendors that plugin, [fastfinge/hermes-session-reset-policy](https://github.com/fastfinge/hermes-session-reset-policy)
`0.3.0` (`0f2ea5ad995f`, MIT, its `LICENSE` kept beside it), as a bundled plugin in
`plugins/session-reset-policy/`, so it installs from the Patches tab instead of the plugin catalog.
Its code is the upstream file byte for byte. On the first inbound message past the idle threshold
or the daily boundary, it runs the gateway's own `/new` reset funnel for that conversation: no
timers and no background writes. It reads each profile's `session_reset` block (`mode` `idle`,
`daily` or `both`, `idle_minutes`, `at_hour`) as it was before the removal.

Hermes loads no bundled plugin until it is enabled, so applying the patch from the Patches tab also
adds `hermes-session-reset-policy` to `plugins.enabled` in `config.yaml`, with a trailing
`# added by T3 Code` marker, unless the config already lists it under `plugins.enabled` or
`plugins.disabled`. Removing the patch deletes only the marked entry. Applying it with `git apply`
leaves `config.yaml` alone; run `hermes plugins enable hermes-session-reset-policy` afterwards. The
plugin runs in the gateway, so the gateway needs a restart either way, which the tab offers.

The upstream tests ship as `tests/plugins/test_session_reset_policy.py`, changed only where they
assumed that layout: they find the plugin and the Hermes tree from their own location rather than
`~/.hermes/hermes-agent`; they shift the native home to a sibling of `~/.hermes` (not a directory
inside it, which Hermes's test guard rejects); and the gateway stand-in also carries the profile
scope and `_fire_plugin_session_reset` / `_reset_session_off_loop` bodies that newer `/new`
funnels call. Without those, the funnel tests fail on Hermes `main` while the plugin works. They
run the real `GatewaySessionCommandsMixin` funnel against a real `SessionStore`.

Verified against hermes-agent `2bfa6b07a14a` (`main`, 2026-11-12) and `v0.23.1` (`5037b39c0fbc`):
the tests pass (40) on both, and nine of them fail when `_maybe_reset` is stubbed out. Its
`778dc708c2` version (`main`, 2026-11-14) has the funnel test pass the gateway's real
`MessageEvent`, as `pre_gateway_dispatch` does: upstream's `/new` funnel now calls the event's
`accept_interrupt()`, which the test's bare stand-in lacked. Its `c700d85c43` version (`main`,
2026-12-01) has the tests record the delegation interrupt on `agent.subagents.background`, where
upstream moved `tools.async_delegation` (`4ae91d1a13`). A gateway still serves the plugin's old
import name through `hermes_agent.compat`, but Hermes's test suite refuses old names, so the tests
bind it as the gateway does. Its `fbf419de31` version (`main`, 2026-12-16) lets the test's stand-in
for `_hm_stop_owner_turn` take the `arrival` keyword upstream's `/new` funnel now passes
(`f4906e2500`). Its `eb711742b4` version (`main`, 2026-12-29) gives the stand-in the topic methods
upstream's `/new` funnel now calls (`abdb5a53d2`). The plugin is unchanged. The patch
only adds files, so it fits any checkout, and with one version listed the Patches tab applies it to
a checkout older than that version's commit too, such as `v0.23.1`.
Hermes discovers the plugin as `bundled`, disabled until enabled, and once enabled it silences the
gateway's retired-`session_reset` warning. Drop the patch if Hermes takes the plugin into its own
`plugins/`.

## `acp-read-only-session`

**Needed by:** review guides written by Hermes. An investigation reads a pull request's checkout, and
its files and text can try to steer the model, so T3 Code needs more than a prompt or an approval to
know the session cannot write.

The gateway already takes an empty `toolsets` pick, which leaves a session no built-in, plugin or
configured MCP tool, but `hermes acp` never passes one on. The patch lets the editor ask in
`session/new` (`_meta.hermes.attachedToolsOnly`). `hermes acp` sends `attached_tools_only` to a
gateway that lists the field, and repeats the request in its reply only when the session was created
that way. T3 Code prompts nothing without that confirmation, so an unpatched Hermes, or a gateway
still running the old code, is refused. Such a session:

- has only the MCP servers the editor attached, and is refused when one of them does not start;
- refuses model routes that are agents with tools of their own, which no toolset bounds: the codex
  app-server runtime (`model.openai_runtime`) and `external_process` providers, as the main model, as
  a fallback, or for a side task during or after the turn;
- is never forwarded to another Hermes by `gateway.proxy_url`, which would not know of the limit;
- gets `@file:`, `@git:`, `@url:` and other references as plain text. Hermes expands them before the
  turn, and a pull request's description can contain them;
- is not resumed on a replacement gateway that lacks the patch;
- reads no context files or memory from the checkout or profile, and gets no generated title, because
  the title thread runs outside the turn's policy.

The user's own shell hooks and plugin hooks still run: they are the user's code, not the model's.
T3 Code attaches one server, [`CheckoutReader.ts`](../../apps/server/src/mcp/CheckoutReader.ts).

Restart the Hermes gateway after applying the patch. The patch's
`tests/acp_adapter/test_gateway_attached_tools.py` drives a real gateway daemon and `hermes acp`
process through every kind of write, and plants an agent behind both external runtimes; each refusal
has a control in an ordinary session. Run it in a scratch checkout, as for `acp-delegation-progress`.
Its hunks stay clear of the lines `acp-editor-delegation` and `acp-editor-clarify` change in
`new_session`, so it applies with or without them. Its `69d903e9bd` version is for `main`,
2026-12-30.
