/**
 * The only tools an investigation gets from an agent whose own tools can write. A stdio MCP server
 * that answers from git objects at the checkout's commit and never opens a file in it, so a symlink
 * is only its target's text and `.git`, `..` and absolute paths have nothing to name.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as McpProtocol from "effect/ai/McpProtocol";
// oxlint-disable-next-line t3code/no-raw-mcp-registration -- A stdio process of its own, never on /mcp: whoever starts it holds the only access.
import * as McpServer from "effect/ai/McpServer";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ProcessRunner from "../processRunner.ts";

export const CHECKOUT_READER_COMMAND = "__checkout-reader";

// Hermes moves an MCP result over 50,000 characters into a file these sessions cannot open.
const MAX_REPLY_CHARS = 40_000;
const MAX_BLOB_BYTES = 4 * 1024 * 1024;
const MAX_LINE_CHARS = 1_000;
const MAX_MATCHES = 200;
const MAX_FILES = 1_000;
const MAX_COMMITS = 100;
// Hermes ends an MCP call at 30 seconds.
const GIT_TIMEOUT = "20 seconds";

// The pull request picks .gitattributes and .gitmodules, and the user's own config names programs
// those can select. Nothing here may start one, fetch a missing object, or write to the repository.
const GIT_ARGS = [
  "--no-pager",
  "--literal-pathspecs",
  ...[
    "core.fsmonitor=false",
    "core.hooksPath=/dev/null",
    "core.quotePath=false",
    "log.showSignature=false",
    "protocol.allow=never",
    "submodule.recurse=false",
  ].flatMap((setting) => ["-c", setting]),
];
const DIFF_ARGS = [
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--find-renames",
  "--submodule=short",
  "--ignore-submodules=none",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

class CheckoutReadError extends Schema.TaggedError<CheckoutReadError>()("CheckoutReadError", {
  message: Schema.String,
}) {}

const refuse = (message: string) => Effect.fail(new CheckoutReadError({ message }));

const FilePath = Schema.String.annotate({
  description: "Path from the repository root, like src/app.ts.",
});
const Commit = Schema.String.check(Schema.isPattern(/^(?:HEAD|[0-9a-fA-F]{7,64})$/)).annotate({
  description: "HEAD or a commit hash.",
});

const readTool = <const Name extends string, Fields extends Schema.Struct.Fields>(
  name: Name,
  description: string,
  fields: Fields,
) =>
  Tool.make(name, {
    description,
    parameters: Schema.Struct(fields),
    success: Schema.String,
    failure: CheckoutReadError,
  })
    .annotate(Tool.Readonly, true)
    .annotate(Tool.Destructive, false);

/** @public */
export const CheckoutToolkit = Toolkit.make(
  readTool(
    "git_diff",
    "What changed from the merge base of two commits, like git diff from...to. Start with summary, then read one path at a time.",
    {
      from: Commit,
      to: Schema.optional(Commit),
      path: Schema.optional(FilePath),
      summary: Schema.optional(
        Schema.Boolean.annotate({ description: "Changed files with line counts, no patch." }),
      ),
    },
  ),
  readTool("git_log", "Commits in from..to with their messages, newest first.", {
    from: Commit,
    to: Schema.optional(Commit),
  }),
  readTool("read_file", "A file's numbered lines at a commit. Default commit: HEAD.", {
    path: FilePath,
    commit: Schema.optional(Commit),
    start: Schema.optional(Schema.Int.annotate({ description: "First line, from 1." })),
    end: Schema.optional(Schema.Int.annotate({ description: "Last line." })),
  }),
  readTool("search", "Lines containing text, as path:line:text, at HEAD.", {
    text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
    regex: Schema.optional(
      Schema.Boolean.annotate({ description: "Read text as an extended regular expression." }),
    ),
    path: Schema.optional(FilePath),
  }),
  readTool("list_files", "Files at HEAD, all or under one folder.", {
    path: Schema.optional(FilePath),
  }),
);

/** A repository-relative path as git names it, or why it is refused. */
const repositoryPath = (input: string): Effect.Effect<string, CheckoutReadError> => {
  const path = input
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/\/+$/, "");
  const parts = path.split("/");
  if (/^(?:\/|~|[a-z]:)/i.test(path) || parts.includes("..")) {
    return refuse("Only paths inside the repository can be read.");
  }
  if (path.includes("\0") || parts.some((part) => part === "" || part === ".")) {
    return refuse("Give a path from the repository root, like src/app.ts.");
  }
  return parts.some((part) => part.toLowerCase() === ".git")
    ? refuse("The .git folder cannot be read.")
    : Effect.succeed(path);
};

const clip = (
  lines: ReadonlyArray<string>,
  maxLines: number,
  more: string,
  /** Git's own output was cut, so `lines` is not all of it. */
  truncated: boolean,
) => {
  const kept: Array<string> = [];
  let size = 0;
  for (const line of lines.slice(0, maxLines)) {
    const text = line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line;
    size += text.length + 1;
    if (size > MAX_REPLY_CHARS) break;
    kept.push(text);
  }
  return truncated || kept.length < lines.length
    ? [...kept, `[Cut short. ${more}]`].join("\n")
    : kept.join("\n");
};

const linesOf = (text: string) => (text === "" ? [] : text.replace(/\n$/, "").split("\n"));

const makeHandlers = Effect.fn("CheckoutReader.makeHandlers")(function* (cwd: string) {
  const processes = yield* ProcessRunner.ProcessRunner;
  const running = yield* Semaphore.make(4);

  const git = Effect.fn("CheckoutReader.git")(function* (
    args: ReadonlyArray<string>,
    maxOutputBytes = MAX_REPLY_CHARS * 4,
  ) {
    const result = yield* processes
      .run({
        command: "git",
        args: [...GIT_ARGS, ...args],
        cwd,
        env: {
          GIT_ALLOW_PROTOCOL: "",
          GIT_ATTR_NOSYSTEM: "1",
          GIT_CONFIG_COUNT: "0",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_PARAMETERS: undefined,
          GIT_DIR: undefined,
          GIT_EXTERNAL_DIFF: undefined,
          GIT_NO_LAZY_FETCH: "1",
          GIT_NO_REPLACE_OBJECTS: "1",
          GIT_OPTIONAL_LOCKS: "0",
          GIT_TERMINAL_PROMPT: "0",
          GIT_WORK_TREE: undefined,
          LC_ALL: "C",
        },
        timeout: GIT_TIMEOUT,
        maxOutputBytes,
        outputMode: "truncate",
      })
      .pipe(
        running.withPermits(1),
        Effect.tapError((cause) => Effect.logWarning("Checkout reader git failed", cause)),
        Effect.mapError(
          () =>
            new CheckoutReadError({ message: "Git did not answer in time. Narrow the request." }),
        ),
      );
    // git grep exits 1 for no match; a reader that stopped early ends git with a broken pipe.
    if (result.code !== 0 && result.code !== 1 && !result.stdoutTruncated) {
      return yield* refuse("Git could not read that from this repository.");
    }
    return result;
  });

  const resolveCommit = Effect.fn("CheckoutReader.resolveCommit")(function* (commit: string) {
    const { stdout } = yield* git(["rev-parse", "--verify", "--quiet", `${commit}^{commit}`]);
    const sha = stdout.trim();
    // rev-parse prefers a branch or tag named like a short hash.
    return /^[0-9a-f]{40,64}$/.test(sha) &&
      (commit === "HEAD" || sha.startsWith(commit.toLowerCase()))
      ? sha
      : yield* refuse(`${commit} is not a commit in this repository.`);
  });
  // Fixed once: nothing that moves the checkout later can change what an investigation reads.
  const head = yield* resolveCommit("HEAD");
  const commitOf = (commit: string | undefined) =>
    commit === undefined || commit === "HEAD" ? Effect.succeed(head) : resolveCommit(commit);
  const pathArgs = (path: string | undefined) =>
    path === undefined
      ? Effect.succeed<ReadonlyArray<string>>([])
      : repositoryPath(path).pipe(Effect.map((valid) => ["--", valid]));

  return CheckoutToolkit.of({
    git_diff: Effect.fn("CheckoutReader.git_diff")(function* ({ from, to, path, summary }) {
      const range = `${yield* commitOf(from)}...${yield* commitOf(to)}`;
      const { stdout, stdoutTruncated } = yield* git([
        "diff",
        ...DIFF_ARGS,
        ...(summary ? ["--stat=200", "--summary"] : []),
        range,
        ...(yield* pathArgs(path)),
      ]);
      return stdout === ""
        ? "No changes."
        : clip(
            linesOf(stdout),
            Infinity,
            path === undefined
              ? "Pass path to read one file or folder."
              : "Use read_file for the rest.",
            stdoutTruncated,
          );
    }),
    git_log: Effect.fn("CheckoutReader.git_log")(function* ({ from, to }) {
      const { stdout, stdoutTruncated } = yield* git([
        "log",
        `--max-count=${MAX_COMMITS}`,
        "--no-color",
        "--format=%h %s%n%w(0,4,4)%b",
        `${yield* commitOf(from)}..${yield* commitOf(to)}`,
      ]);
      return stdout === ""
        ? "No commits."
        : clip(linesOf(stdout), Infinity, "Use a later from.", stdoutTruncated);
    }),
    read_file: Effect.fn("CheckoutReader.read_file")(function* (input) {
      const path = yield* repositoryPath(input.path);
      const commit = yield* commitOf(input.commit);
      const entry = (yield* git(["ls-tree", "-z", "--full-tree", commit, "--", path])).stdout;
      const [, mode, sha] = /^(\d{6}) \w+ ([0-9a-f]{40,64})\t/.exec(entry) ?? [];
      if (mode === undefined || sha === undefined) return yield* refuse(`No file ${path}.`);
      if (mode === "120000") {
        return yield* refuse(`${path} is a symbolic link, and links are not followed.`);
      }
      if (mode === "160000") return yield* refuse(`${path} is a submodule.`);
      if (mode === "040000") return yield* refuse(`${path} is a folder. Use list_files.`);
      const blob = yield* git(["cat-file", "blob", sha], MAX_BLOB_BYTES);
      if (blob.stdout.includes("\0")) return `${path} is a binary file.`;
      // The last line of a cut file may be half a line.
      const lines = linesOf(blob.stdout).slice(0, blob.stdoutTruncated ? -1 : undefined);
      const start = Math.max(1, input.start ?? 1);
      const end = Math.max(start, input.end ?? lines.length);
      const wanted = lines.slice(start - 1, end).map((line, index) => `${start + index}\t${line}`);
      const length = blob.stdoutTruncated
        ? `Only the first 4 MiB of ${path}, ${lines.length} lines, can be read. Use search to find text after that.`
        : `${path} has ${lines.length} lines.`;
      return wanted.length === 0
        ? length
        : clip(
            wanted,
            Infinity,
            `${length} Pass start and end.`,
            blob.stdoutTruncated && end >= lines.length,
          );
    }),
    search: Effect.fn("CheckoutReader.search")(function* ({ text, regex, path }) {
      const { stdout, stdoutTruncated } = yield* git([
        "grep",
        "-n",
        "-I",
        "--no-color",
        "--no-textconv",
        "--no-recurse-submodules",
        "--full-name",
        "--threads=1",
        regex ? "-E" : "-F",
        "-e",
        text,
        head,
        ...(yield* pathArgs(path)),
      ]);
      const matches = linesOf(stdout).map((line) => line.slice(head.length + 1));
      return matches.length === 0
        ? "No matches."
        : clip(matches, MAX_MATCHES, "Narrow the text or pass path.", stdoutTruncated);
    }),
    list_files: Effect.fn("CheckoutReader.list_files")(function* ({ path }) {
      const scope = yield* pathArgs(path);
      const { stdout, stdoutTruncated } = yield* git([
        "ls-tree",
        "-r",
        "-z",
        "--full-tree",
        "--name-only",
        head,
        ...scope,
      ]);
      const files = stdout.split("\0").filter((file) => file !== "");
      return files.length === 0
        ? "No files."
        : clip(files, MAX_FILES, "Pass a folder as path.", stdoutTruncated);
    }),
  });
});

/** @public */
export const layerHandlers = (cwd: string) =>
  CheckoutToolkit.toLayer(makeHandlers(cwd)).pipe(Layer.provide(ProcessRunner.layer));

/** Needs `Stdio`. Ends, with any git it started, when the client closes stdin. */
export const layer = (cwd: string) =>
  McpServer.layerStdio({
    name: "checkout",
    version: "1",
    protocols: [McpProtocol.v2025_06_18, McpProtocol.v2026_07_28],
    onStdinEnd: "interrupt",
    // oxlint-disable-next-line t3code/no-raw-mcp-registration -- As above; every tool only reads.
    registrations: McpServer.toolkit(CheckoutToolkit).pipe(Layer.provide(layerHandlers(cwd))),
  });
