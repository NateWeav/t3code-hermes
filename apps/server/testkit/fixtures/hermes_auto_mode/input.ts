import type { OrchestratorFixtureInput } from "../shared.ts";

export const HERMES_AUTO_MODE_PROMPT = `Use the write_file tool once to create auto-mode-fixture.txt containing exactly: auto mode fixture. Then reply exactly: auto mode fixture written. Do not read any files, use the terminal, network, or MCP.`;

export function hermesAutoModeInput(): OrchestratorFixtureInput {
  return {
    runtimeMode: "auto",
    steps: [{ type: "message", text: HERMES_AUTO_MODE_PROMPT }],
  };
}
