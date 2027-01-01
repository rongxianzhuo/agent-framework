# agent-framework

A minimal agent runtime, built to be **embedded** rather than run.

This repository holds `agent-framework`: the part of an agent that every agent needs
and nobody should rewrite. It gives you message types, tool definitions and the
loop that drives them. It deliberately contains no UI, no database storage, no
permission prompts, no orchestration and no provider SDKs pinned into the core.

## Why it exists

Building an agent means writing the same three things every time: a provider
call, a tool schema, and a loop that feeds tool results back to the model until
it stops calling tools. That work is boring, easy to get subtly wrong, and has
nothing to do with what makes your agent different.

`agent-framework` is that shared bottom layer. Everything above it — system prompt,
context trimming policy, storage beyond an optional JSON history file, approvals, sub-agents — stays with the agent that
imports it.

## Design constraints

These are load-bearing. A change that breaks one of them needs a written
argument.

- **The core has no dependencies.** `import ... from "agent-framework"` loads nothing
  outside the Node standard library. Two dependencies exist in the package — the
  official `openai` SDK and `quickjs-emscripten` — reachable only through
  `agent-framework/openai` and `agent-framework/run-code`. `npm install` puts both on
  disk either way; a core-only agent never loads either, and `npm run check:package`
  fails if that ever changes. QuickJS loads lazily on the first `run_code` execution.
- **No global state.** Several instances can run in the same process. The core
  holds no singletons and discovers no configuration. An explicitly configured
  `historyFile` is resolved against the working directory and loaded by that Agent.
  (The OpenAI adapter does fall back to `OPENAI_API_KEY` when no key
  is passed to it, which is the one deliberate exception and is documented on that
  option.)
- **Explicit I/O.** The stateless loop only calls the tool and client objects you
  hand it. Agent file storage runs only with `historyFile` configured; built-in
  tools perform I/O only when explicitly registered and executed.
- **Data in, data out.** `run` returns the full message list rather than hiding
  state internally. Hooks can explicitly replace that history. The optional
  `Agent` class retains the resulting list per instance and, when an explicit
  `historyFile` is configured, writes each committed turn to that JSON file.
- **Small surface.** Message types, tools, `run`, an `Agent` class, a few hooks.

Provider adapters live under `src/providers/` and the sandbox engine under
`src/sandbox/`. `src/` is the only place allowed to import a package: the provider
adapters and the sandbox engine do.

## Entry points

Eight, so importing the core does not pull an adapter, built-in tool or engine
into your process:

| Import | What you get |
| --- | --- |
| `agent-framework` | Agent, loop, messages, tools, schema, hooks. Node built-ins only. |
| `agent-framework/openai` | The OpenAI Chat Completions adapter, plus the message mapping. Loads the `openai` SDK. |
| `agent-framework/faux` | A scripted `LLMClient` for tests. |
| `agent-framework/conformance` | `runConformance`, for anyone writing their own adapter. |
| `agent-framework/tools` | Optional filesystem tools and the OpenAI PNG image generator. |
| `agent-framework/run-code` | The `run_code` tool and its QuickJS sandbox. The WebAssembly engine loads on first execution. |
| `agent-framework/workflow` | `Node`, a tool-using workflow node that returns a structured output-tool result or, without an output tool, the final reply text; and `DocumentEditorNode`, whose model edits an in-memory document through read/write/edit tools. |
| `agent-framework/followup` | `suggestFollowups`, which suggests the user's next action for an input box. |

Requires Node 22 or later. TypeScript consumers need `@types/node`; the
declarations use `AbortSignal`, `ReadableStream` and `fetch`, which is why the
package needs no `DOM` lib.

The full guide, including how to write your own adapter and what to watch out
for, is in [docs/integration.md](docs/integration.md).

## Install in another project

Install straight from the repository. In your application's root directory (the
one containing its `package.json`), run:

```sh
npm install github:rongxianzhuo/agent-framework
```

This clones the source and compiles it during install through the package's
`prepare` script, so there is no separate build step for you to run. The install
records the dependency in your application's `package.json` and updates its
lockfile. Alternatively, merge this into your existing `package.json`:

```json
{
  "dependencies": {
    "agent-framework": "github:rongxianzhuo/agent-framework"
  }
}
```

Then run `npm install` in that application. Both forms declare the same
dependency. Imports use `agent-framework` and its subpaths either way, as shown
below.

Two things follow from installing source rather than a prebuilt archive. The
install needs the `typescript` devDependency, which npm fetches from the registry
and uses to compile `src/` into `dist/`, so it takes about twenty seconds and
needs network access to the registry — an install that is otherwise fully offline
will fail. And the result tracks the default branch, which moves: a plain
`npm install` will not pick up newer commits, because the lockfile pins the commit
it recorded. To upgrade, run the install command again with the package name so
npm re-resolves it:

```sh
npm install agent-framework@github:rongxianzhuo/agent-framework
```

The lockfile pins a commit, so an install is reproducible across a team even
though the dependency itself moves. Pin a commit explicitly
(`github:rongxianzhuo/agent-framework#<commit>`) when you want that commit recorded
in `package.json` too. Do not pin the `v0.1.0` tag: it predates the `prepare`
script, so it installs uncompiled source and fails on first import.

## ESM and TypeScript setup

The package is ESM-only. There is no CommonJS entry point, so `require()` fails
with `ERR_PACKAGE_PATH_NOT_EXPORTED` — use `import`, set `"type": "module"` in a
JavaScript project, or `await import("agent-framework")` from a CommonJS file.

TypeScript must use a `moduleResolution` that understands `exports` subpaths:

```json
{
  "compilerOptions": {
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "target": "ES2022",
    "types": ["node"]
  }
}
```

`"moduleResolution": "node"` cannot resolve `agent-framework/openai` or
`agent-framework/tools`, and with `node16`/`nodenext` the project's `package.json`
also needs `"type": "module"`. `@types/node` is required because the declarations
reference `AbortSignal` and `fetch`; the `DOM` lib is not needed.
`docs/integration.md` covers the details and the errors each mistake produces.

## Usage

For a conversation, create one `Agent` and send it each user input:

```ts
import { Agent } from "agent-framework";
import { openaiClient } from "agent-framework/openai";

const agent = new Agent({
  client: openaiClient({ baseURL: "https://api.openai.com/v1" }),
  model: "gpt-4o-mini",
  system: "You are a helpful assistant.",
});

await agent.run("My name is Alex.");
const result = await agent.run("What is my name?");
// agent.messages is a snapshot; save it wherever you like.
```

`Agent` accepts tools, hooks and generation defaults. Each call can supply
`onEvent`, `signal` and other execution overrides. It has no terminal or rendering
logic. Set `historyFile` to load conversation history at construction and save
each validated turn automatically.

```ts
const agent = new Agent({ client, model: "your-model", system: "Be helpful.",
  historyFile: "./history.json" });
await agent.run("Hello");
```

The file contains a JSON `Message[]` without system messages. A missing file
starts an empty conversation. `agent.setSystemPrompt()` changes the prompt
without clearing the conversation. Each committed turn overwrites the file with
the full current history, including paired tool calls and results, and requires
an existing parent directory. `compact()`, `reset()` and `replaceMessages()` also
update the file. Context compression is reflected in the saved history. See
[history persistence](docs/integration.md#json-history-persistence) for details.

For explicit transcript ownership, use the stateless `run` function:

```ts
import { readFile } from "node:fs/promises";
import { run, defineTool, textResult } from "agent-framework";
import { openaiClient } from "agent-framework/openai";

const read = defineTool<{ path: string }>({
  name: "read",
  description: "Read a file and return its contents.",
  parameters: {
    type: "object",
    properties: { path: { type: "string" } },
    required: ["path"],
    additionalProperties: false,
  },
  execute: async (args) => textResult(await readFile(args.path, "utf8")),
});

const client = openaiClient({ baseURL: "https://api.openai.com/v1" });

const result = await run({
  client,
  model: "gpt-4o-mini",
  messages: [
    { role: "system", content: [{ type: "text", text: "You are a coding agent." }] },
    { role: "user", content: [{ type: "text", text: "What is in src/index.ts?" }] },
  ],
  tools: [read],
  onEvent: (event) => {
    if (event.type === "text_delta") process.stdout.write(event.text);
  },
});

// Persist this wherever you like; pass it back in to continue.
await save(result.messages);
```

`run` returns `{ messages, usage, turns, stopReason, error? }`. It does not throw
for model or tool failures — those come back in the result.

When you want a conversation that reuses the agent's configuration without
becoming part of its own conversation, use `agent.complete(messages)`:

```ts
const result = await agent.complete([
  { role: "system", content: [{ type: "text", text: "You summarise pull requests." }] },
  { role: "user", content: [{ type: "text", text: diffText }] },
]);
const summary = result.messages.at(-1);
```

It runs the same loop with the agent's client, model and tools, and returns the
same `RunResult`, but its `messages`, `lastRequest` and `historyFile` are untouched,
and the agent's default `hooks` and `onEvent` do not run. The transcript is used
exactly as given, so its system prompt is the one in effect. Context compression
is skipped: the transcript is thrown away, so summarising it would waste a request.
`toolOverride` defaults to `"inherit"`; use `"allow"` to ignore the agent's tool
overrides, or `"deny"` / `{ deny: text }` to reject every tool call.

To disable a configured tool temporarily without changing the tool list, set a
fixed result with `agent.setToolOverride(name, text)`:

```ts
agent.setToolOverride("web_search", "web_search is temporarily unavailable.");
await agent.run("What changed today?");
agent.clearToolOverride("web_search");
```

The model still sees the tool definition, so the prompt cache stays valid, but a
call to the overridden tool skips `execute()` and receives the configured text as
a normal tool result. `setToolOverrideForAll(text)` applies one reply to every
configured tool; `clearToolOverride(name)` restores one and `clearToolOverrides()`
restores all. Overrides are in-memory state, apply to `run()` and by default to
`complete()`, and are not cleared by `reset()` or written to `historyFile`.

Each definition keeps its own argument type, which is why a collection holding
tools of different shapes is typed `AnyTool[]` (`AnyTool` is `ToolDefinition<never>`).
A concrete tool does not fit `ToolDefinition<unknown>`, because the argument
position makes the type contravariant. `tools`, `ToolRegistry` and
`hooks.onToolCall`'s `tool` all use `AnyTool`.

```ts
import { type AnyTool } from "agent-framework";

const tools: AnyTool[] = [read, search];
```

## Built-in tools

```ts
import {
  createEditFileTool,
  createGenerateImageTool,
  createListDirectoryTool,
  createReadFileTool,
  createReadImageTool,
  createWriteFileTool,
} from "agent-framework/tools";

const agent = new Agent({
  client,
  model,
  system: "You are a coding agent.",
  tools: [
    createListDirectoryTool({ rootDir: "/srv/workspace" }),
    createReadFileTool({ maxBytes: 1024 * 1024, rootDir: "/srv/workspace" }), // 1 MiB
    createReadImageTool({ timeoutMs: 10_000, rootDir: "/srv/workspace" }),
    createWriteFileTool({ rootDir: "/srv/workspace" }),
    createEditFileTool({ rootDir: "/srv/workspace" }),
    createGenerateImageTool({ rootDir: "/srv/workspace" }),
  ],
});
```

Without `rootDir`, every path-taking tool requires an absolute path. Set it to an absolute
directory and `path` becomes relative to that directory, with results outside it
rejected; absolute paths are still accepted when they land inside, and symbolic
links are resolved before the boundary is checked. The directory itself is validated
when the tool is created. `read_file` returns UTF-8 text; `read_image`
returns a Base64 image block for PNG, JPEG, GIF or WebP, identified by file
signature. Each factory accepts optional `name`, `timeoutMs` and `rootDir` settings
and returns an ordinary `ToolDefinition`. Registration is explicit; permissions still
use your existing `onToolCall` hook. Importing `agent-framework` alone loads none of these tools.
The configured directory never reaches the model: descriptions state the rule
without the path, and filesystem errors are rewritten to quote the path the model
gave rather than the resolved one.

`list_directory` accepts `{ path }` and returns the immediate entries of one
directory, sorted by name, one per line. A trailing `/` marks a directory and a
trailing `@` marks a symbolic link; subdirectories are never descended into. An
optional `maxEntries` caps the count and reports how many names were withheld.

`write_file` accepts `{ path, content }` and creates or overwrites a UTF-8 text
file. Empty content clears the file. Parent directories must already exist, and
success returns a text confirmation with the number of bytes written.

`edit_file` accepts `{ file_path, old_string, new_string, replace_all? }` to
replace exact literal text in an existing UTF-8 file. `replace_all` defaults to
false: no match or multiple matching positions return an error without writing.
Set it to true to replace all non-overlapping matches. `old_string` must be
nonempty; an empty `new_string` deletes the matched text.

`generate_image` accepts `{ prompt, size?, transparent? }` and calls the OpenAI
Images API to generate a PNG. The factory requires `rootDir`, and each result is
saved there under a fresh `<uuid>.png` filename; the model never chooses a
path. The directory must already exist, and writes are atomic. The factory takes an
explicit `apiKey` parameter (missing or blank fails at execution) and never reads
`.env`, process environment variables or any other ambient configuration.
`baseURL` defaults to `https://api.openai.com/v1` when omitted. It also accepts `model` (default
`gpt-image-2.6-sunburst`), `size` (default `1024x1536`), `transparent` (default
false), and `compress` (default true). With compression on, the returned PNG is
re-encoded as an indexed-color PNG with at most 255 palette colors plus a reserved
transparent entry; the trade-off is color precision, not dimensions. Set
`compress: false` to keep the API image byte-for-byte. The compressor accepts 8-bit
non-interlaced PNGs. The tool returns a text confirmation with the generated
filename and byte counts, not an image block; pair it with a `read_image` tool
rooted at the same directory when the model needs to inspect the result.
Compression is a factory setting, not a model argument. The factory option
`formatResult(image, ctx)` can replace the default `ToolResult` after a successful
save; it receives `{ path, prompt, model, size, transparent, compressed,
originalBytes, bytes }` and may return either a `ToolResult` or a promise of one.

`read_file` rejects obvious binary content and invalid UTF-8 rather than sending
garbled text to the model. Detection uses contents, not filename extensions;
other text encodings must be converted to UTF-8 first.

`read_file` also accepts `maxBytes`: a non-negative safe integer specifying the
maximum file size in bytes. Omit it for no limit; zero allows only empty files.
Files exactly at the limit are accepted. Larger files fail without returning
partial text. Reads are bounded even if a file grows after its size is checked.

The model may pass `offset` and `limit` together to read a line range:

```json
{ "path": "notes/todo.txt", "offset": 10, "limit": 20 }
```

This skips 10 lines and returns at most 20 lines (lines 11–30). `offset` is a
non-negative integer, `limit` is a positive integer, and both must be supplied or
both omitted. Omitting both reads the whole file. Original line endings are
preserved; an offset beyond EOF returns empty text. `maxBytes` still limits the
entire file, even when a line range is requested.

## Running JavaScript

`run_code` executes a model-supplied script in a fresh QuickJS runtime. It is not
a Node process: the sandbox has QuickJS's standard JavaScript built-ins and a
`console`, but no ambient filesystem, network, timers, environment variables,
`process`, `require` or `import`. Each call starts with fresh globals.

```ts
import { Agent } from "agent-framework";
import { createQuickJsSandbox, createRunCodeTool } from "agent-framework/run-code";

const agent = new Agent({
  client,
  model,
  system: "You are a coding agent.",
  tools: [createRunCodeTool({ sandbox: createQuickJsSandbox() })],
});
```

The tool's only argument is `{ code }`, the body of an async function. `return`
produces the result and top-level `await` works. `console.log`, `info`, `debug` and
`dir` write stdout; `console.warn` and `error` write stderr. The return value is
JSON-encoded, so `undefined` becomes `null` while circular values and BigInts fail
the call. A successful result is a JSON object `{ result, stdout, stderr,
durationMs }`. A script error, timeout, limit breach or a promise that never
settles produces a failed tool result with an `error` field plus whatever output
was captured.

Developer limits default to 10 seconds, 128 MiB of heap, 100,000 characters of code,
32,000 characters per output stream and 32,000 characters of JSON result. They are
passed to the sandbox and are not model arguments:

```ts
createRunCodeTool({
  sandbox: createQuickJsSandbox(),
  timeoutMs: 5_000,
  memoryLimitMb: 64,
  maxOutputChars: 8_000,
  maxResultChars: 8_000,
});
```

Host functions can be exposed to scripts. They are called as globals and may be
synchronous or asynchronous:

```ts
createQuickJsSandbox({
  functions: {
    lookupPrice: {
      description: "Return the unit price in cents for a SKU.",
      run: async (sku: string) => (sku === "A-123" ? 4_200 : null),
    },
  },
});
```

Scripts call `await lookupPrice("A-123")`. Arguments and results cross as JSON, so
they must be JSON-compatible; a thrown or rejected host error becomes a script
error. Each function is an explicit capability: the sandbox can do whatever that
function does, and still has no ambient Node APIs. Register only functions that
validate their input and return data the model may see. Host function calls are not
separate agent tool calls: `onToolCall` and tool overrides see only `run_code`, so
one approval of `run_code` covers every function its sandbox exposes. Give each
function a description; the sandbox's `describe()` text is appended to the
`run_code` tool description so the model knows it exists. A synchronous host function
cannot be interrupted while it blocks, and a timeout or cancellation stops the
sandbox waiting for an async function but cannot force that function's own work to
stop.

`createRunCodeTool` accepts any `CodeSandbox` implementation. The shipped
`createQuickJsSandbox` runs QuickJS compiled to WebAssembly; the engine loads on
the first execution, not when `agent-framework/run-code` is imported. The sandbox's
contract is the isolation boundary, so it has its own entry point rather than
living in `agent-framework/tools`. A custom sandbox must run each script in a fresh
isolated context, expose no ambient host capabilities, enforce the supplied limits
and return JSON-compatible data. Capabilities it deliberately exposes must be
described by its optional `describe()` method, which the tool appends to its
description.

## Image inputs

Use a vision-capable model and pass text and images as user content blocks:

```ts
await agent.run([
  { type: "text", text: "Compare these images." },
  { type: "image", url: "https://example.com/photo.jpg" },
  { type: "image", mimeType: "image/png", data: imageBase64 },
]);
```

Base64 data has no `data:` prefix and requires a MIME type. URL images use a
fully qualified HTTP(S) URL accessible to the model provider. Each image has one
source. The OpenAI-compatible adapter sends URLs unchanged and wraps Base64 as
a data URL. The framework does not download URL images. Images remain in history
for followup questions and can be removed by your context compression policy.

## Context compression

`Agent` optionally accepts a strategy. A bundled one is included:

```ts
import { createSummarizingCompression } from "agent-framework";

const agent = new Agent({
  client,
  model: "gpt-4o",
  system: "Be helpful.",
  contextCompression: createSummarizingCompression({
    client: summaryClient,   // often a cheaper model
    model: "gpt-4o-mini",    // the model that writes the summary
    threshold: 200_000,      // compress at or above this many tokens
    keepRecentMessages: 4,   // trailing messages left verbatim
  }),
});
```

By default a summary discards topics that have ended and keeps what the open ones
need, plus any rule from the user that still applies to later work. Replace that
wording with `summaryInstruction` when a project wants a summary shaped
differently; the rest of the request is unchanged.

At the end of each turn, when the response and any tool results are already in the
transcript, the strategy checks the usage the provider just reported. Once it
reaches the threshold, the oldest part of the conversation is replaced by one
summary message placed directly after the system prompt, and the recent messages
are kept verbatim. Measuring at that moment uses the exact cost of the request that
just finished. A summary request that fails leaves history untouched and the run
continues. `onError` reports failures and `onCompress` reports successful
replacements. The summary is an ordinary message that is saved with the rest of
the transcript. Later compressions fold it into the next summary.
Omit `contextCompression` or set it to `null` to disable compression.

`agent.compact()` runs that compression right away, without calling the model, which
suits the end of a session or a finished task. Calling it is the decision: the
strategy's `shouldCompress` is not consulted, so a conversation below the threshold
is compressed too, and the call reports `true` even when the strategy hands the
transcript back unchanged. It resolves to `false` when compression is disabled, a
`run()` is in flight, or the signal was already aborted. With `historyFile`, the
compressed transcript is saved before the call resolves.

You can also supply your own strategy:

```ts
const agent = new Agent({
  client,
  model: "gpt-4o-mini",
  system: "Be helpful.",
  contextCompression: {
    shouldCompress: ({ usage }) =>
      usage !== undefined && usage.inputTokens + usage.outputTokens > 200_000,
    compress: ({ messages, signal }) => summarizeHistory(messages, signal),
  },
});
```

`summarizeHistory` is your function returning a replacement `Message[]`, including
the leading system message. The check runs at the end of every turn, including
turns that ran tools; a valid replacement becomes the history the run continues
from. Omit the strategy or set it to `null` to disable it.
To run unrelated work around compression, set `compressionHooks` alongside the
strategy. `beforeCompress` runs only when compression will happen and `afterCompress`
runs after the strategy returns a replacement; each receives `trigger` (`"run"` or
`"compact"`), `messages`, `usage`, `signal` (plus `turn` during runs), and
`afterCompress` also gets `compressed`. Hooks run in order, cannot replace the transcript, and throwing aborts
compression without changing history. See the guide for commit timing.

```ts
const agent = new Agent({
  client,
  model: "gpt-4o",
  system: "Be helpful.",
  contextCompression: compression,
  compressionHooks: {
    beforeCompress: ({ trigger }) => log.info("compressing", trigger),
    afterCompress: ({ compressed }) => log.info("compressed to", compressed.length),
  },
});
```

`agent.lastRequest` exposes the latest individual request's model, provider and
optional usage across runs. See the guide for failure and hook semantics.

## Follow-up suggestions

To suggest the user's next action, import the followup entry point:

```ts
import { suggestFollowups } from "agent-framework/followup";

const result = await suggestFollowups({
  client: cheapClient,
  model: "gpt-4o-mini",
  messages: agent.messages,
  signal,
});
if (result.error !== undefined) console.warn(result.error.message);
showGhostText(result.suggestion); // "" when there is nothing to suggest
```

Or ask an `Agent` after a turn:

```ts
const agent = new Agent({
  client,
  model: "gpt-4o",
  system: "You are a coding agent.",
});

await agent.run("What is in src/index.ts?");
const { suggestion } = await agent.suggestFollowup({ signal });
```

Both return `{ suggestion, usage?, error? }`. The suggestion is a single line,
stripped of control sequences, list markers, wrapping quotes and a `suggestion:`
prefix, and capped at 120 characters. An empty string means there is nothing
worth showing. Model failures come back in `error` instead of throwing.

The stateless call sends the transcript as given, plus a trailing instruction,
and no tools. `agent.suggestFollowup()` uses the agent's own client, model, tools
and default `providerOptions` with the current transcript, so the provider's
prompt cache can hit; last-run sampling settings are not copied. Pass
`instruction` to `suggestFollowup()` to replace the default wording. It never
changes the agent's messages, `lastRequest` or history file, and sends nothing
while a run is in flight, before a completed run, after a failed or cancelled
one, or after `reset()` or `replaceMessages()`.

Debouncing, cancelling stale requests, drawing the suggestion and choosing the
key that accepts it stay in your UI. The guide shows a wiring example.

## Hooks: the caller's four decisions

The core has no opinions about how much context fits, which tools are allowed, or
what a caller's UI should display. Those belong to the embedding agent, and each
one happens at a specific point in the loop.

```ts
const result = await run({
  client,
  model: "gpt-4o-mini",
  messages,
  tools: [deleteFile, listDir],
  hooks: {
    // Trim or inject just before the request is sent.
    onBeforeRequest: ({ request }) => ({ ...request, messages: trim(request.messages) }),

    // Permission check. Returning a denial does not stop the run: the model is
    // told "no" as a tool result and gets to try something else.
    onToolCall: ({ call }) => {
      if (call.name === "delete_file" && !isInsideTmp(call.args)) {
        return { deny: "Refused: that path is outside /tmp." };
      }
    },

    // Rewrite what the model sees. The raw value can stay in `details`.
    onToolResult: ({ result }) => ({
      ...result,
      content: result.content.map((block) =>
        block.type === "text" ? { ...block, text: redact(block.text) } : block,
      ),
    }),

    // Runs once per turn, after the response and its tool results are in.
    // Return a replacement transcript to change what the run continues from.
    onTurnEnd: ({ messages, message }) => {
      const usage = message.usage;
      return usage !== undefined && usage.inputTokens > 150_000 ? summarize(messages) : undefined;
    },
  },
});
```

Every hook is optional. `onBeforeRequest`, `onToolResult` and `onTurnEnd` chain, so a
list of them composes; `onToolCall` short-circuits, because a guard that says no
must not be overridden by a later hook that means to allow. A hook that throws ends
the run with `kind: "hook"` — a guard that crashes is not a guard. So does one that
returns a decision the loop cannot read, such as `null`.

`onBeforeRequest` returns a plain request for temporary changes. To permanently
replace history, return `{ request: updatedRequest, replaceHistory: true }`.
Only messages persist; model and generation settings remain per-request.
`onTurnEnd` replaces history directly by returning the transcript to continue from,
which is where context compression belongs: `message.usage` is the exact cost of the
request that just finished, and `messages` is what the next request would send. If
the returned transcript ends with a user message after an assistant reply, the run
continues with another model request instead of completing, so a hook can queue a
follow-up for the model. The framework validates either replacement before
committing it.

`onToolCall` can also return `{ result }` to answer without running the tool,
which is how caching and test stubs work. `onAfterTools` sees the whole batch of
tool results and can return `{ reply }` to finish with a local assistant message.

## Testing without a model

```ts
import { run } from "agent-framework";
import { fauxClient } from "agent-framework/faux";
import { runConformance } from "agent-framework/conformance";

const client = fauxClient({
  turns: [
    { toolCalls: [{ id: "c1", name: "read", args: { path: "a.ts" } }] },
    { text: "a.ts is a test file." },
  ],
});
```

`fauxClient` scripts an `LLMClient` and streams it exactly as a real adapter
does. `runConformance(client, { model })` runs six checks against any adapter —
including one you write yourself — and returns pass/fail data.

## Where to look next

- **`docs/integration.md`** — the guide: tools, hooks, errors, writing an adapter,
  and the things that surprise people.
- **`examples/index.mjs`** — a multi-turn chat bot with `list_directory`, `read_file`,
  `read_image`, `write_file`, `edit_file` and `run_code` tools. Its file tools are rooted at the
  directory you start it from, so give a path relative to it, for a text file or a
  PNG/JPEG/GIF/WebP image. `run_code` runs self-contained JavaScript in a QuickJS
  sandbox with no filesystem, network or npm access; the example also registers one
  async host function, `delayedSum`, to exercise host calls. Configure a vision-capable
  endpoint/model for image understanding; the default endpoint is DeepSeek. It prints
  tool activity and the model's reasoning above each answer, which is what
  `thinking_delta` events are for. `Agent` carries the transcript between turns;
  terminal input and rendering stay in the example. Needs `OPENAI_API_KEY`, then
  `npm run example`.
  Committed turns are saved automatically to `examples/history.json` and restored on
  restart. Stop the example and delete that file to start a new conversation.
- **`examples/ticket-triage.mjs`** — a single-node workflow that returns a
  support `team` and `priority` as JSON. With `OPENAI_API_KEY` set, run
  `npm run example:ticket-triage` for the built-in ticket or pass your own text
  with `npm run example:ticket-triage -- "My subscription renewal was charged twice."`
  Set `OPENAI_BASE_URL` and `OPENAI_MODEL` to override the default endpoint and model.

## Source layout

- `src/core/` — messages, model client contracts, schema types, errors and usage.
- `src/runtime/` — Agent, the run loop, events, hooks, transcript validation and follow-up suggestions.
- `src/tools/` — tool definitions, registry, execution, results and schema validation.
- `src/builtins/` — optional filesystem tool implementations, shared path checks and the `run_code` tool.
- `src/sandbox/` — the sandbox contract and the QuickJS engine adapter.
- `src/providers/` — concrete adapters and dependency-free shared stream assembly.
- `src/workflow/` — the `Node` primitive used to build agent workflows.
- `src/testing/` — the adapter conformance suite.

Root entry files (`index.ts`, `openai.ts`, `faux.ts`, `conformance.ts`, `tools.ts`, `run-code.ts`, `workflow.ts`, `followup.ts`) define the
public exports. Internal modules import their dependencies directly. Core modules
depend only on core; tools depend on core; runtime depends on core and tools;
workflow depends on core, tools and runtime.
Adapters depend on core and shared provider helpers; built-ins depend on core, tool
mechanisms and sandbox types; the sandbox depends only on QuickJS. `npm run
invariants` checks these boundaries and prevents the core entry point from loading
adapters, SDKs, built-in tools or the sandbox.

## Status

Implemented: message model, JSON Schema subset validation, tools, Agent, the loop, the
provider contract, hooks, JSON history persistence, context compression strategies, follow-up suggestions, built-in file readers, writer and editor, a built-in PNG image generator,
a QuickJS-backed `run_code` sandbox, a scripted provider, a conformance suite, and the OpenAI adapter.

Not implemented, on purpose: any UI, database session storage, permissions *policy* (the
hook is the mechanism; deciding who may delete what is the caller's), retries
above the adapter layer, built-in context summarization, MCP, sub-agents.
