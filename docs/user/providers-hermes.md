# Hermes

Run [Hermes Agent](https://github.com/NousResearch/hermes-agent) in T3 Code with its own model providers, skills, memory, and scheduled tasks.

## Set up Hermes

Click **Set up** next to Hermes on the Welcome page, or turn on **Hermes** in **Settings → Providers**. Both open a terminal on the environment with the next command typed in, so you can review it and press Enter.

1. **Install**: Hermes's installer takes a few minutes and ends by asking you to choose a model provider and sign in.
   - macOS / Linux: `curl -fsSL https://hermesagent.com/install.sh | bash`
   - Windows: `powershell -c "iex (irm https://hermesagent.com/install.ps1)"`
2. **Sign in**: If you skipped that step, run `hermes model`. Choose a provider, such as Nous Portal, OpenRouter, Anthropic, or your own endpoint, then sign in or paste its API key.

T3 Code checks Hermes again when the command finishes. If you ran it in your own terminal, select **Check again**. On mobile, open Hermes in **Settings → Providers** to copy the command, run it on the environment's machine, then tap **Check again**.

Set **Command** in Hermes's settings if `hermes` is somewhere T3 Code doesn't find it.

## Models

The model picker lists the models of every provider Hermes has credentials for. Run `hermes model` again to add a provider. Hermes keeps credentials in its own home folder (`~/.hermes`), which the Hermes command line and gateway share. To use another one, set **Config folder** in Hermes's settings. It wins over a `HERMES_HOME` environment variable set there.

For a second account, add another Hermes with **Add provider** and give it its own **Config folder**. It then has its own sign-in, default model, and **Show in Usage** permission.

See [reasoning effort](./hermes-reasoning.md) and [fast mode](./hermes-fast-mode.md) for the controls beside the picker.

## Edit an earlier message

On web and desktop, **Edit from here** removes the later messages from Hermes's own session too. If Hermes can't confirm that, the thread continues in a new Hermes session that starts from the messages you kept. See [Edit an earlier prompt](./composer.md#edit-an-earlier-prompt).

## More with Hermes

- [Subagents](./hermes-subagents.md) and [patches](./hermes-patches.md) that add features to Hermes
- [Scheduled tasks](./hermes-tasks.md), [skills](./hermes-skills.md), and [memory](./hermes-memory.md)
- [Conversations](./hermes-conversations.md) from Discord and other platforms, and [Kanban boards](./hermes-board.md)
