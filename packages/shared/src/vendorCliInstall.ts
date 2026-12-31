/**
 * The vendors' own install scripts for the CLIs T3 Code can set up on first run. The server runs
 * these and the clients show them, so both read this one table. None needs Node, and only Hermes's
 * may call sudo, never with a password prompt.
 */
const VENDOR_CLI_INSTALL_COMMANDS = {
  claudeAgent: {
    binary: "claude",
    posix: "curl -fsSL https://claude.ai/install.sh | bash",
    windows: "irm https://claude.ai/install.ps1 | iex",
  },
  codex: {
    binary: "codex",
    // CODEX_NON_INTERACTIVE skips the script's "Start Codex now?" prompt.
    posix: "curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh",
    windows: "$env:CODEX_NON_INTERACTIVE='1'; irm https://chatgpt.com/codex/install.ps1 | iex",
  },
  antigravity: {
    binary: "agy",
    posix: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    windows: "irm https://antigravity.google/cli/install.ps1 | iex",
  },
  hermes: {
    binary: "hermes",
    // Hermes edits the login shell's startup files. Pointing it at ones that cannot exist leaves the
    // user's alone; it warns and carries on.
    posix:
      'script=$(curl -fsSL https://hermesagent.com/install.sh) && printf "%s\\n" "$script" | SHELL=zsh ZDOTDIR=/dev/null bash -s -- --non-interactive --skip-browser --skip-computer-use',
    windows:
      "& ([scriptblock]::Create((irm https://hermesagent.com/install.ps1))) -NonInteractive -SkipBrowser -SkipComputerUse",
  },
} as const;

export type VendorCliInstallDriver = keyof typeof VENDOR_CLI_INSTALL_COMMANDS;

export function isVendorCliInstallDriver(driver: string): driver is VendorCliInstallDriver {
  return Object.hasOwn(VENDOR_CLI_INSTALL_COMMANDS, driver);
}

export function vendorCliInstallCommand(
  driver: VendorCliInstallDriver,
  platform: "darwin" | "linux" | "windows" | "unknown",
): string {
  const commands = VENDOR_CLI_INSTALL_COMMANDS[driver];
  return platform === "windows" ? commands.windows : commands.posix;
}

export function vendorCliBinary(driver: VendorCliInstallDriver): string {
  return VENDOR_CLI_INSTALL_COMMANDS[driver].binary;
}

interface InstallHost {
  readonly platform: NodeJS.Platform;
  readonly home: string;
  readonly env: NodeJS.ProcessEnv;
}

const environmentReader = (input: InstallHost) => (name: string) =>
  (input.platform === "win32"
    ? Object.entries(input.env).findLast(([key]) => key.toUpperCase() === name)?.[1]
    : input.env[name]
  )?.trim() || undefined;

/**
 * Where each script puts its CLI, given the env the script runs with. None of them changes the
 * PATH of a process that is already running, so the server appends these to the PATH it gives
 * providers.
 */
function vendorCliInstallDirectoriesFor(
  driver: VendorCliInstallDriver,
  input: InstallHost,
): ReadonlyArray<string> {
  const windows = input.platform === "win32";
  const read = environmentReader(input);
  if (!windows) return [`${read("HOME") ?? input.home}/.local/bin`];
  const profile = read("USERPROFILE") ?? input.home;
  const localAppData = read("LOCALAPPDATA") ?? `${profile}\\AppData\\Local`;
  switch (driver) {
    case "claudeAgent":
      return [`${profile}\\.local\\bin`];
    case "codex":
      return [`${localAppData}\\Programs\\OpenAI\\Codex\\bin`];
    case "antigravity":
      return [`${localAppData}\\agy\\bin`];
    case "hermes": {
      // A second account can still use the default Windows installation.
      const hermesHome = read("HERMES_HOME");
      return [
        ...(hermesHome === undefined ? [] : [`${hermesHome}\\bin`]),
        `${localAppData}\\hermes\\bin`,
      ];
    }
  }
}

export function vendorCliInstallDirectories(input: InstallHost): ReadonlyArray<string> {
  const drivers = Object.keys(VENDOR_CLI_INSTALL_COMMANDS).filter(isVendorCliInstallDriver);
  return [...new Set(drivers.flatMap((driver) => vendorCliInstallDirectoriesFor(driver, input)))];
}
