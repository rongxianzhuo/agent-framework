# Integrating agent-framework

Everything you need to put an agent inside your own program. Written for someone
who has a project and wants a model loop in it, not for someone who wants to
understand this repository.

If you would rather read code than prose, `examples/index.mjs` is a
multi-turn chat bot with local reading, writing, editing and `run_code` tools in one
file, and its loop is the shape every embedding agent starts from. It targets
DeepSeek's endpoint and needs `OPENAI_API_KEY`. Run `npm run example`, then ask it
to read a text file by its path relative to the directory you started it from. For
images, configure a vision-capable endpoint/model and ask it to inspect a PNG, JPEG,
GIF or WebP file the same way. Ask it to run a JavaScript calculation to exercise
`run_code`; the sandbox has no filesystem, network or npm access, so scripts must be
self-contained. The example also registers an async host function, `delayedSum`, to
test host calls. `write_file` can create or overwrite text files. Its file tools are
rooted at that directory, so paths outside it are rejected; the system prompt does
not include the working directory, so the model sees only the paths you give it.

The example saves committed turns automatically to `examples/history.json` and
reloads them on restart. Try telling it your name, exit with `/exit`, run it again, then
ask for your name. To start fresh, stop the example and delete the history file.
This generated file is ignored by Git.

## What you are getting

A function called `run`. Give it a transcript and a client that can talk to a
model; it calls the model, executes whatever tools the model asks for, feeds the
results back, and repeats until the model stops asking. It returns the new
transcript. The `Agent` class wraps this function with per-instance conversation
history and reusable configuration. Both are available from `agent-framework`.

Everything else stays yours: the system prompt, what tools exist and what they
do, how much history fits, which calls need approval, where the transcript is
stored, what the user sees. Agent offers optional JSON history storage; the library has no UI, no database storage, no
configuration files and no global state.

It has two dependencies. The official `openai` SDK is used by `agent-framework/openai`;
`quickjs-emscripten` is used by `agent-framework/run-code`. Importing `agent-framework`
alone does not load either, so an agent that only wants the loop pays nothing at
runtime — though `npm install` puts both on disk regardless, because npm has no
per-entry-point dependencies. QuickJS's WebAssembly engine loads lazily on the first
`run_code` execution, not when its entry point is imported. If that matters to you,
the SDK is the price of not maintaining an SSE framer and a protocol mapping by hand.

## Install and run

Requires Node.js 22 or later. In the root of the project that will use the
framework (where that project's `package.json` lives), install it from the
repository:

```sh
npm install github:rongxianzhuo/agent-framework
```

This clones the source and runs the package's `prepare` script, which compiles
`src/` into `dist/`, so there is no build step for you to run afterwards. The
install records the dependency in your project's `package.json` and updates its
lockfile. You can instead merge the following entry into your existing
`dependencies` and then run `npm install`:

```json
{
  "dependencies": {
    "agent-framework": "github:rongxianzhuo/agent-framework"
  }
}
```

Use either the install command or the manual dependency entry; both produce the
same installation. Keep the rest of your application's existing configuration.
The installed package is named `agent-framework`; use normal package imports, not
the repository URL in code.

The install compiles source, which has three consequences worth knowing before
you run it. It needs the `typescript` devDependency, which npm downloads from the
registry — a fully offline install fails with `ENOTCACHED`. It takes roughly
twenty seconds rather than a few. And it executes the package's build script, so
an environment that disables install scripts cannot use this dependency; npm runs
`prepare` for git dependencies regardless of `--ignore-scripts`.

The dependency follows the default branch, but the lockfile records the specific
commit that was installed. A plain `npm install` will not move it: to upgrade, run
the install command again with the package name so npm re-resolves it:

```sh
npm install agent-framework@github:rongxianzhuo/agent-framework
```

Commit the resulting `package.json` and lockfile changes. To pin a commit
explicitly, use `github:rongxianzhuo/agent-framework#<commit>`; the lockfile then
contains it from the first install, and the dependency is repeatable in
`package.json` as well. Do not pin `v0.1.0` — it predates the `prepare` script, so
it installs uncompiled source and fails on first import.

That is enough to install. The package is ESM-only, so the project also needs
`"type": "module"` in its `package.json` (or a `.mjs` file extension), and a
TypeScript project needs the compiler settings in the next two sections. Read
them now if the import does not resolve; otherwise skip to the example at the end
of this section.

### The package is ESM-only

`agent-framework` ships ES modules and nothing else. There is no CommonJS entry
point, and `require("agent-framework")` fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`.
This is a decision, not an oversight: the package has no build step that emits a
second module format, and a single format keeps the `exports` map honest.

For a JavaScript project, add `"type": "module"` to its `package.json` and use
`import`. From a CommonJS file, load the package dynamically:

```js
const { Agent } = await import("agent-framework");
```

For TypeScript, the compiler must be told to resolve `exports` subpaths. The
setting that matters is `moduleResolution`; `"node"` (the old default) cannot see
`agent-framework/openai`, `agent-framework/tools` or the other subpaths and
reports "Cannot find module":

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

`"module": "esnext"` with `"moduleResolution": "bundler"` also works, and is what
a project using a bundler or `tsx` usually wants. With `node16`/`nodenext`, the
consuming `package.json` must also say `"type": "module"`; otherwise TypeScript
rejects the import with TS1479, because it would have to emit `require` calls for
an ESM package.

`@types/node` is required, and `"types": ["node"]` is worth setting explicitly:
the declarations reference `AbortSignal`, `fetch` and `ReadableStream`, so a
project that pins `lib` to a bare `ES2023` without Node types fails with
"Cannot find name 'AbortSignal'". The package does not need the `DOM` lib and does
not ship one.

```ts
import { readFile } from "node:fs/promises";
import { run, defineTool, textResult } from "agent-framework";
import { openaiClient } from "agent-framework/openai";

const read = defineTool<{ path: string }>({
  name: "read_file",
  description: "Read a text file.",
  parameters: {
    type: "object",
    properties: { path: { type: "string", description: "Path to read." } },
    required: ["path"],
    additionalProperties: false,
  },
  execute: async (args) => textResult(await readFile(args.path, "utf8")),
});

const client = openaiClient({ baseURL: "https://api.openai.com/v1" }); // reads OPENAI_API_KEY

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

// `result.messages` is the whole transcript. Write it wherever you keep state —
// JSON on disk, a database row, a value in your UI's state store. `run` itself
// keeps nothing between calls.
const answer = result.messages.filter((m) => m.role === "assistant").at(-1);
console.log("\n\n" + (answer?.content.find((b) => b.type === "text")?.text ?? "(no text)"));
```

That is a complete program: it installs, calls a model, runs a tool, streams the
output, and prints the final answer. Everything below explains the pieces.

Requires Node.js 22 or later. TypeScript projects need `@types/node` — the public
types use `AbortSignal`, `ReadableStream` and `fetch`, and no `DOM` lib is
required.

### If the import fails with a missing dist file

A `dist/` directory does not exist in the repository itself; it is generated. That
is why an install that skips `prepare` produces a package whose `main` points at
a file nobody built, and why the error you see in that case is a module-not-found
error about `dist/index.js` rather than anything that names the real problem.

The install command above avoids that, because npm runs `prepare` for git
dependencies. The common way to lose it is to install a tarball URL instead — the
repository's source archive
(`https://github.com/rongxianzhuo/agent-framework/archive/refs/tags/v0.1.0.tar.gz`)
or any `.tar.gz` built from the source. npm does not run `prepare` for tarball
dependencies, so nothing is compiled. If you switched an existing dependency to
such a URL, delete the `node_modules` entry and its lockfile record and reinstall
with the `github:` form.

## Stateful conversations with Agent

```ts
import { Agent } from "agent-framework";

const agent = new Agent({
  client,
  model: "gpt-4o-mini",
  system: "You are a coding agent.",
  tools: [read],
});

await agent.run("Read a.ts", { onEvent });
await agent.run("Summarize the file", { onEvent }); // automatically includes history

const saved = agent.messages;      // the saved file: turns only
const prompt = agent.system;       // "You are a coding agent.", required by the call
agent.reset();                     // restores the current system prompt
agent.replaceMessages(prompt, saved);  // puts both halves back
agent.setSystemPrompt("You are a reviewer.");  // changes the prompt, keeps the turns
```

`agent.messages` is the transcript and `agent.system` is the prompt; together they
are the whole conversation. `replaceMessages(systemPrompt, messages)` takes them
as two arguments, so a stored prompt and a stored transcript recombine exactly.
The prompt is required by both the constructor and `replaceMessages()`, and must
be a string in both; it may be empty, which is a conversation that says nothing
up front rather than an error. `setSystemPrompt()` changes only the prompt while
keeping the rest of the conversation, and accepts an empty string too. The `messages` argument must not contain system
messages; a transcript carrying a second prompt is rejected rather than silently
resolved in favour of one of them. Every check runs before anything is written,
so a rejected call leaves the agent unchanged — tool-call/result pairing
included.

Pass a string or an array of content blocks to `agent.run(input, options)`.
Constructor options supply defaults; per-call execution options such as `signal`,
`maxTurns`, `onEvent`, `hooks` and sampling settings override those defaults for
that call only. A per-call listener or hooks object replaces the default one.
The return value is the same `RunResult` as `run()`; usage and turns cover only
that execution, while messages contain the entire conversation.

Call `agent.run()` without input to continue after a turn limit or retry a failed
model request without adding the same user message again. Model errors and
cancellations retain the returned transcript. If cancellation or a hook failure
left unanswered tool calls, the next run throws before contacting the model.
Inspect `agent.messages`, supply the actual tool outcomes with
`replaceMessages()`, or explicitly `reset()` to start a new conversation. Agent
does not automatically replay tools, since they may already have had side effects.

Snapshots and returned results cannot mutate Agent's stored message data. Opaque
tool-result `details` are kept by reference so application objects remain usable;
their ownership and serialization stay with the caller. `replaceMessages()` checks
tool-call/result pairing before accepting history. Concurrent runs or history
edits during a run are rejected; use separate instances for separate conversations.
Input, rendering, storage configuration and retry policy remain application responsibilities.

### `complete()` — one conversation that leaves no trace

`agent.complete(messages, options?)` runs a whole conversation from a transcript
you supply and returns the result, reusing the agent's client, model, tools and
sampling settings. Nothing about the agent changes: its `messages`, its
`lastRequest` and its `historyFile` are all untouched, and the agent's default
`hooks` and `onEvent` do not run.

```ts
const result = await agent.complete([
  { role: "system", content: [{ type: "text", text: "You summarise pull requests." }] },
  { role: "user", content: [{ type: "text", text: diffText }] },
]);
const summary = result.messages.at(-1);
```

The whole loop applies, so a response that asks for tools gets them executed and
fed back until the model stops asking. This is a stateless `run()`, not a single
request — the point is the shared configuration, not a narrower execution.

`messages` is used exactly as given, system prompt included. The agent's own
`system` is not prepended and no system message is added when the transcript has
none, so the prompt this completion runs under is the one you wrote.

Context compression is off even when the agent has `contextCompression`: the
transcript is discarded after the call, so compressing it would spend a summary
request on history nobody will read. If a completion needs hooks or events, pass
them per call; they apply to this call only.

`toolOverride` controls how `complete()` treats tool calls:

- `"inherit"` (default): use the agent's `setToolOverride()` / `setToolOverrideForAll()` overrides.
- `"allow"`: ignore the agent's overrides and allow real tool execution.
- `"deny"` or `{ deny: text }`: reject every tool call with `isError: true` and the given text; `"deny"` uses `"Tool calls are not allowed in this completion."`.

```ts
await agent.complete(messages, { toolOverride: "allow" });
await agent.complete(messages, { toolOverride: { deny: "Tool use is disabled here." } });
```

Because it reads no instance state, `complete()` may be called while `run()` is in
flight. Two concurrent `run()` calls remain rejected.

### Temporarily overriding a tool's result

Use `agent.setToolOverride(name, text)` to make a configured tool return fixed
text without executing it. The tool remains in the model's tool list, so the
request prefix and provider prompt cache stay unchanged.

```ts
agent.setToolOverride("web_search", "web_search is temporarily unavailable; answer from existing context.");
await agent.run("What changed today?");
agent.clearToolOverride("web_search"); // restore the real tool
```

Use `agent.setToolOverrideForAll(text)` to give every configured tool the same
reply in one call; it replaces existing per-tool replies. `clearToolOverride(name)`
restores one tool and `clearToolOverrides()` clears all. Setting an unknown tool
name throws. Overrides are in-memory Agent state: they are
not written to `historyFile`, are not cleared by `reset()`, and apply to `run()`
and by default to `complete()` (which can opt out with `toolOverride: "allow"` or
replace them with `toolOverride: "deny"` / `{ deny: text }`). Changes affect
subsequent tool calls, including calls later in an in-flight run; a tool that is
already executing is not interrupted.

The synthetic result is a normal successful `toolResult` with the given text, so
the loop emits `tool_start` and `tool_end` and the model sees the text as the tool
answer. The internal override runs before user `onToolCall` hooks, while
`onToolResult` hooks still see and may rewrite the returned result.

## JSON history persistence

Pass `historyFile` when constructing an Agent. Its history is loaded at
construction and saved automatically as the conversation commits.

```ts
const agent = new Agent({
  client,
  model: "your-model",
  system: "You are a helpful assistant.",
  historyFile: "./history.json",
});
await agent.run("Hello");
```

Construction synchronously loads a UTF-8 JSON array of framework messages without
system messages. The current system prompt is prepended in memory. A missing
file starts empty; the parent directory must already exist. Relative paths are
resolved at construction. Invalid JSON or incomplete tool-call/result pairs throw.

`run()` writes the non-system transcript after each turn passes `onTurnEnd` and
transcript validation. A tool turn is written before the next model request, and
a final reply is written before `run()` returns. A failed request, cancelled run
or partially assembled tool turn is not written; turns committed earlier in the
same run remain on disk. If a write fails, `run()` ends with
`stopReason: "error"` and a message starting with `Could not write history file`;
`agent.messages` still holds the transcript, and a later committed turn writes
the full transcript again.

`compact()` writes the compressed transcript before resolving, rejecting without
changing the in-memory transcript if the write fails. `reset()` and
`replaceMessages()` write synchronously and throw before changing memory if the
write fails. `setSystemPrompt()` does not write because system prompts are not
stored. `complete()` and `suggestFollowup()` leave `historyFile` untouched.

The file overwrites the non-system messages and reflects any compression and
history replacements already applied to the Agent. The system prompt comes from
the constructor's `system` option or from `setSystemPrompt()` or
`replaceMessages()`. A file and a prompt recombine into a conversation, which is
why `replaceMessages()` takes them as two arguments.
Each saved message contains only the applicable fields from `role`, `content`,
`toolCalls`, `toolCallId`, `toolName` and `isError`. Content blocks (including
images and thinking signatures) and tool-call arguments remain intact. Usage,
model, provider, tool details and `stopReason` are omitted. Loading infers
assistant `stopReason` as `toolUse` or `stop`, restores saved tool-result error
flags, and defaults a missing `isError` to `false`. Older files with extra fields
can still be loaded.

Writes go through a sibling temporary file and rename, so a failed write does not
truncate the previous history. Applications sharing a file across multiple
instances must coordinate those writes.

## Image understanding

Image input works through the OpenAI-compatible Chat Completions adapter when
the selected endpoint and model support vision. `Agent.run()` accepts structured
user content, so no extra vision-specific execution API is needed:

```ts
import { readFile } from "node:fs/promises";
import { Agent } from "agent-framework";

const agent = new Agent({ client, model: "your-vision-model", system: "Describe images accurately." });
const imageBase64 = (await readFile("/absolute/path/photo.png")).toString("base64");

await agent.run([
  { type: "text", text: "Describe these two images." },
  { type: "image", mimeType: "image/png", data: imageBase64 },
  { type: "image", url: "https://example.com/photo.jpg" },
]);
await agent.run("What differences do you see?");
```

`ImageBlock` is a union of `Base64ImageBlock` and `UrlImageBlock`:

- Base64: `{ type: "image", mimeType, data }`, where `data` is raw Base64 without
  a data-URL prefix. The existing format is unchanged.
- URL: `{ type: "image", url }`, where `url` is a fully qualified HTTP(S) URL
  accessible to the provider. No MIME type or Base64 payload is needed.

Each block uses exactly one source. You may interleave text and multiple images;
their order is preserved. Low-level `run()` uses the same blocks in a user
message's `content`. The adapter encodes both forms as `image_url` parts, using a
data URL for Base64 and the original URL for remote images. The core does not
fetch remote images or read local files; file loading in the snippet is caller code.

Image blocks stay JSON-serializable and remain in conversation history, so later
questions resend those images. Existing history replacement hooks and compression
strategies can retain or remove image blocks. The framework does not upload files,
manage file IDs, cache images or automatically summarize them.

### Images returned by tools

Tools return images in `ToolResult.content`, using the same Base64 or URL blocks:

```ts
return {
  content: [{ type: "image", mimeType: "image/png", data: imageBase64 }],
};
```

Use an image block rather than wrapping Base64 in `textResult()`, so the model
receives image input instead of encoded text. The example's `read_image` reads
the supplied path inside its root directory, detects PNG/JPEG/GIF/WebP from the
file signature, and returns raw Base64 plus its MIME type. Read errors and
unsupported formats become ordinary failed tool results.

Chat Completions tool messages accept text, so this adapter keeps each `tool`
response and attaches its images in a supplementary `user` message after the
entire contiguous batch of tool results. Each image output is labeled with the
tool name and call ID. This preserves tool-call pairing even for parallel calls.
This conversion affects only the wire request: stored history retains the
original `toolResult` image blocks, and followup requests replay them correctly.

## Context compression strategies

Set `AgentOptions.contextCompression` to a `ContextCompressionStrategy` object
or a class implementing that interface. Omitting it or passing `null` disables
compression. `createSummarizingCompression()` supplies a threshold, a token
signal and a summariser; the interface stays available for your own policy.

```ts
import { Agent, type ContextCompressionStrategy } from "agent-framework";

const strategy: ContextCompressionStrategy = {
  shouldCompress: ({ usage }) =>
    usage !== undefined && usage.inputTokens + usage.outputTokens > 200_000,
  compress: ({ messages, signal }) => summarizeHistory(messages, signal),
};

const agent = new Agent({ client, model: "gpt-4o-mini", system: "Be helpful.", contextCompression: strategy });
await agent.run("Hello");
```

`summarizeHistory` is application code that returns a complete replacement
`Message[]`; it may call a separate model or use deterministic trimming. Keep
system instructions and any tool-call/result pairs you still need. Both strategy
methods can be synchronous or asynchronous. Each receives `CompressionContext`:

- `messages`: the transcript after this turn — the response, plus any tool results.
  This is exactly what the next request would send.
- `usage`: what the provider reported for the response that ended this turn, or
  `undefined` when it reported none.
- `signal`: the current run's cancellation signal, if supplied.

Agent checks once at the end of every turn, after the response and its tool results
are in the transcript. If `shouldCompress` returns true, `compress` runs once and
its output replaces the history the run continues from. Measuring here uses the
exact usage of the request that just finished, rather than a previous request's
number that the transcript has since outgrown.

The internal strategy runs before user `onTurnEnd` hooks, including per-call
overrides. Compression never re-executes tools.

The whole hook chain and both outgoing/stored transcripts must validate before
history is committed. Predicate, strategy and compression-hook exceptions return
`kind: "hook"`; broken tool pairing returns `kind: "invalidRequest"`. Neither
changes history.
Cancellation before commit returns an aborted run and retains the original
history. Once committed, the compressed history remains even if the next model
request fails. No original-history archive is retained automatically.

`lastRequest` updates for every model request and survives subsequent
`agent.run()` calls. It records the actual model selected by request hooks. Its
`usage` is absent when a request fails or no usage is reported, rather than
reusing an older successful request's usage or inventing zero. Hook failures
before a model request leave the previous request metadata unchanged.
`reset()` and `replaceMessages()` clear this metadata; restored transcripts do
not reconstruct it. `agent.lastRequest` and strategy metadata are detached
snapshots. Opaque tool-result `details` remain caller-owned references.

Reported usage describes the previous request, not the next one: new user
messages, tool output and later hook edits are not counted yet. Use the current
request to supplement that signal when necessary. Strategy model calls are
external and do not add to the Agent's own request usage accounting. The low-level
`run()` stays stateless; use its hooks directly for custom context management.

### Compression lifecycle hooks

Set `AgentOptions.compressionHooks` to run side effects around compression without
mixing them into the strategy. `beforeCompress` runs only when a compression will
happen: after `shouldCompress` accepts during a run, or directly before the
strategy in `compact()`. `afterCompress` runs once the strategy has returned its
replacement, before transcript validation and commit.

```ts
import { Agent, type CompressionHooks } from "agent-framework";

const compressionHooks: CompressionHooks = {
  beforeCompress: ({ trigger, turn, messages }) => {
    log.info("compressing", trigger, turn, messages.length);
  },
  afterCompress: ({ trigger, compressed, usage }) => {
    log.info("compressed", trigger, compressed.length, usage?.totalTokens);
  },
};

const agent = new Agent({
  client,
  model: "gpt-4o-mini",
  system: "Be helpful.",
  contextCompression: strategy,
  compressionHooks,
});
```

Hooks receive `BeforeCompressContext` or `AfterCompressContext`:

- `trigger`: `"run"` for end-of-turn compression, `"compact"` for `agent.compact()`.
- `turn`: the 1-based turn index for `"run"`; absent for `"compact"`.
- `messages`: the transcript handed to the strategy.
- `usage`: the current turn's usage, or the latest request's usage for `compact()`.
- `signal`: the cancellation signal, if any.
- `compressed` (`afterCompress` only): the complete replacement transcript the
  strategy returned.

Each hook may be a function or an array of functions; arrays run in order and every
hook runs unless one throws. Return values are ignored, so hooks observe or record
rather than replace the transcript. A hook that throws aborts compression: a run
reports `kind: "hook"` and keeps the old history, while `compact()` rejects and
leaves history unchanged. Hooks do not run when compression is disabled,
`shouldCompress` declines, or `compact()` returns false.

`afterCompress` sees the strategy's output rather than the committed transcript.
In a run it executes before remaining `onTurnEnd` hooks and before validation; in
`compact()` it executes before validation. A later hook failure, cancellation or
invalid replacement can still discard that output, so do not treat `afterCompress`
as proof that history was committed. Hooks are also not inherited by `complete()`.

### The bundled summary strategy

`createSummarizingCompression()` returns a `ContextCompressionStrategy` that
summarises the oldest part of the conversation once the latest request grows past
a token threshold. It is an ordinary strategy, so nothing about `Agent` changes:

```ts
import { Agent, createSummarizingCompression } from "agent-framework";

const compression = createSummarizingCompression({
  client: summaryClient,       // any LLMClient; often a cheaper model
  model: "gpt-4o-mini",        // the model that writes the summary
  threshold: 200_000,          // compress at or above this many tokens
  keepRecentMessages: 4,       // optional; trailing messages left verbatim
  summaryInstruction: "Summarise the open work and the rules that still apply.", // optional
  onCompress: ({ summary, droppedMessages, keptMessages }) => {
    log.info(`summarised ${droppedMessages} messages into ${summary.length} characters`);
  },
  onError: error => log.warn("context compression failed", error),
});

const agent = new Agent({ client, model: "gpt-4o", system: "Be helpful.", contextCompression: compression });
```

The trigger reads `inputTokens + outputTokens` from the response that just ended.
Cache reads are not added: `inputTokens` already contains them. When no usage was
reported, the strategy does nothing rather than guess.

`client` and `model` are both required and independent of the agent's own. A
summary rarely needs the expensive model, and reusing the agent's client would
report the summary call's own usage as the latest request, hiding how large the
conversation had actually become. Requiring `model` keeps the cost of a summary
visible in the configuration instead of inheriting it silently.

The result is `[system, summary, ...kept]`, produced at the end of the turn that
crossed the threshold. The summary is a single `user` message starting with
`[Earlier conversation summary]`, placed directly after the system prompt.
That message is part of the transcript written automatically to `historyFile`, and
`replaceMessages()` can restore it alongside the other conversation messages.
The next compression folds it into the following summary.

The cut is chosen so that the kept region never starts with a tool result whose
call was dropped; the boundary moves back to the owning assistant message.

`agent.compact()` triggers a compression without a model request, for callers that
know the conversation is ending. It goes straight to the strategy's `compress` and
does not consult `shouldCompress`, so a conversation below the threshold is
compressed as well — calling it is the decision. It resolves to `true` once the
strategy has returned, including when it handed back the transcript unchanged, and
`false` only when compression is disabled, a `run()` is in flight, or the signal was
already aborted. With `historyFile`, it writes the compressed transcript before
resolving; a write failure rejects and leaves history unchanged. It also rejects a
replacement that would break tool-call pairing. Compression hooks run around it
with `trigger: "compact"`. Because no turn is in flight, the strategy's `usage` is
the agent's latest request.

The summary request is a plain conversation, not a rewritten one. It carries the
agent's own system message, then the dropped messages exactly as they are, then a
single `user` instruction asking for a summary. No tools are offered and nothing is
carried over from a previous compression: each one is an independent request.
Images and reasoning blocks travel unchanged, so the summariser sees what the
conversation actually contained.

The instruction is the only text that shapes a summary. The default discards topics
that have ended or may not be continued, keeps what the open ones need, and carries
forward any rule from the user that still applies to later work. Set
`summaryInstruction` to replace that wording with your own; it is trimmed and must
not be empty, and it changes neither the shape of the request nor where the summary
lands in the transcript.

A failed summary request leaves history untouched and the run continues. Losing a
completed turn to a secondary request would be the worse outcome, so the strategy
swallows the error and produces no summary. `onError` is how you observe those
failures — it fires for a failed request, an error stop reason and an empty reply.
`onCompress` fires after a replacement is built, with the summary and the message
counts it replaced. Both are notifications: the return values are ignored, and a
callback that throws does not fail the run, because what it reports on has already
happened. A threshold, `keepRecentMessages`, `summaryInstruction` and the two
callbacks are validated when the strategy is created.

## Follow-up suggestions

`suggestFollowups()` and `Agent.suggestFollowup()` suggest the user's next
action so an input box can show it as ghost text. Both return one suggestion,
an empty string standing for "nothing to show".

The stateless form lives in its own entry point:

```ts
import { suggestFollowups } from "agent-framework/followup";

const result = await suggestFollowups({
  client: cheapClient,
  model: "gpt-4o-mini",
  messages: agent.messages,
  instruction: undefined, // optional, replaces the default wording
  signal,
});
```

`messages` is any transcript, system message included. The request carries the
transcript unchanged, no tools, and ends with a user message containing the
instruction. The default instruction asks for a single line suggesting the
user's next action, in the user's language, with no quotes or markdown, tells
the model not to call any tools, and tells it to write `NONE` when no next
action is clearly useful. Pass `instruction` to replace it; a whitespace-only
string is rejected. `client` and `model` are required, so the cost of a
suggestion request is always explicit.

A transcript that is empty or contains only a system message produces an empty
suggestion without a request.

Model output is cleaned before it is returned:

- ANSI escape sequences and control characters are removed.
- Only the first nonempty line is kept, and runs of whitespace collapse to one
  space.
- A leading list marker (`-`, `*`, `1.`) or `suggestion:` prefix is dropped, as
  are matching quotes, backticks or curly quotes around the whole line.
- `NONE` in any case becomes an empty string, as does a suggestion identical to
  the last user message.
- The result is capped at 120 characters.

Errors are data, like everywhere else in the loop: a failed suggestion request
returns `{ suggestion: "", error }` with the normalised error, and cancellation
returns `{ suggestion: "" }` with no error. Only misuse throws — a missing
`client` or `model`, an empty `instruction`, or a non-array `messages`.

On an `Agent`, call `suggestFollowup()` after a turn; it accepts the same
`instruction` and `signal` options:

```ts
const agent = new Agent({
  client,
  model: "gpt-4o",
  system: "You are a coding agent.",
});

await agent.run("Where are the tests?");
const { suggestion } = await agent.suggestFollowup({ instruction, signal });
```

`suggestFollowup()` reads the conversation without changing it: `messages`,
`lastRequest` and `historyFile` are untouched, no event or hook runs, and the
call does not go through `run()`. It returns `{ suggestion: "" }` without sending
a request while a run is in flight, before any run has completed, when the last
run ended with anything other than `completed` (an error, a cancellation or a
turn limit), after `reset()` or `replaceMessages()`, or when the signal was
already aborted.

The request uses the agent's own client, model, tools and default
`providerOptions`, the current transcript, and the instruction appended.
Sampling settings from the last run are not copied: they are not part of the
prompt-cache prefix, and a small `maxOutputTokens` would otherwise truncate the
suggestion. When the transcript has not been rewritten since the last request
(for example by compression), the prefix matches what the last run sent, so the
provider's prompt cache can serve it.

Debouncing keystrokes, abandoning a request that is no longer wanted, rendering
the ghost text and deciding which key accepts it are UI decisions and stay with
your application. A typical wiring keeps one abort controller per composer and
only asks for a suggestion when the input is empty:

```ts
let timer: ReturnType<typeof setTimeout> | undefined;
let inFlight: AbortController | undefined;

function onComposerChange(text: string): void {
  clearTimeout(timer);
  inFlight?.abort();
  if (text !== "") return;
  timer = setTimeout(async () => {
    const controller = new AbortController();
    inFlight = controller;
    const { suggestion, usage, error } = await agent.suggestFollowup({ signal: controller.signal });
    if (controller.signal.aborted) return;
    if (error !== undefined) console.warn(error.message);
    if (usage !== undefined) chargeSuggestionBudget(usage);
    showGhostText(suggestion);
  }, 400);
}
```

Accepting a suggestion fills the composer and sends it through `agent.run()` like
any other input; the framework never inserts the suggested text into the
transcript itself. `usage` covers the suggestion request alone, so you can count
it against a rate limit or cost budget.

## Eight entry points

| Import | Contents |
| --- | --- |
| `agent-framework` | Agent, loop, messages, tools, schema validation, hooks |
| `agent-framework/openai` | OpenAI adapter (on the official SDK), wire mapping |
| `agent-framework/faux` | A scripted client for tests |
| `agent-framework/conformance` | `runConformance`, for people writing adapters |
| `agent-framework/tools` | Optional file tool factories and their option/argument types |
| `agent-framework/run-code` | `run_code`, `createQuickJsSandbox` and the sandbox contract/types |
| `agent-framework/workflow` | `Node` for a tool-using model task that returns structured output or the final reply text, and `DocumentEditorNode` for multi-turn document editing |
| `agent-framework/followup` | `suggestFollowups` and its types, for input-box suggestions |

The split exists so that importing the loop does not load an HTTP adapter or a code
engine. Import the subpath you actually use.

## Workflow node output tools

A `Node` can run a model with ordinary tools and, optionally, an output tool for
structured results. For structured output, set `outputTool` to a declaration with
`name`, `description`, and a `parameters` map. Pass the task instructions and input
together as the `run()` prompt.

```js
import { Node } from "agent-framework/workflow";

const node = new Node({
  client,
  model,
  system: "You are a concise support triage assistant. Use the route_ticket tool to submit the final route.",
  outputTool: {
    name: "route_ticket",
    description: "Return the support team and handling priority.",
    parameters: {
      team: { type: "string", enum: ["billing", "technical", "account"] },
      priority: { type: "string", enum: ["low", "normal", "high"] },
    },
  },
});

const { team, priority } = await node.run("Triage this support ticket. My subscription renewal was charged twice.");
```

`system` sets the complete system prompt. When omitted, the node uses "Complete the
task described in the user message." and appends tool guidance when ordinary tools are
registered. A custom prompt is sent as-is; include any tool-use and output-tool
instructions it needs.

Ordinary tools are registered through the `tools` option or `registerTool()`:

```js
const node = new Node({
  client,
  model,
  outputTool: {
    name: "finish",
    description: "Submit the final answer.",
    parameters: { answer: { type: "string" } },
  },
  tools: [read],
});
node.registerTool(search);

const result = await node.run("Read the ticket, then answer it.");
```

The node has no turn limit: the model can call ordinary tools over as many turns as
it needs before calling the output tool. Pass `{ signal }` to `run()` to cancel a
long task; an aborted run rejects with the cancellation error and drops in-flight
model and tool work. The output tool is terminal: when the model calls it, the node
ends. A successful call returns its structured result; a failed call throws the
tool's own error. If the model finishes without calling the output tool, `run()`
throws. The generated tool requires every declared field and rejects extra fields.
`run()` returns the value of a single field and returns an object for other field
counts. An `outputTool` callback receives the same prompt string and can return a
declaration or a full `defineTool(...)` definition for custom execution.

With the default system prompt, registering ordinary tools tells the model to use them
as needed; when an output tool is also configured, it tells the model to submit the
final result through that tool.

`outputTool` is optional. Omit it to use the node in text mode: no output tool is
added, ordinary tools remain available if registered, and `run()` resolves to the
final assistant message's text content (thinking and other non-text blocks are
ignored) after the model answers without calling a tool. TypeScript callers should
use `Node<string>` in this mode:

```ts
const node = new Node<string>({ client, model });
const answer = await node.run("Summarise this ticket.");
```

## Document editing node

`DocumentEditorNode` edits an in-memory document through three model tools —
`read_document`, `write_document` and `edit_document` — and returns the current
document when the model replies without calling a tool:

```ts
import { DocumentEditorNode } from "agent-framework/workflow";

const editor = new DocumentEditorNode({
  client,
  model,
  document: "Draft text.",
  messages: priorConversation, // optional context before the task prompt
});

const updated = await editor.run("Make the tone more formal.", { signal });
```

There is no turn limit; cancel a long edit with `signal`. Each `run()` starts
from the constructor's document, so concurrent runs do not share intermediate
state. The optional `messages` array is copied at construction and placed after
the node's system prompt and before the task prompt; system messages in it are
kept as context. `read_document` returns the current draft, `write_document` replaces the
whole document with `{ content }`, and `edit_document` replaces exact literal
text (`{ old_string, new_string, replace_all? }`) with the same matching rules
as `edit_file`. Tool failures come back to the model as tool errors so it can
retry; a provider failure or cancellation rejects without returning a partial
document.

## The message model

A transcript is an array of messages with one of four roles:

| Role | Meaning | Notable fields |
| --- | --- | --- |
| `system` | Instructions the caller set once | `content` |
| `user` | What the human said | `content` |
| `assistant` | What the model said | `content`, `toolCalls`, `stopReason`, `usage` |
| `toolResult` | What a tool returned | `toolCallId`, `toolName`, `content`, `isError`, `details` |

`content` is an array of blocks: `{ type: "text", text }`, `{ type: "thinking", text, signature? }`,
or `{ type: "image", ... }`.

Two design choices you will notice immediately:

**An assistant message carries text and tool calls as sibling fields**, not as a
union of "a text message" and "a tool call message". Models routinely emit both in
one response, and a union would force you to narrow and re-assemble before you
could look at a turn.

```ts
const assistant = result.messages.filter((m) => m.role === "assistant").at(-1);
assistant?.content;    // what it said
assistant?.toolCalls;  // what it wants run — often both are non-empty
```

Take the **last** assistant message, not the first. A run that used tools puts
several assistant messages in the transcript, and the first one is the turn that
asked for the tool, whose `content` is usually empty. The answer to the user's
question is the last one. (`findLast` from ES2023 does the same thing in one call;
the form above works with the `ES2022` target shown earlier.)

**Tool results carry `content` for the model and `details` for you.** The model
sees a string; your UI sees structured data.

```ts
return jsonResult({ rows: 12, took: "40ms" }); // content: pretty JSON, details: the object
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
    createReadImageTool({ name: "inspect_image", timeoutMs: 10_000, rootDir: "/srv/workspace" }),
    createWriteFileTool({ rootDir: "/srv/workspace" }),
    createEditFileTool({ rootDir: "/srv/workspace" }),
    createGenerateImageTool({ rootDir: "/srv/workspace" }),
  ],
});
```

The text reader returns `ToolDefinition<ReadFileArgs>` and the image reader
returns `ToolDefinition<ReadPathArgs>`. Both accept `{ path: string }`; the text
reader additionally supports the paired `offset` and `limit` fields. The writer returns
`ToolDefinition<WriteFileArgs>` with `{ path: string, content: string }` arguments.
The editor returns `ToolDefinition<EditFileArgs>` with the arguments shown below, and
the lister returns `ToolDefinition<ListDirectoryArgs>` with `{ path: string }`.
The image generator returns `ToolDefinition<GenerateImageArgs>` with
`{ prompt, size?, transparent? }` arguments; it chooses the filename itself and
writes inside its required `rootDir`.

- `createReadFileTool()` defaults to the name `read_file` and returns UTF-8 text
  via `textResult()`. Before decoding it rejects NUL bytes, dense non-text control
  bytes, recognizable PDF/GIF/WebP/ZIP signatures and invalid UTF-8. Binary
  detection is heuristic, not an exhaustive file-format classifier; extensions
  do not decide whether a file is text. Empty files, UTF-8 BOMs, Unicode and common
  terminal escape sequences are preserved. Other encodings must be converted
  externally; no lossy decoding or automatic encoding fallback is performed.
- `createReadImageTool()` defaults to `read_image` and returns an image block with
  its MIME type and raw Base64 data. PNG, JPEG, GIF and WebP are recognized from
  file signatures; this does not perform full image decoding or validation.
- `createWriteFileTool()` defaults to `write_file`. It creates or overwrites the
  supplied file with UTF-8 `content`, truncating any previous contents. An empty
  string creates or empties the file. Parent directories must already exist;
  missing parents and write failures return normal tool errors. Success returns
  a text confirmation with the UTF-8 byte count and path. Writes are not atomic;
  cancellation or an I/O failure after writing starts may leave partial contents.
- `createEditFileTool()` defaults to `edit_file`. It edits an existing UTF-8 file
  by literal text replacement and returns a text confirmation with the replacement
  count. Missing files, binary content and invalid UTF-8 are rejected before writing.
- `createGenerateImageTool()` defaults to `generate_image`. It calls the OpenAI
  Images API and saves each PNG in the required `rootDir` under a fresh
  `<uuid>.png` filename, writing through a temporary file and rename. The
  directory must already exist, and the model does not supply a path. Factory
  options configure an explicit `apiKey` (missing or blank fails at execution;
  `.env` and process environment variables are never read), `baseURL` (default
  `https://api.openai.com/v1`), `model` (default `gpt-image-2.6-sunburst`), default
  `size` (`1024x1536`), default `transparent` (false), and `compress` (true). The
  model may override `size` and `transparent` per call. By default the returned PNG is re-encoded as an
  indexed-color PNG with at most 255 palette colors plus a reserved transparent
  index; this trades color precision for size and supports 8-bit non-interlaced
  input. Set `compress: false` to write the API PNG byte-for-byte. The tool returns
  a text confirmation with the generated filename and byte counts, not an image
  block, so pair it with a `read_image` tool rooted at the same directory when the
  model needs to inspect the saved image. A factory `formatResult(image, ctx)`
  callback can replace the default `ToolResult` after a successful save; it
  receives `GeneratedImage` metadata and may return a `ToolResult` or a promise
  of one.
- `createListDirectoryTool()` defaults to `list_directory` and returns the immediate
  entries of one directory, sorted by name, one per line. A trailing `/` marks a
  directory, a trailing `@` marks a symbolic link, and a plain name is a regular
  file. Subdirectories are not descended into, so the listing stays one level deep
  and costs the same for a directory of ten entries or ten thousand. `maxEntries`
  caps the returned names and appends a line saying how many were withheld; omitting
  it lists everything. Symlinks are listed by name and are not followed, so a link
  out of the root is visible as a name but cannot be traversed through this tool.

### Absolute paths, or a rootDir

Without configuration every path-taking built-in tool requires an absolute path,
including on Windows where drive-relative and root-only paths are rejected. There is no
working-directory fallback, so a model that guesses a path fails instead of
touching an unrelated file.

Set `rootDir` on a factory to accept relative paths instead. It must be absolute;
a relative one throws when the tool is created. Then `path` is resolved against it,
and the result must stay inside it:

| `rootDir` | `path` | Result |
| --- | --- | --- |
| omitted | absolute | used as given |
| omitted | relative | rejected |
| set | relative | resolved against `rootDir`, must stay inside |
| set | absolute | must stay inside `rootDir` |

Rejecting relative paths when `rootDir` is omitted is what keeps the boundary
meaningful: accepting a relative escape while rejecting an absolute one would be no
boundary at all. The comparison uses resolved paths, so a sibling directory that
merely shares a prefix (`/srv/workspace-other` beside `/srv/workspace`) counts as
outside.

Both sides of the comparison are resolved to their real paths first, so a symbolic
link inside `rootDir` cannot point elsewhere: a link to a file outside, a link to a
directory outside, a chain of links, and a dangling link are all rejected. `rootDir`
itself may be reached through a link. A path that does not exist yet is resolved
through its deepest existing ancestor, which is why `write_file` can create a new
file without the check being skipped.

The directory never appears in what the model sees: not in a tool description, not
in the schema, not in a tool result, and not in the message for a rejected path.
Each tool describes the active rule instead, saying that paths resolve against its
root directory and must stay inside it, because the description is the only
instruction the model gets on how to form a path. Passing `rootDir` therefore
changes what the model is told, not just what the tool accepts, while revealing
nothing about the filesystem outside the sandbox.

Filesystem errors follow the same rule. Node's `fs` errors carry the absolute path
that `open` or `scandir` received, which is the resolved path, so each tool replaces
it with the path the model supplied and drops the root prefix. A missing file reads
`ENOENT: no such file or directory, open 'notes/todo.txt'`: the model learns what
went wrong and which of its own paths was wrong, not where the sandbox lives.

Readers accept `ReadToolOptions` and the writer accepts `WriteFileToolOptions`:
optional `name`, `timeoutMs` and `rootDir`. The editor accepts the same settings
through `EditFileToolOptions`, and the lister through `ListDirectoryToolOptions`,
which adds `maxEntries`. The text reader
uses the extended `ReadFileToolOptions`, which additionally accepts `maxBytes`.
This is developer configuration, not a model-provided tool argument. It must be
a non-negative safe integer, measured in bytes rather than Unicode characters.
Omitting it leaves reads unlimited; zero permits only empty files. Exactly the
limit is accepted, while an oversized file returns a tool error without partial
content. The reader checks the size on an open handle, then reads that same file
in bounded chunks, at most `maxBytes + 1` bytes, so growth after the check cannot
cause an unbounded read. Handles are closed on success, failure and cancellation.

For line ranges the model supplies both `offset` and `limit`, for example:

```json
{ "path": "notes/todo.txt", "offset": 10, "limit": 20 }
```

`offset` is the number of lines to skip, starting at zero; `limit` is the maximum
number of lines to return. Both must be safe integers, with `offset >= 0` and
`limit >= 1`. The example returns lines 11 through 30, or fewer at EOF. Omitting
both preserves full-file reads; supplying just one returns a tool error before
any file I/O. The exported `ReadFileArgs` union also enforces pairing in TypeScript.
The schema describes each field, and the tool checks their dependency at runtime.

Line selection preserves LF, CRLF or CR endings, including a selected line's
terminator if present. Blank lines count as lines; a final terminator does not
create an extra line. Empty files and offsets beyond EOF return empty text.
Selection happens after the existing full-file size, binary and UTF-8 checks;
these parameters do not bypass `maxBytes` or implement streaming access to files
larger than the configured limit.

The editor's model-facing arguments use these exact names:

```json
{
  "file_path": "src/index.ts",
  "old_string": "old text",
  "new_string": "replacement text",
  "replace_all": false
}
```

`file_path`, `old_string` and `new_string` are required. `old_string` must be
nonempty; `new_string` may be empty to delete text. Matching is exact and
case-sensitive, including whitespace and newline characters; neither search nor
replacement is interpreted as a regular expression or replacement template.
With `replace_all` omitted or false, the old text must match at exactly one
position. Multiple positions, including overlapping ones, return an error rather
than replacing just the first. With `replace_all: true`, all non-overlapping
matches are replaced left to right. No match is an error in either mode.
These errors do not write the file. Untouched text, BOMs and line endings are
preserved. Like the writer, editing is not atomic or protected by a file lock;
concurrent external changes or failures after writing starts require caller handling.

Names and timeouts use the same definition validation as custom tools. Each invocation creates an
independent definition and schema. File I/O occurs only when the tool executes,
and its cancellation signal reaches the underlying operation. Errors become ordinary
tool failures through the existing executor; permission decisions still belong
in `onToolCall`. The tools are never automatically registered and are not exported
from the core entry point. Importing `agent-framework` does not load their modules.

The single example uses these factories; it does not reimplement filesystem tools.

## Running JavaScript

`run_code` lives behind `agent-framework/run-code` so the loop, the file tools and
the OpenAI adapter never load a code engine. The entry exports the tool, the
QuickJS-backed sandbox and the sandbox contract types:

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

The model sees one argument, `code`, described as the body of an async function.
`return` yields the result; top-level `await` works. `console.log`, `info`, `debug`
and `dir` write stdout, and `console.warn` and `error` write stderr. The result is
JSON-encoded, so `undefined` becomes `null`; circular values and BigInts fail. A
successful tool result's text is JSON:

```json
{
  "result": { "total": 3 },
  "stdout": "hello\n",
  "stderr": "",
  "durationMs": 7
}
```

A thrown error, a rejected promise, a timeout, a limit breach or a promise that
never settles becomes a failed tool result. Its text is JSON with an `error` field
and the output captured before the failure; error messages include the
script's line numbers where the engine supplies them.

The sandbox has QuickJS's standard JavaScript built-ins and `console`, but no ambient
`process`, `require`, `import`, `fetch`, timers or environment. Each call gets a new
QuickJS runtime and context, so globals do not persist. It is an embedded interpreter,
not Node: the script itself has no npm packages, Node APIs or browser APIs. Only host
functions you explicitly register can reach the host. Importing
`agent-framework/run-code` does not load WebAssembly; the engine initializes on the
first execution and its WebAssembly module is shared across calls, while every call
gets its own isolated runtime. QuickJS guest code executes synchronously on the host
thread: a CPU-bound loop blocks other work until it finishes or the timeout
interrupts it. Async host functions are awaited, so a run can wait without occupying
the thread, and parallel tool calls can overlap while they wait. If the embedding
agent must stay responsive to long CPU-bound scripts, implement a worker- or
process-backed `CodeSandbox`.

Developer configuration owns the limits. `createRunCodeTool` accepts these options:

| Option | Default | Meaning |
| --- | --- | --- |
| `timeoutMs` | 10000 | Wall-clock execution limit |
| `memoryLimitMb` | 128 | Heap limit in MiB |
| `maxCodeChars` | 100000 | Maximum script length; also in the schema |
| `maxOutputChars` | 32000 | Maximum characters per output stream |
| `maxResultChars` | 32000 | Maximum characters of the JSON result |

They are not exposed as model arguments. The success payload is also returned as
`details`. A script that neither returns nor prints completes with `result: null`
and empty streams.

### Host functions

The QuickJS sandbox can expose host functions. Register them on the sandbox when it
is created; scripts see them as globals:

```ts
const sandbox = createQuickJsSandbox({
  functions: {
    lookupPrice: {
      description: "Return the unit price in cents for a SKU.",
      run: async (sku: string) => (sku === "A-123" ? 4_200 : null),
    },
    now: () => Date.now(),
  },
});
```

Register a plain function or `{ description, run }`. `run` can return a Promise;
scripts await it exactly like any other Promise:

```js
const price = await lookupPrice("A-123");
```

Arguments and results cross as JSON, so they must be JSON-compatible: BigInt and
circular values throw, and `undefined` or functions are not preserved. A
synchronous throw becomes a script exception; a rejected Promise rejects the
awaited script promise. A host promise the script does not await is detached: the
run may return before it settles, and the function's work can continue in the host.
Host functions are capabilities: the script can do whatever the function's closure
can do. Validate arguments inside the function and return only data the model may
see. Host function calls are not agent tool calls: the existing `onToolCall` hook,
tool overrides and a run's single approval see only `run_code`. If you need approval
per host function, enforce it inside the function or expose a separate agent tool
instead. A blocking synchronous host function cannot be interrupted by the sandbox
timeout. A timeout or cancellation stops waiting for a pending host promise but
cannot force the host function's own work to stop, and the sandbox does not pass its
cancellation signal to the function.

The sandbox has no ambient Node APIs; only the functions you register are reachable.
Function names must be valid, non-reserved JavaScript identifiers and must not start
with `__agentFramework`; the bridge that routes calls is hidden before user code
runs. Function state lives in the host closure and is shared by calls to the sandbox.
The sandbox's `describe()` method lists the available functions; `createRunCodeTool`
appends that text to the tool description, so include a `description` for each
function the model should know about.

`createRunCodeTool` accepts any `CodeSandbox`; the tool never chooses an execution
engine itself. To use another engine, implement:

```ts
interface CodeSandbox {
  run(code: string, options: {
    timeoutMs: number;
    memoryLimitMb: number;
    maxOutputChars: number;
    maxResultChars: number;
    signal?: AbortSignal;
  }): Promise<{
    result?: unknown;
    stdout: string;
    stderr: string;
    error?: string;
    durationMs: number;
  }>;
  describe?(): string;
}
```

Every implementation must run each script in a fresh isolated context with no
ambient host capabilities, enforce the limits even against code that catches its
own errors, and return only JSON-compatible data. A sandbox that deliberately
exposes capabilities must describe them through `describe()` so the tool can tell
the model what is available. The `result` field, when present, is the script's value
after a JSON round trip; `error` reports a script failure. A sandbox that cannot
run may throw, which the existing tool executor reports as a tool failure. The
QuickJS adapter enforces the limits inside its runtime with an interrupt handler, a
memory cap, and bounded output and result collection, and it runs synchronous host
functions and awaits asynchronous ones registered on the sandbox.

## Tools

A tool is a name, a description, JSON Schema parameters, and a function.

```ts
const search = defineTool<{ query: string; limit?: number }>({
  name: "search",
  description: "Search the notes. Returns matching lines.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Words to look for." },
      limit: { type: "number", minimum: 1, maximum: 50 },
    },
    required: ["query"],
    additionalProperties: false,
  },
  execute: async (args, ctx) => {
    // ctx.signal aborts when the run is cancelled; pass it to your I/O.
    // ctx.onUpdate("progress text") streams a partial result to the caller.
    const lines = await searchNotes(args.query, args.limit ?? 10, ctx.signal);
    return lines.length === 0 ? textResult("No matches.") : textResult(lines.join("\n"));
  },
  timeoutMs: 10_000, // optional; there is no default
});
```

The schema is a deliberate subset of JSON Schema:

- Supported: `type` (including `["string", "null"]` for nullable), `properties`,
  `required`, `additionalProperties`, `items`, `minItems`, `maxItems`,
  `minLength`, `maxLength`, `pattern`, `minimum`, `maximum`, `enum`, `const`,
  `default`, `description`.
- Rejected at definition time: `anyOf`, `oneOf`, `allOf`, `not`, `$ref`, `$defs`,
  `format`, `multipleOf`, `exclusiveMinimum`, `exclusiveMaximum`, `uniqueItems`,
  `contains`, `if`/`then`/`else`, and the rest. An unsupported keyword throws
  rather than being silently ignored, because ignoring a constraint produces a
  tool that fails at runtime for reasons its author cannot see.

### Holding tools of different shapes

`ToolDefinition<A>` puts `A` in an argument position, so it varies contravariantly:
`ToolDefinition<X>` is assignable to `ToolDefinition<Y>` only when `Y` is assignable
to `X`. A concrete tool therefore cannot be stored as `ToolDefinition<unknown>`,
because that would ask a function expecting `{ query: string }` to accept anything.

Use `AnyTool`, which is `ToolDefinition<never>`, for any position that holds tools
of unrelated argument shapes: an array, a function parameter, a `Map` value, a
field you are about to hand to `tools`. `never` is assignable to every argument
type, so every tool fits.

```ts
import { type AnyTool } from "agent-framework";

const tools: AnyTool[] = [read, search];
const byName = new Map<string, AnyTool>(tools.map((tool) => [tool.name, tool]));
```

The argument type is erased at that point, and nothing is lost: code holding a mixed
set of tools cannot know which schema applies to a given call, so `executeTool`
validates the arguments against the called tool's own schema before invoking it.
Keep the precise generic on the individual definition, where the shape is actually
known; the `search` definition above is one.

For the same reason, `Agent` and `run` take `readonly AnyTool[]` for `tools`, and
`hooks.onToolCall` receives `tool: AnyTool | undefined`.

### Failures are data, not exceptions

This is the rule that makes a run self-correcting. A tool that throws, times out,
returns `isError`, receives bad arguments, or does not exist at all produces a
`toolResult` with `isError: true` whose text the model reads on the next turn. The
run continues; `run()` does not throw.

```ts
execute: async (args) => {
  if (!exists(args.path)) throw new Error(`${args.path} does not exist`);
  return textResult(await read(args.path));
}
```

The model sees `Tool "read_file" failed: /tmp/x does not exist` and can try another path.
You see the failure as an `error` event with `fatal: false` on `onEvent`, if you
want to log it. Bad arguments do not raise that event — the reason is already in
the tool result the model is reading, and a model guessing at a schema is not an
incident worth logging as one.

Four things count as failures: unknown tool name, arguments that fail the schema,
a thrown error, and a returned `isError`. All four are distinguishable in the text
the model receives, so it can tell "that tool does not exist" from "that path is
wrong". A fifth is an authoring bug: a parameter schema that cannot be checked at
all — one whose tool never went through `defineTool` — becomes a `toolFailed`
result instead of an exception out of `run()`. Because it is the caller's bug and
not the model's, it does raise the `fatal: false` error event.

## The loop

```ts
const result = await run({
  client,                        // an LLMClient
  model: "gpt-4o-mini",
  messages,                      // the transcript so far; not mutated
  tools,                         // omitted means chat-only
  signal,                        // AbortSignal, optional
  maxTurns: 12,                  // default: unlimited
  parallelTools: true,           // default: true
  maxOutputTokens: 512,
  temperature: 0.2,
  reasoningEffort: "low",        // for models that think before answering
  hooks,                         // see below
  onEvent: (event) => {},        // progress; awaited
  providerOptions: {},           // handed to the adapter untouched
});
```

### Events

`onEvent` receives one of these for everything that happens in a run. The loop
renders nothing, so this is the only way to show progress to a user. Every event
carries a `type`; the ones about a turn also carry `turn`.

| `type` | Fields | When |
| --- | --- | --- |
| `run_start` | `messageCount` | Once, before the first model call. |
| `turn_start` | `turn` | Before each model call. |
| `text_delta` | `turn`, `text` | Per streamed piece of the model's answer. |
| `thinking_delta` | `turn`, `text` | Per streamed piece of reasoning, for models that emit it. |
| `assistant_message` | `turn`, `message` | Once per model response, with the assembled message — including after every delta has already arrived. |
| `tool_start` | `turn`, `toolCallId`, `toolName`, `args` | Before a tool runs. Good place to print "reading src/a.ts". |
| `tool_update` | `toolCallId`, `toolName`, `partial` | When a tool calls `ctx.onUpdate()`. Never sent to the model. |
| `tool_end` | `toolCallId`, `toolName`, `result`, `durationMs` | After a tool finished, succeeded or failed. |
| `turn_end` | `turn`, `toolCallCount` | After the tools for a turn finished, or when the model asked for none. |
| `run_end` | `stopReason`, `usage`, `messages` | Once, last. Carries the finished transcript. |
| `error` | `error`, `fatal` | On a failure. `fatal: true` means it ended the run; `fatal: false` means a tool failed and the model gets to react. |

Deltas arrive before the `assistant_message` that contains them, so a UI can
either stream text or wait for the whole message; it does not need both. `onEvent`
is awaited, so an async handler applies backpressure — but a throwing handler
aborts the run with its own exception rather than a `RunResult`, so keep UI code
free of anything that can throw, or catch inside the handler.

`tool_update` is the one event that is not awaited: a slow progress listener must
not stall a tool that is already running.

The result:

```ts
interface RunResult {
  messages: Message[];           // input + everything this run appended
  usage: Usage;                  // summed over every model call
  turns: number;                 // model calls made
  stopReason: "completed" | "maxTurns" | "aborted" | "error";
  error?: NormalizedError;
}
```

### Reasoning effort

Models with a reasoning mode spend output tokens thinking before they write
anything. `reasoningEffort` is both a quality and a cost knob, and it is the one
setting whose effect is large enough to be surprising: on DeepSeek, "9.11 and 9.8,
which is greater?" cost 124 tokens at the default effort and 24 with reasoning
off — a saving of about 80%, on a question the model then got wrong.

```ts
await run({ client, model, messages, reasoningEffort: "low" });
```

Accepted values are `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` and
`ultra`. Unset means the provider's default, which for DeepSeek is `high`. The
value is not validated locally: a typo comes back from the provider as an
invalid-request error that lists what it accepts, which is more useful than a
whitelist of ours would be, and a new effort level works without a release here.

`reasoningEffort` applies to every model call in a run, including the ones that
follow a tool result. With a reasoning model and tools, reasoning is often the
largest line item in the bill, so a long tool-using run is where setting it pays.

`run` never throws for a model failure or a tool failure; both arrive as
`stopReason: "error"` with `error` set. An exception escaping `run` means a bug —
a malformed tool definition, or a client that ended its stream without saying
`done`.

`maxTurns` defaults to unlimited on purpose: a model that keeps working is not an
error, and a fixed ceiling silently truncates long tasks. Pass a number when a run
has a budget.

**Continuing a conversation** is just passing the transcript back:

```ts
const first = await run({ client, model, messages: [system, userTurn1] });
const second = await run({ client, model, messages: first.messages, /* + new user turn */ });
```

Nothing is stored between runs. That is what makes persistence, replay and
branching the caller's problem to solve in whatever way suits it.

**Running tools in parallel** happens by default because it is what you want for
independent reads. Turn it off with `parallelTools: false` when tools share a
resource. Either way the transcript gets results in call order.

**Cancellation**: pass a `signal`. It reaches the in-flight model call and every
running tool. A cancelled run returns `stopReason: "aborted"` and drops the
results of interrupted tools rather than feeding them back — telling a model "your
tool was interrupted" invites it to redo work you just cancelled.

## Hooks

Four places where the core hands control back to you. All optional.

### `onBeforeRequest` — rewrite the request

Runs immediately before each model call, including calls after tool execution.
Return a whole `LLMRequest` for temporary changes, or nothing to keep the current
request. Message objects are copied, so in-place edits also stay temporary;
opaque tool-result `details` remain caller-owned references.

```ts
hooks: {
  onBeforeRequest: ({ request, turn }) => ({
    ...request,
    messages: trimHistory(request.messages),
  }),
}
```

The example above trims only this request; the next turn starts from the stored
history again. The explicit equivalent is
`{ request: updatedRequest, replaceHistory: false }` (false is the default).

For a permanent change from this hook, return `replaceHistory: true`:

```ts
hooks: {
  onBeforeRequest: async ({ request, signal }) => {
    if (!needsTrimming(request)) return;
    const messages = await trimHistory(request.messages, signal);
    return {
      request: { ...request, messages },
      replaceHistory: true,
    };
  },
}
```

Only `request.messages` replaces history; changes to model, tools or generation
settings remain per-request. The replacement appears in `RunResult.messages`,
`run_end`, and `Agent.messages` after execution. No archive of the original
history is kept automatically.

Hooks still chain in order. Each permanent replacement captures the messages
at that point; later temporary edits affect only the outgoing request. The last
permanent replacement wins, including any earlier edits it explicitly captures.
The final request and stored replacement must both pass transcript validation.
Nothing is committed if a hook throws, either transcript is invalid, or the run
is cancelled before the commit. Once committed, compression is retained even
if the following model request fails. An external history array is never replaced
in place: low-level callers must use the returned `result.messages`.

Use this hook for decisions that depend on the request about to be sent:
swapping the model for a cheap one on later turns, adding a `providerOptions`
field, or shrinking a transcript that has grown too large to send at all. For
context compression keyed to token usage, prefer `onTurnEnd`, which runs with the
usage the provider just reported.

**Trim by whole exchanges.** An exchange begins at a user message:

```ts
function trimHistory(messages: readonly Message[]): Message[] {
  const starts = messages.flatMap((m, i) => (m.role === "user" ? [i] : []));
  if (starts.length <= 6) return [...messages];

  const cut = starts.at(-6)!;
  const system = messages[0]?.role === "system" ? [messages[0]] : [];
  return [...system, ...messages.slice(cut)];
}
```

Cutting anywhere else can separate an assistant's tool call from the result that
answers it. If you do break the pairing, `run` stops with `kind: "invalidRequest"`
and names the message index and call id, before the provider can reject it with a
much less useful message.

### `onTurnEnd` — rewrite the transcript after a turn

Runs once per turn, after the response has arrived and any tool results it asked
for are already in the transcript. Return a replacement `Message[]` to change the
history the run continues from, or nothing to leave it alone.

```ts
hooks: {
  onTurnEnd: ({ messages, message, turn }) => {
    const usage = message.usage;
    if (usage === undefined || usage.inputTokens < 150_000) return;
    return summarize(messages);
  },
}
```

This is where context compression belongs, and `Agent`'s `contextCompression`
option is built on it. The reason is the timing: `message.usage` is the exact cost
of the request that just finished, and `messages` is exactly what the next request
would send. Measuring anywhere else means comparing against a request that has
since grown.

A replacement is persistent — it becomes the history the run continues from and
the one `Agent` stores at the end. Return the whole array, including the leading
system message when there is one. The result is validated before it is accepted;
an unanswered tool call or an orphaned result stops the run with
`kind: "invalidRequest"` and leaves the previous transcript in place.

If the transcript left by `onTurnEnd` ends with user messages directly after an
assistant reply, the run does not complete after a final assistant reply: it starts
another turn and sends those messages to the model. This lets a hook append a
queued follow-up without leaving it unanswered. `maxTurns` still counts the extra
turn.

`onTurnEnd` runs for every turn, so a turn that requests tools sees them in
`messages` and a later turn sees the answer. It does not run for a turn whose
request failed or was cancelled: a cancelled run has no new transcript to hand
over.

### `onToolCall` — allow, deny, or answer

Runs before each tool call, after arguments have been parsed but before the tool
runs.

```ts
// `call.args` is `unknown`: the arguments belong to a tool the model picked at
// runtime, so the type only exists where you defined that tool. Narrow once.
const argsOf = <T>(call: ToolCall): Partial<T> => (call.args ?? {}) as Partial<T>;

hooks: {
  onToolCall: async ({ call }) => {
    if (call.name === "delete_file") {
      const { path } = argsOf<{ path: string }>(call);
      if (path !== undefined && !insideWorkspace(path)) {
        return { deny: "Refused: that path is outside the workspace." };
      }
    }
    if (call.name === "search") {
      const { query } = argsOf<{ query: string }>(call);
      const hit = query === undefined ? undefined : cache.get(query);
      if (hit !== undefined) return { result: textResult(hit) };
    }
    // Return nothing to let the tool run.
  },
}
```

- Return `{ deny: reason }` to refuse. The model receives `isError: true` with your
  reason and gets to try something else. **Denying does not end the run** — that is
  the point. No `error` event is emitted, because a refusal is a decision, not a
  fault.
- Return `{ result }` to answer without running the tool: caching, stubs, tools
  whose answer is already known.
- Return nothing to proceed.

`tool` is `undefined` when the model named a tool that was never offered, which is
worth handling — models do invent tool names.

An async hook can await a human:

```ts
onToolCall: async ({ call }) => {
  const ok = await askTheUser(`Run ${call.name} with ${JSON.stringify(call.args)}?`);
  if (!ok) return { deny: "The user declined." };
};
```

This is the mechanism for permissions. The *policy* — who may delete what, which
paths are in bounds — is yours, which is why it is a hook and not a setting.

### `onToolResult` — rewrite what the model sees

```ts
hooks: {
  onToolResult: ({ result }) => {
    const text = result.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("");
    if (text.length <= 2_000) return;
    return {
      content: [{ type: "text", text: `${text.slice(0, 2_000)}\n… truncated.` }],
      details: { truncated: true, fullLength: text.length },
      isError: result.isError ?? false,
    };
  },
}
```

Truncation, redaction, reformatting for a UI. It rewrites the message that goes
into the transcript, not just the wire format, so if you need the raw value
downstream put it in `details` yourself or keep your own copy.

Note what this hook *cannot* do: it sees tool output only. The user's own message
and the model's tool-call arguments pass through untouched, so a redaction policy
that must cover those belongs in `onBeforeRequest` instead.

### `onAfterTools` — reply after a batch of tools

`onAfterTools({ turn, results, signal })` runs once after a tool-calling turn's
results have been written to the transcript. It sees the current batch in call
order after `onToolResult`, including failed or denied calls. Tool batches that
run in parallel follow the same ordering.

Return `{ reply: string }` to append a local assistant message, emit the usual
`text_delta` and `assistant_message` events on the current turn, and complete the
run without another model turn — unless `onTurnEnd` leaves a user message at the
end of the transcript, in which case the run continues with another model request.
Return nothing to continue. `onTurnEnd` still runs once and sees the local reply
in `messages`. Its `message` is the actual model response for the turn, which keeps
request counts and usage accurate. Any configured turn-end compression still
applies.

### Composition

- `onBeforeRequest`, `onToolResult`, and `onTurnEnd` **chain**: give an array and
  each sees the previous one's output.
- `onToolCall` **short-circuits**: the first hook that returns a decision wins. A
  guard that says no must not be overridable by a later hook that wants to allow.
- With an array of `onAfterTools` hooks, the first reply wins.
- A hook that throws ends the run with `kind: "hook"`. It does not fall through to
  "allowed": a guard that crashes is not a guard. A decision of the wrong shape is
  treated the same way: an `onToolCall` hook that returns something other than
  nothing or a decision object (`{ deny }` / `{ result }`) fails the run with
  `kind: "hook"`, and the tool does not run.

## Errors

Failures are `NormalizedError` values — `{ kind, message, retryable, status?, provider?, retryAfterSeconds? }`:

| `kind` | Meaning | Retryable |
| --- | --- | --- |
| `auth` | Bad or missing credential | no |
| `rateLimit` | Provider throttled you | yes |
| `overloaded` | Provider 5xx or overloaded | yes |
| `invalidRequest` | Malformed request, or a broken transcript | no |
| `contextOverflow` | Prompt plus history exceeds the window | no — trim |
| `network` | DNS, reset, timeout | yes |
| `aborted` | Your signal fired | no |
| `invalidToolCall` | Arguments failed the schema | no — the model retries |
| `toolFailed` | A tool threw or returned `isError`, or its parameter schema could not be checked | no |
| `hook` | A hook threw, or returned a decision the loop cannot read | no |
| `provider` | Unclassified provider failure | no |
| `unknown` | Anything else | no |

**Retries live in the adapter, not the loop.** An adapter may retry a failure that
has not yet streamed anything; once output has reached the caller, retrying would
replay text the user already saw.

The OpenAI adapter's `maxRetries` defaults to `0`, **not** the SDK's own default of
`2`: a library should not silently spend your money. Set it in the agent that owns
a budget. The retry loop itself is the SDK's, so `agent-framework` passes the number
through and then gets out of the way; the SDK already refuses to replay a request
whose response body has begun streaming.

The loop's own reaction to `rateLimit` and friends is to stop and tell you. Decide
there whether to retry the whole run, with the transcript it returned.

## Writing your own adapter

An adapter is one method. Implement this and you have a provider:

```ts
interface LLMClient {
  readonly name: string;
  stream(request: LLMRequest, options?: { signal?: AbortSignal }): AsyncIterable<LLMEvent>;
}
```

The events:

```ts
{ type: "text_delta"; text: string }
{ type: "thinking_delta"; text: string }
{ type: "tool_call_delta"; index: number; id?: string; name?: string; argsDelta?: string }
{ type: "done"; message: AssistantMessage }
{ type: "error"; error: NormalizedError }
```

Assembling partial tool-call JSON is provider dialect, so the core does not do it
for you; `MessageAccumulator` does, and you feed it every event you emit:

```ts
import { MessageAccumulator } from "agent-framework";

async *stream(request, options) {
  const accumulator = new MessageAccumulator();

  for await (const chunk of readYourProvider(request, options?.signal)) {
    const event = translate(chunk);          // your dialect → LLMEvent
    accumulator.push(event);
    yield event;
  }

  yield {
    type: "done",
    message: accumulator.build({
      stopReason: "stop",                    // "stop" | "length" | "toolUse" | "contentFilter" | "error"
      usage,
      model: request.model,
      provider: "my-gateway",
    }),
  };
}
```

Rules that matter more than they look:

- **Always end with exactly one `done` or one `error`.** A stream that just stops
  is a contract violation and the loop reports it as such.
- **Look at `options.signal`.** Abort should take effect mid-stream, not after the
  response finishes. This is the one thing the conformance suite cannot fake.
- **Report `usage` when the provider does.** Without it, cost accounting silently
  reads zero.
- **Map `finish_reason` to `stopReason`.** `toolUse` tells the loop there are calls
  to run; getting this wrong leaves tool calls unexecuted.

Then check it:

```ts
import { runConformance, formatResults, allPassed } from "agent-framework/conformance";

const results = await runConformance(myClient, { model: "my-model" });
console.log(formatResults(results)); // six checks: text, system, tool-call, tool-result, abort, usage
if (!allPassed(results)) process.exit(1);
```

`runConformance` returns plain data, not test-framework objects, so it works in
Vitest, in Jest, in node:test, or in a script. Options: `only`, `skip`,
`timeoutMs`, `abortGraceMs`, `toolName`, `providerOptions`.

`maxOutputTokens` is the one option worth setting deliberately. It is unset by
default, so the suite sends no output cap and the cost of a run is whatever the
model decides to generate. A cap used to be the default and made checks fail for
budget reasons — a reasoning model spends the budget thinking before it writes,
which truncated tool-call JSON mid-object — so if you run this against an
expensive model, set a cap and accept that a failure may mean "ran out of room"
rather than "wrong".

## Testing without a model

`fauxClient` scripts responses and streams them exactly as a real adapter does:

```ts
import { fauxClient } from "agent-framework/faux";

const client = fauxClient({
  turns: [
    { text: "Let me look.", toolCalls: [{ id: "c1", name: "read", args: { path: "a.txt" } }] },
    { text: "It contains hello." },
  ],
  chunkSize: 4,        // stream in small pieces, to exercise accumulation
});

const result = await run({ client, model: "test", messages, tools });
expect(client.requests).toHaveLength(2);        // what was actually sent
expect(result.stopReason).toBe("completed");
```

`turns` can be a function of the request, which is how you script a model that
responds to what it was given:

```ts
const client = fauxClient({
  turns: (request, index) => (index === 0
    ? { toolCalls: [{ id: "c1", name: "read", args: { path: "a.txt" } }] }
    : { text: "done" }),
});
```

Other knobs: `delayMs` and `chunkDelayMs` per turn (to test timeouts and aborts),
`error` (to script a provider failure), `onExhausted: "error" | "repeatLast"`,
`reset()`.

## Things that surprise people

- **`content` on an assistant message can be empty.** A turn that only calls a
  tool has `content: []` and non-empty `toolCalls`. Check `stopReason === "toolUse"`,
  not "did it say anything".
- **Thinking blocks are echoed back only when the request carries tools.** With
  no tools, the OpenAI adapter drops them: the API does not accept its own
  reasoning content as input. With tools, it sends them as `reasoning_content`,
  because DeepSeek's thinking mode requires exactly that — a request containing
  `tools` must echo the reasoning of every prior assistant turn, or the API
  answers 400. Thinking blocks stay in your transcript either way, for your UI.

  Two things to know about that echo. `reasoningEcho` defaults to
  `"when-present"`, which leaves the field off when a message has no thinking —
  that is what keeps a transcript written by a provider without thinking blocks
  unchanged on the wire. Set `reasoningEcho: "always"` on DeepSeek when you build
  an assistant tool turn yourself instead of taking one from a model response: it
  sends an empty `reasoning_content` for that turn, which DeepSeek accepts where
  it rejects a missing field (measured on `deepseek-flash` and `deepseek-v4-pro`).
  `reasoningEcho: "never"` turns the field off for a gateway that refuses it.
- **`temperature` does nothing while reasoning is on.** DeepSeek ignores
  `temperature`, `presence_penalty` and `frequency_penalty` in thinking mode, and
  says so, but it does not reject them — the request succeeds and the parameter is
  silently dropped. If you tuned a temperature and the output did not change, this
  is why. `top_p` is model-dependent: on `deepseek-flash` it only applies in
  thinking mode and is clamped to 0.95–1.0.
- **`extra_body` is a Python concept.** DeepSeek's docs show provider-specific
  parameters inside `extra_body={"thinking": ...}`, which is how the Python SDK
  takes unknown fields. The JavaScript SDK has no such wrapper — unknown top-level
  fields pass straight through — so in TypeScript the same parameter goes at the
  top level, or through `providerOptions`.
- **A thinking model spends `max_tokens` on reasoning first.** Reasoning and the
  answer share one budget, so a cap that looks generous for prose can truncate
  the tool-call JSON before the model writes any. Size caps for thinking models
  with that in mind, or leave the cap off.
- **`baseURL` includes the version segment if the provider uses one.**
  `https://api.openai.com/v1` works; so does `https://api.deepseek.com` without
  `/v1`. There is no default — guessing one produces confusing 404s.
- **`model` is required.** No default model, no default base URL. A library that
  guesses which model you meant is a library that bills you for the wrong one.
- **Newer OpenAI models want `max_completion_tokens` instead of `max_tokens`.**
  Set `maxTokensField: "max_completion_tokens"` on the adapter if your model
  rejects the latter.
- **The loop never mutates your array.** Every run appends to a copy. Persist what
  it returns, not what you passed in.
- **A tool result with `isError: true` still ends the turn normally.** It is
  appended to the transcript and the model gets another turn. Only `stopReason`
  tells you the run as a whole failed.
- **`call.args` in a hook is `unknown`, deliberately.** A hook runs before
  anything knows which tool's schema applies to this call, and the value came from
  a model. Narrow it next to the tool definition that owns the shape.
- **`rootDir` is a path check, not a filesystem jail.** Symbolic links are resolved
  on both sides, which closes the obvious escape, but the check and the I/O are
  separate operations: a link swapped in between them, or a hard link to a file
  outside, is not caught. A tool created without `rootDir` also stays unrestricted by
  design, which is why the default is an absolute path rather than the working
  directory: a model that guesses `notes.txt` gets an error, not whichever file
  happens to sit there.
- **`details` is not sent to the model.** It is for you. Nothing in it reaches the
  provider, so it is a safe place for structured data, but it is also not a place
  the model can read.
- **`run_code` guest code blocks the event loop while it runs.** QuickJS executes
  guest JavaScript synchronously on the host thread, so a CPU-bound loop delays other
  work until the timeout interrupts it. Host functions may be asynchronous and the
  sandbox awaits them without blocking, so parallel runs can overlap while they wait.
  A synchronous host function that blocks cannot be interrupted by the timeout. For
  CPU-heavy untrusted code or process-level isolation, use a worker- or process-backed
  `CodeSandbox`.
- **Both optional dependencies are installed even if you never touch them.**
  Installing the package also puts `openai` (~35 MB) and the QuickJS packages
  (~10 MB) in `node_modules`. Nothing loads them unless you import
  `agent-framework/openai` or `agent-framework/run-code`, and the QuickJS engine
  still waits for the first execution. The disk cost is real; if you are embedding
  only the loop and care about install size, that is the trade to weigh.
- **`maxTurns` off by default cuts both ways.** A loop that never terminates will
  not terminate. Watch `turns` in logs and set a ceiling where a run can be long.

## Deliberately not included

Any UI. Database session storage. A permission policy (the hook is the mechanism, the
decision is yours). Retries above the adapter. Context compaction heuristics. Follow-up
suggestion triggering, debouncing or key handling. MCP. Sub-agents. Orchestration. Every one of these has a place in a real agent, and none
of them belongs in a library that several different agents import — they would
each need to be configurable, and each configuration would leak into every
consumer.

If you find yourself wanting one, the hook is usually where it goes, in your
repository rather than this one.
