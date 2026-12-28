/**
 * Hermes titles a tool call `<tool>: <preview>` and sends its result as readable text with no
 * `rawInput` or `rawOutput`. This reads that text (`acp_adapter/tools.py`) back into what T3's tool
 * cards show. Text it does not recognize stays as Hermes sent it.
 */
import type {
  OrchestrationV2FileSearchResult,
  OrchestrationV2WebSearchResult,
} from "@t3tools/contracts/orchestrationV2";
import type { AcpToolCallState } from "@t3tools/provider-acp/server/runtimeModel";
import type * as EffectAcpSchema from "effect-acp/compat";

const isSettled = (toolCall: AcpToolCallState) =>
  toolCall.status === "completed" || toolCall.status === "failed";

const hermesTitle = (toolCall: AcpToolCallState) =>
  typeof toolCall.data.title === "string" ? toolCall.data.title.trim() : "";

function soleText(content: unknown): string | undefined {
  if (!Array.isArray(content) || content.length !== 1) return undefined;
  const entry = content[0] as EffectAcpSchema.ToolCallContent;
  return entry.type === "content" && entry.content.type === "text" ? entry.content.text : undefined;
}

const withData = (toolCall: AcpToolCallState, data: Record<string, unknown>): AcpToolCallState => ({
  ...toolCall,
  data: { ...toolCall.data, ...data },
});

const TODO_FAILED = "todo_list failed";
const WEB_SEARCH_START = "Searching the web for: ";
const SESSION_SEARCH_START = "Searching past sessions for: ";
const FILE_SEARCH_START = /^Searching for '([\s\S]*)' \((?:content|files)\)(?: in (.+))?$/;

/**
 * A search's input is only in its start text, which the result replaces (the title cuts it short),
 * so it is kept as `rawInput`.
 */
function keepSearchInput(tool: string, toolCall: AcpToolCallState): AcpToolCallState {
  if (toolCall.data.rawInput !== undefined || isSettled(toolCall)) return toolCall;
  const text = soleText(toolCall.data.content);
  if (text === undefined) return toolCall;
  if (tool === "search_files") {
    const [, pattern, path] = FILE_SEARCH_START.exec(text) ?? [];
    return pattern
      ? withData(toolCall, { rawInput: { pattern, ...(path === undefined ? {} : { path }) } })
      : toolCall;
  }
  const start = tool === "web_search" ? WEB_SEARCH_START : SESSION_SEARCH_START;
  const query = text.startsWith(start) ? text.slice(start.length).trim() : "";
  return query ? withData(toolCall, { rawInput: { query } }) : toolCall;
}

const MEMORY_PREVIEW = /^memory: ([+~-])(memory|user)?: ?(.*)$/s;

/** The remembered text is only in the title (cut short), which `activityTitle` replaces. */
function keepMemoryText(title: string, toolCall: AcpToolCallState): AcpToolCallState {
  const text = MEMORY_PREVIEW.exec(title)?.[3];
  return text && toolCall.data.rawInput === undefined
    ? withData(toolCall, { rawInput: { content: text } })
    : toolCall;
}

function searchQuery(toolCall: AcpToolCallState): string | undefined {
  const query = (toolCall.data.rawInput as { readonly query?: unknown } | null | undefined)?.query;
  return typeof query === "string" ? query : undefined;
}

// Some search backends give a link relative to themselves, which leads nowhere from T3.
const WEB_RESULT = /^• (.*?)(?: — (?:(https?:\/\/\S+)|\/\S+))?$/;

/** `• <title> — <url>` lines, each with its description indented below. */
function parseWebResults(text: string): ReadonlyArray<OrchestrationV2WebSearchResult> {
  const [heading = "", ...lines] = text.split("\n");
  if (!/^Web results: \d+$/.test(heading)) return text.trim() ? [{ snippet: text }] : [];
  const results: Array<{ title?: string; url?: string; snippet?: string }> = [];
  for (const line of lines) {
    const match = WEB_RESULT.exec(line);
    const last = results.at(-1);
    if (match !== null) {
      const [, title, url] = match;
      results.push({ ...(title ? { title } : {}), ...(url === undefined ? {} : { url }) });
    } else if (last !== undefined && line.trim()) {
      last.snippet = last.snippet === undefined ? line.trim() : `${last.snippet}\n${line.trim()}`;
    }
  }
  return results;
}

const FILE_MATCHES = /^Search results\nFound \d+ match(?:es)?; showing \d+\.\n\n/;

/** Hermes's `- <path>:<line>` and indented text as grep's `<path>:<line>:<text>`, which T3 parses. */
function fileMatchesAsGrep(text: string): string | undefined {
  const heading = FILE_MATCHES.exec(text)?.[0];
  if (heading === undefined) return undefined;
  const output: string[] = [];
  for (const line of text.slice(heading.length).split("\n")) {
    if (!line.trim()) continue;
    if (/^- .+:\d+$/.test(line)) output.push(`${line.slice(2)}:`);
    else if (line.startsWith("  ") && output.length > 0)
      output.push(`${output.pop()}${line.slice(2)}`);
    else if (line.startsWith("Results truncated.")) output.push(`(${line.trim()})`);
    else return undefined;
  }
  return output.join("\n");
}

const FILE_LIST = /^File search results\nFound (\d+) files?; showing (\d+)\.\n\n/;

/**
 * The files a search by name lists. When Hermes lists only some, its count follows as a note on the
 * searched folder, as `parseGrepOutput` keeps notes.
 */
function parseFoundFiles(
  text: string,
  rawInput: unknown,
): ReadonlyArray<OrchestrationV2FileSearchResult> | undefined {
  const [heading, found, shown] = FILE_LIST.exec(text) ?? [];
  if (heading === undefined) return undefined;
  const files = text
    .slice(heading.length)
    .split("\n")
    .flatMap((line) => (/^- \S/.test(line) ? [{ fileName: line.slice(2) }] : []));
  if (found === shown) return files;
  const path = (rawInput as { readonly path?: string } | undefined)?.path ?? ".";
  return [...files, { fileName: path, preview: `(Found ${found} files; showing ${shown}.)` }];
}

const MEMORY_ACTIONS: Readonly<Record<string, string>> = {
  "+": "add",
  "~": "replace",
  "-": "remove",
};

/**
 * The title T3's clients name a skill or memory row by (`classifyAgentActivity`). The shared
 * presentation flattens some of these calls into "Read file" or "Changed files".
 */
function activityTitle(tool: string, title: string, toolCall: AcpToolCallState) {
  const preview = title.slice(tool.length + 1).trim();
  switch (tool) {
    case "session_search": {
      const query = searchQuery(toolCall);
      if (query !== undefined) return `session search: ${query}`;
      // Hermes also names a call that reads one session by nothing but an empty query.
      return title === tool || soleText(toolCall.data.content)?.startsWith("Recent sessions")
        ? "recent sessions"
        : undefined;
    }
    case "memory": {
      const [, action = "", target = "memory"] = MEMORY_PREVIEW.exec(title) ?? [];
      return action ? `memory ${MEMORY_ACTIONS[action]}: ${target}` : title;
    }
    case "skill_view":
      return preview ? `skill view (${preview.replace(" → ", "/")})` : title;
    case "skills_list":
      return preview ? `skills list (${preview})` : title;
    case "skill_manage": {
      // Only the result names the action.
      const action = /^- \*\*Action:\*\* `(\w+)`$/m.exec(
        soleText(toolCall.data.content) ?? "",
      )?.[1];
      return preview ? `skill ${action ?? "manage"}: ${preview}` : title;
    }
    default:
      return title;
  }
}

/** An MCP tool's whole result, without the heading and field name Hermes puts around it. */
function unwrapMcpResult(title: string, toolCall: AcpToolCallState): AcpToolCallState {
  const text = soleText(toolCall.data.content);
  const start = `${title.split(": ", 1)[0]} result\n- **result:** `;
  if (!isSettled(toolCall) || !text?.startsWith(start)) return toolCall;
  const result = text.slice(start.length);
  // Another field follows the result: this is a summary of several, so it stays whole.
  return /^- \*\*\w+:\*\*/m.test(result)
    ? toolCall
    : withData(toolCall, {
        content: [{ type: "content", content: { type: "text", text: result } }],
      });
}

export function normalizeHermesToolCard(incoming: AcpToolCallState): AcpToolCallState {
  const title = hermesTitle(incoming);
  const tool = /^[\w-]+(?=:|$)/.exec(title)?.[0];
  switch (tool) {
    case undefined:
      // The start that named it was dropped as the plan's (`makeHermesTodoCallFilter`).
      return soleText(incoming.data.content)?.startsWith(TODO_FAILED)
        ? { ...incoming, title: "todo_list" }
        : incoming;
    case "web_search": {
      const toolCall = keepSearchInput(tool, incoming);
      const query = searchQuery(toolCall);
      if (query === undefined) return toolCall;
      const text = isSettled(toolCall) ? soleText(toolCall.data.content) : undefined;
      return { ...toolCall, webSearch: { query, results: parseWebResults(text ?? "") } };
    }
    case "search_files": {
      const toolCall = keepSearchInput(tool, incoming);
      const text = isSettled(toolCall) ? soleText(toolCall.data.content) : undefined;
      const foundFiles =
        text === undefined ? undefined : parseFoundFiles(text, toolCall.data.rawInput);
      if (foundFiles !== undefined) return { ...toolCall, foundFiles };
      const matches = text === undefined ? undefined : fileMatchesAsGrep(text);
      return matches === undefined ? toolCall : withData(toolCall, { rawOutput: matches });
    }
    case "session_search":
    case "memory":
    case "skill_view":
    case "skills_list":
    case "skill_manage": {
      const toolCall =
        tool === "session_search"
          ? keepSearchInput(tool, incoming)
          : tool === "memory"
            ? keepMemoryText(title, incoming)
            : incoming;
      const named = activityTitle(tool, title, toolCall);
      return named === undefined || named === toolCall.title
        ? toolCall
        : { ...toolCall, title: named };
    }
    case "browser_exec":
    case "browser_cdp":
    case "browser_dialog":
    case "browser_vault":
      return { ...incoming, toolSurface: "browser" };
    default:
      return tool.startsWith("mcp__") && !tool.startsWith("mcp__t3_code__")
        ? unwrapMcpResult(title, incoming)
        : incoming;
  }
}

/**
 * `todo_list` arrives as a tool call and as the plan update T3 shows. This drops the call unless it
 * failed: then no plan follows, and its row is the only sign of it.
 */
export function makeHermesTodoCallFilter() {
  const todoCalls = new Set<string>();
  return (notification: EffectAcpSchema.SessionNotification): boolean => {
    const { update } = notification;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return false;
    }
    const key = `${notification.sessionId}\n${update.toolCallId}`;
    if (typeof update.title === "string" && /^todo_list(?::|$)/.test(update.title)) {
      todoCalls.add(key);
    } else if (!todoCalls.has(key)) return false;
    if (update.status !== "completed" && update.status !== "failed") return true;
    todoCalls.delete(key);
    return update.status === "completed" && !soleText(update.content)?.startsWith(TODO_FAILED);
  };
}
