# Hermes

Run [Hermes Agent](https://github.com/NousResearch/hermes-agent) in T3 Code with its own model providers, skills, memory, and scheduled tasks.

## Set up Hermes

Click **Set up** next to Hermes on the Welcome page, or turn on **Hermes** in **Settings → Providers** on web, desktop, or mobile.

1. **Install**: Select **Install** to run Hermes's own installer on the environment. It takes a few minutes. On Linux it may use `sudo` to add a missing system library, but only where `sudo` needs no password. It leaves your shell profile alone. If you also want `hermes` in your own terminal and it isn't found, add the line T3 Code shows after the install: `export PATH="$HOME/.local/bin:$PATH"`.
2. **Sign in**: Select **Sign in**, then answer Hermes's questions by number to choose a model provider, such as Nous Portal, OpenRouter, Anthropic, or your own endpoint. Sign in or paste its API key when it asks.

T3 Code never installs over Hermes files that are already there. If it finds a Hermes config or checkout but no working `hermes`, or if you prefer a terminal, run the commands yourself. On Linux the installer may ask for your `sudo` password to add a missing system library, and it may edit your shell profile:

- macOS / Linux: `curl -fsSL https://hermesagent.com/install.sh | bash`
- Windows: `powershell -c "iex (irm https://hermesagent.com/install.ps1)"`
- Sign in: `hermes model`

**Use a terminal** in Hermes's settings opens one on the environment with the next command typed in. On mobile, copy the command instead. Select **Check again** when you're done.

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
