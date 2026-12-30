# Use T3 Code subagents with Hermes

Hermes has its own subagent tool. Unless the Live subagent progress patch is applied, T3 Code cannot
see when one of those subagents finishes, so an agent can end its turn waiting for a result that
never arrives. T3 Code's own subagents always report back, show as child threads, and can run any
model you have set up. With the Subagent models and follow-ups patch as well, Hermes's own subagents
can run on any model your Hermes profile lists, and take a follow-up after they finish, which T3 Code
shows under that subagent.

To make Hermes agents use only T3 Code subagents, turn on **Use T3 Code subagents only** under
Settings → Providers → Hermes. It is off by default.

## Subagents that answer in the same turn

Stock Hermes runs every one of its subagents in the background: the agent ends its turn, and its
answer arrives in a later one. With the **Subagents in the turn** patch (see
[Hermes patches](./hermes-patches.md)), the agent waits for its subagents and answers in the same
turn, unless it chooses to run them in the background. Its subagents can also launch their own, up
to three levels deep; one given no model runs on the model of the subagent that launched it. Stopping the turn stops subagents it is waiting for. The patch applies to
conversations started after it is applied and the Hermes gateway restarts.

## Stopping subagents that run in the background

Background subagents run in the Hermes gateway, not in the turn. With the **Stop background
subagents** patch, **Stop** ends them too. Without it, they keep running after you press **Stop** and
can still change files, and T3 Code notes on each one that Hermes did not confirm it stopped. Restart
the Hermes gateway after applying the patch.

## Approvals from subagents

A subagent the agent is waiting for asks for approval the same way the agent does, and you answer
it in the agent's thread. With the **Subagent approvals** patch, the request shows under the
subagent that asked. Without it, it looks like the agent's own. A subagent running in the
background has no one to ask once the agent's turn ends, so Hermes does not run what needed
approval.

## Things to know

- The setting turns off Hermes's `delegation` toolset in your Hermes `config.yaml`. That file is
  shared with the `hermes` command line and gateway, so Hermes's own subagents are off there too
  while the setting is on.
- Turning it off, turning Hermes off, or removing it from T3 Code removes only the entry T3 Code
  added. If you disabled `delegation` yourself, it stays disabled.
- If several Hermes accounts share a config folder, the setting stays on there while any of them
  that is turned on uses it.
- It applies from the next Hermes session. A conversation already in progress keeps the tools it
  started with.
- A config file that cannot be read is never overwritten. If `agent.disabled_toolsets` is written as
  a single line of text instead of a list, or `agent:` is there with nothing set under it, T3 Code
  leaves the file alone and the setting has no effect. Make it a list, or delete the empty `agent:`
  line, then turn the setting off and on again.
