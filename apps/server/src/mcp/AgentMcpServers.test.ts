import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerSettings from "../serverSettings.ts";
import * as AgentMcpServers from "./AgentMcpServers.ts";
import { parseClaudeJson, parseCodexToml, parseHermesYaml } from "./AgentMcpServers.ts";

it("brings references along and leaves written secrets for the user", () => {
  const [server] = parseClaudeJson(
    JSON.stringify({
      mcpServers: {
        tracker: {
          type: "http",
          url: "https://tracker.example/mcp",
          headers: {
            Authorization: "Bearer sk-live-123",
            "X-Team": "${TEAM_ID}",
            "X-Key": "${KEY:-sk-live-456}",
            "X-Debug": "",
          },
        },
      },
    }),
  );
  assert.deepStrictEqual(server?.transport, {
    type: "http",
    url: "https://tracker.example/mcp",
    headers: [
      { name: "Authorization", value: "", sensitive: true },
      { name: "X-Team", value: "${TEAM_ID}", sensitive: false },
      { name: "X-Key", value: "", sensitive: true },
      { name: "X-Debug", value: "", sensitive: false },
    ],
  });
  assert.deepStrictEqual(server?.valuesToEnter, ["Authorization header", "X-Key header"]);
});

it("reads Codex's passed-through variables and bearer token as references", () => {
  const servers = parseCodexToml(`
[mcp_servers.notes]
command = "notes-mcp"
args = ["--stdio"]
env_vars = ["NOTES_HOME", "NOTES_TEAM", { name = "NOTES_LOG", source = "local" }]
cwd = "/srv"

[mcp_servers.notes.env]
NOTES_TEAM = "\${TEAM}"

[mcp_servers.tracker]
url = "https://tracker.example/mcp"
bearer_token_env_var = "TRACKER_TOKEN"
enabled = false
`);
  assert.deepStrictEqual(
    servers.map(({ name, transport, dropped, disabled }) => ({
      name,
      transport,
      dropped,
      disabled,
    })),
    [
      {
        name: "notes",
        transport: {
          type: "stdio",
          command: "notes-mcp",
          args: ["--stdio"],
          // The value written out wins over the one passed through; an unset one is skipped.
          env: [
            { name: "NOTES_TEAM", value: "${TEAM}", sensitive: false },
            { name: "NOTES_HOME", value: "${NOTES_HOME:-}", sensitive: false },
            { name: "NOTES_LOG", value: "${NOTES_LOG:-}", sensitive: false },
          ],
        },
        dropped: ["cwd"],
        disabled: false,
      },
      {
        name: "tracker",
        transport: {
          type: "http",
          url: "https://tracker.example/mcp",
          headers: [{ name: "Authorization", value: "Bearer ${TRACKER_TOKEN}", sensitive: false }],
        },
        dropped: [],
        disabled: true,
      },
    ],
  );
});

it.effect("lists a server several agents share once, with each file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const notes = { command: "notes-mcp", args: [] };
    yield* fs.writeFileString(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          notes,
          old: { type: "sse", url: "https://old.example" },
          live: { type: "ws", url: "wss://live.example" },
        },
      }),
    );
    yield* fs.makeDirectory(path.join(home, ".cursor"));
    // Cursor allows comments.
    yield* fs.writeFileString(
      path.join(home, ".cursor", "mcp.json"),
      `{ // mine\n "mcpServers": ${JSON.stringify({ notes })} }`,
    );
    const agentServers = yield* AgentMcpServers.AgentMcpServers;
    const { servers } = yield* agentServers.list.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, { CURSOR_CONFIG_DIR: path.join(home, "cli") }),
    );
    assert.deepStrictEqual(
      servers.map(({ name, unsupported, sources }) => ({ name, unsupported, sources })),
      [
        {
          name: "notes",
          unsupported: undefined,
          sources: [
            {
              agent: "Claude",
              driver: ProviderDriverKind.make("claudeAgent"),
              file: "~/.claude.json",
            },
            {
              agent: "Grok Build",
              driver: ProviderDriverKind.make("cursor"),
              file: "~/.cursor/mcp.json",
            },
          ],
        },
        {
          name: "old",
          unsupported: "sse",
          sources: [
            {
              agent: "Claude",
              driver: ProviderDriverKind.make("claudeAgent"),
              file: "~/.claude.json",
            },
          ],
        },
      ],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      AgentMcpServers.layer.pipe(
        Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("reads each enabled provider instance's own home, not the default one", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const server = (arg: string) => ({ command: "echo", args: [arg] });
    yield* fs.writeFileString(
      path.join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { "server-a": server("a") } }),
    );
    yield* fs.makeDirectory(path.join(home, ".claude_personal"));
    yield* fs.writeFileString(
      path.join(home, ".claude_personal", ".claude.json"),
      JSON.stringify({ mcpServers: { "server-b": server("b") } }),
    );
    yield* fs.makeDirectory(path.join(home, ".codex"));
    yield* fs.writeFileString(
      path.join(home, ".codex", "config.toml"),
      '[mcp_servers.codex-default]\ncommand = "echo"\n',
    );
    yield* fs.makeDirectory(path.join(home, ".codex-t3-native"));
    yield* fs.writeFileString(
      path.join(home, ".codex-t3-native", "config.toml"),
      '[mcp_servers.codex-native]\ncommand = "echo"\n',
    );
    const agentServers = yield* AgentMcpServers.AgentMcpServers;
    const { servers } = yield* agentServers.list.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, {}),
    );
    assert.deepStrictEqual(servers.map(({ name }) => name).toSorted(), [
      "codex-native",
      "server-b",
    ]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      AgentMcpServers.layer.pipe(
        Layer.provideMerge(
          ServerSettings.ServerSettingsService.layerTest({
            providerInstances: {
              [ProviderInstanceId.make("claudeAgent")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: false,
              },
              [ProviderInstanceId.make("claude_personal")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                config: { homePath: "~/.claude_personal" },
              },
              [ProviderInstanceId.make("codex")]: {
                driver: ProviderDriverKind.make("codex"),
                config: { homePath: "~/.codex-t3-native" },
              },
            },
          }),
        ),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("reads CODEX_HOME's config for a shadow home with no home path, as Codex does", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const codexHome = path.join(home, "data-codex");
    yield* fs.makeDirectory(codexHome);
    yield* fs.writeFileString(
      path.join(codexHome, "config.toml"),
      '[mcp_servers.from-codex-home]\ncommand = "echo"\n',
    );
    yield* fs.makeDirectory(path.join(home, ".codex"));
    yield* fs.writeFileString(
      path.join(home, ".codex", "config.toml"),
      '[mcp_servers.from-default-home]\ncommand = "echo"\n',
    );
    const agentServers = yield* AgentMcpServers.AgentMcpServers;
    const { servers } = yield* agentServers.list.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, { CODEX_HOME: codexHome }),
    );
    assert.deepStrictEqual(
      servers.map(({ name }) => name),
      ["from-codex-home"],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      AgentMcpServers.layer.pipe(
        Layer.provideMerge(
          ServerSettings.ServerSettingsService.layerTest({
            providerInstances: {
              [ProviderInstanceId.make("claudeAgent")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: false,
              },
              [ProviderInstanceId.make("codex")]: {
                driver: ProviderDriverKind.make("codex"),
                config: { setupMode: "existing", shadowHomePath: "~/.codex-work" },
              },
            },
          }),
        ),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

const serverNamesWith = (
  settings: (home: string) => Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0],
  files: Record<string, string>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    for (const [file, text] of Object.entries(files)) {
      yield* fs.makeDirectory(path.dirname(path.join(home, file)), { recursive: true });
      yield* fs.writeFileString(path.join(home, file), text);
    }
    const { servers } = yield* AgentMcpServers.AgentMcpServers.pipe(
      Effect.flatMap((agentServers) => agentServers.list),
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provide(
        AgentMcpServers.layer.pipe(
          Layer.provide(ServerSettings.ServerSettingsService.layerTest(settings(home))),
        ),
      ),
    );
    return servers.map(({ name }) => name);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("reads an instance turned off machine-wide but enabled for a project", () =>
  Effect.gen(function* () {
    const names = yield* serverNamesWith(
      () => ({
        providerInstances: {
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: false,
          },
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
          },
        },
        projectSettingsOverrides: {
          [ProjectId.make("project-1")]: {
            providerInstances: { [ProviderInstanceId.make("claudeAgent")]: { enabled: true } },
          },
        },
      }),
      { ".claude.json": JSON.stringify({ mcpServers: { "project-only": { command: "echo" } } }) },
    );
    assert.deepStrictEqual(names, ["project-only"]);
  }),
);

it.effect("reads managed Codex's own home, not an instance CODEX_HOME it overrides", () =>
  Effect.gen(function* () {
    const names = yield* serverNamesWith(
      (home) => ({
        providerInstances: {
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: false,
          },
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            config: { setupMode: "managed" },
            environment: [{ name: "CODEX_HOME", value: `${home}/other`, sensitive: false }],
          },
        },
      }),
      {
        ".codex/config.toml": '[mcp_servers.managed-home]\ncommand = "echo"\n',
        "other/config.toml": '[mcp_servers.other-home]\ncommand = "echo"\n',
      },
    );
    assert.deepStrictEqual(names, ["managed-home"]);
  }),
);

it("keeps a Codex server with blank names, asking only for the header it keeps", () => {
  const servers = parseCodexToml(`
[mcp_servers.notes]
command = "notes-mcp"
env_vars = ["   ", " NOTES_HOME "]

[mcp_servers.api]
url = "https://api.example/mcp"

[mcp_servers.api.http_headers]
"   " = "sk-blank"
" X-Api-Key " = "sk-one"
"x-api-key" = "sk-two"

[mcp_servers.api.env_http_headers]
"" = "TENANT_ID"
`);
  assert.deepStrictEqual(
    servers.map(({ name, transport, valuesToEnter }) => ({ name, transport, valuesToEnter })),
    [
      {
        name: "notes",
        transport: {
          type: "stdio",
          command: "notes-mcp",
          args: [],
          env: [{ name: "NOTES_HOME", value: "${NOTES_HOME:-}", sensitive: false }],
        },
        valuesToEnter: [],
      },
      {
        name: "api",
        transport: {
          type: "http",
          url: "https://api.example/mcp",
          headers: [{ name: "X-Api-Key", value: "", sensitive: true }],
        },
        valuesToEnter: ["X-Api-Key header"],
      },
    ],
  );
});

it.effect("expands ~/ in an instance CLAUDE_CONFIG_DIR as Claude's launch does", () =>
  Effect.gen(function* () {
    const names = yield* serverNamesWith(
      () => ({
        providerInstances: {
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            environment: [
              { name: "CLAUDE_CONFIG_DIR", value: "~/custom-claude", sensitive: false },
            ],
          },
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
          },
        },
      }),
      {
        "custom-claude/.claude.json": JSON.stringify({
          mcpServers: { "custom-home": { command: "echo" } },
        }),
      },
    );
    assert.deepStrictEqual(names, ["custom-home"]);
  }),
);

it("reads Hermes's servers as Hermes does, leaving written secrets behind", () => {
  const servers = parseHermesYaml(`
model: hermes-4
mcp_servers:
  files:
    command: npx
    args: ["-y", "files-mcp"]
    env:
      FILES_TOKEN: sk-live-123
      FILES_HOME: "\${env:FILES_HOME}"
    timeout: 120
    disabled: "yes"
  tracker:
    url: https://tracker.example/mcp
    command: ignored
    transport: streamable-http
    auth: oauth
    headers:
      Authorization: Bearer sk-live-456
      X-Team: "\${TEAM_ID}"
    enabled: off
  old:
    url: https://old.example/sse
    transport: sse
  broken: 3
`);
  assert.notInclude(JSON.stringify(servers), "sk-live");
  assert.deepStrictEqual(servers, [
    {
      name: "files",
      transport: {
        type: "stdio",
        command: "npx",
        args: ["-y", "files-mcp"],
        env: [
          { name: "FILES_TOKEN", value: "", sensitive: true },
          { name: "FILES_HOME", value: "${env:FILES_HOME}", sensitive: false },
        ],
      },
      valuesToEnter: ["FILES_TOKEN"],
      dropped: ["timeout"],
      disabled: true,
    },
    {
      name: "tracker",
      transport: {
        type: "http",
        url: "https://tracker.example/mcp",
        headers: [
          { name: "Authorization", value: "", sensitive: true },
          { name: "X-Team", value: "${TEAM_ID}", sensitive: false },
        ],
      },
      valuesToEnter: ["Authorization header"],
      dropped: [],
      disabled: true,
    },
    { name: "old", unsupported: "sse", valuesToEnter: [], dropped: [], disabled: false },
  ]);
});

it.effect("reads each enabled Hermes instance's home, skipping unusable configs", () =>
  Effect.gen(function* () {
    const hermes = (home?: string) => ({
      driver: ProviderDriverKind.make("hermes"),
      enabled: true,
      ...(home === undefined
        ? {}
        : { environment: [{ name: "HERMES_HOME", value: home, sensitive: false }] }),
    });
    const servers = (name: string) => `mcp_servers:\n  ${name}:\n    command: echo\n`;
    const names = yield* serverNamesWith(
      (home) => ({
        providerInstances: {
          [ProviderInstanceId.make("hermes")]: hermes(),
          [ProviderInstanceId.make("hermes_work")]: {
            ...hermes("~/off"),
            config: { homePath: "~/work" },
          },
          [ProviderInstanceId.make("hermes_shared")]: hermes(`${home}/work/`),
          [ProviderInstanceId.make("hermes_missing")]: hermes("~/missing"),
          [ProviderInstanceId.make("hermes_malformed")]: hermes("~/malformed"),
          [ProviderInstanceId.make("hermes_huge")]: hermes("~/huge"),
          [ProviderInstanceId.make("hermes_off")]: { ...hermes("~/off"), enabled: false },
        },
      }),
      {
        ".hermes/config.yaml": servers("default-home"),
        "work/config.yaml": servers("work-home"),
        "off/config.yaml": servers("off-home"),
        "malformed/config.yaml": `${servers("malformed")}model: [unclosed\n`,
        "huge/config.yaml": `${servers("huge")}#${"x".repeat(512 * 1024)}\n`,
        ".kiro/settings/mcp.json": JSON.stringify({ mcpServers: { kiro: { command: "echo" } } }),
      },
    );
    assert.deepStrictEqual(names, ["kiro", "default-home", "work-home"]);
  }),
);
