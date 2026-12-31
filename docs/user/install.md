# Install T3 Hermes

T3 Hermes is a separate app with the T3 nightly artwork against a teal sky. It can run beside T3 Code and keeps its own projects, settings, and sign-ins in `~/.t3-hermes/userdata`. Existing T3 Code data stays in place. Hermes's default desktop capture shortcut is **Ctrl+Alt+Shift+H**; change it in Settings.

Install the [desktop app](#desktop-app) or run the CLI below on the computer with your code. On the Welcome page choose **Set up** for one [provider](#providers), install it if needed and sign in. Choose **Start**, open a folder and select [New thread](./thread-sidebar.md#start-a-thread).

`npx t3-hermes@nightly` needs Node.js only to run npm itself; the CLI it installs is a self-contained executable. SSH hosts and WSL backends need Node.js 24.24+ (24.x) or 26.15 and later. The native desktop app includes its server runtime.

## Run without installing

```bash
npx t3-hermes@nightly
```

T3 Hermes publishes only nightly builds, so always ask for `@nightly`. At a terminal, it first offers to install the `t3-hermes` command in `~/.local/bin`; if you say no, it asks again at the next minor release, and `npx t3-hermes@nightly install` installs it later. Where these pages say `t3`, type `t3-hermes` (or `npx t3-hermes@nightly`).

Run `t3-hermes` to open the web app, `t3-hermes serve` for a headless server or [`t3-hermes up`](./remote-access.md) for remote access. If a server already owns this data directory, use `t3-hermes pair` to connect. A bare directory name is accepted only if it already exists. See the [CLI reference](./cli.md).

### Intel Macs

There is no standalone `t3-hermes` binary for Intel Macs—use the desktop app, or build a server from source with `vp` ([development runbook](https://github.com/NateWeav/t3code-hermes/blob/main/docs/operations/00_development.md#first-checkout)):

```bash
git clone https://github.com/NateWeav/t3code-hermes
cd t3code-hermes && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

A server run this way is a plain Node program: `t3-hermes update` and the background service do not apply, so update it with `git pull` and a rebuild.

## Desktop app

Download from [GitHub Releases](https://github.com/NateWeav/t3code-hermes/releases), using the installer for your operating system. On Debian or Ubuntu, install the `.deb` with `sudo apt install ./T3-Hermes-*.deb`. Upstream T3 Code package-manager entries install the upstream app, not Hermes.

- **Ubuntu and Debian**: Install the `.deb` package. T3 Hermes asks for your password when it installs an update; if your desktop has no password prompt, download the new `.deb` and install it the same way.
- **Linux AppImage**: Make the file executable and run it directly (`chmod +x ./T3-Hermes-*.AppImage && ./T3-Hermes-*.AppImage`; x86_64 and ARM64, check with `uname -m`). Extracted copies cannot update themselves. If you already extracted the app, point your shortcut to the original AppImage. On Ubuntu or Debian, you can also install the `.deb` and use its launcher.

### The `t3-hermes` command

The desktop app bundles `t3-hermes` and sets it up on first launch (manage anytime under **Settings → About → t3-hermes command**). Use **Add to PATH** if needed, then open a new terminal. If you already have another `t3-hermes`, it stays as it is.

- **Open a folder in the running desktop app**: Run `t3-hermes app` (or `t3-hermes app ../my-project`) from a terminal, or drag folders from your file manager onto the desktop sidebar.

### Windows Subsystem for Linux

Select a WSL distro in **Settings → Sharing & access** to run agents and projects inside WSL (install provider CLIs inside that distro). T3 Hermes manages its own server runtime inside WSL automatically. With **WSL only** on, the `t3-hermes` command installs inside that distro, where it uses the same server and data as the app.

## Mobile app

Install a T3 Hermes iOS or Android build from your distributor. It installs alongside the official T3 Code mobile app and has its own sign-ins and saved connections. The mobile app connects to a server on another machine via [remote access](./remote-access.md).

- If the mobile app crashes on launch, open **Settings → Diagnostics** on the next launch to copy recent startup crash reports.

## Providers

In **Settings → Providers**, select the machine running your agents. Choose **Add provider** for another account. If the service can't find a working CLI, set **Command** to its absolute path on that machine.

| Provider           | Install and authenticate                                                                                                                                                      | Guide                                     |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**          | **Set up** on the Welcome page installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`.                                              | [Codex](./providers-codex.md)             |
| **Claude**         | **Set up** on the Welcome page installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`.                                       | [Claude](./providers-claude.md)           |
| **Grok Build**     | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                                                                           | [Grok Build](./providers-grok.md)         |
| **Hermes**         | **Set up** on the Welcome page, then **Install**, installs [Hermes Agent](https://github.com/NousResearch/hermes-agent) in a few minutes and signs in, or run `hermes model`. | [Hermes](./providers-hermes.md)           |
| **Antigravity**    | **Set up** on the Welcome page installs Google's CLI (or the managed runtime) and signs in with Google.                                                                       | [Antigravity](./providers-antigravity.md) |
| **OpenCode**       | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                                                                        | [OpenCode](./providers-opencode.md)       |
| **Kiro**           | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                                                                      | [Kiro](./providers-kiro.md)               |
| **Pi**             | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                                                                     | [Pi](./providers-pi.md)                   |
| **Muse Code**      | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                                                                                 | [Muse Code](./providers-muse.md)          |
| **fx**             | Install [fx](https://fx.sh) and run `fx login`.                                                                                                                               | [fx](./providers-fx.md)                   |
| **GitHub Copilot** | Install the [Copilot CLI](./providers-copilot.md) (`npm install -g @github/copilot`), then sign in from the Welcome page or Settings.                                         | [GitHub Copilot](./providers-copilot.md)  |
| **ACP Registry**   | Add other agents in **Settings → Providers → Add provider → More agents**.                                                                                                    | [ACP](./providers-acp.md)                 |

### Provider check timeouts

If a working CLI times out, set `T3CODE_CODEX_PROBE_TIMEOUT_MS=60000` on the server or in [`service.env`](./background-service.md#configure-the-service-environment) and restart. Replace `CODEX` with `CLAUDE`, `CURSOR` (Grok Build), `ANTIGRAVITY`, `KIRO`, `FX`, `PI`, `MUSE`, `OPENCODE`, `COPILOT`, `HERMES` or `ACP_REGISTRY`.

## Import projects and conversations

Open **Settings → Projects → Import projects and their threads** on the right environment, or **Settings → About → Welcome page → Open**. Choose **Review all** for Claude Code, Codex, Pi and Hermes sessions active in the last 30 days. Set up Hermes, or enable Pi under **Add more agents**, first. For your home, Downloads or temp directory, add the folder as a project first.

Repeat for more than 100 conversations or 4 GiB per project. Import skips duplicates and inactive sessions older than 30 days. It also skips sessions over 4 GiB, 100,000 records or 32 MiB of retained history. Imported threads keep the first prompt and recent messages (200 total), omitting attachments and tool activity. For an old T3 database, see [V1 recovery](./updating.md#recover-v1-threads).

### Hermes sessions

Conversations you started in Hermes's terminal or desktop app are imported into the project of the folder Hermes recorded for them, from the Hermes home of every Hermes provider that is turned on.

- Hermes records the folder since version 0.16.0. Older sessions have none, so they are not offered: T3 Code does not guess a project. Sessions run on a remote terminal backend, such as Docker or SSH, have none either.
- Continuing an imported thread continues the same Hermes session on Hermes 1.1.0 or newer. Older versions cannot reopen a terminal session from another app, so T3 Code starts a new Hermes session and hands it the imported messages. It also does this in a permission mode that asks, such as **Supervised**, when it cannot confirm that the old session asks for approval.
- Chats from Discord, Telegram, and other messaging platforms are not imported. Read them in [Hermes conversations](./hermes-conversations.md).
- Archived sessions, subagents, and one-off `hermes -z` or `hermes chat -q` runs are left out.
