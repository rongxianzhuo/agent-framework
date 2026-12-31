// The API surface docs/integration.md tells readers to use, compiled against the
// published declarations.
//
// Not a test of behaviour — `use-core.mjs` covers that. This exists so the guide
// cannot drift: every name, option and shape it shows has to resolve here, under
// the same strict settings a consumer would use. When an option is renamed,
// check:package fails instead of shipping a guide that no longer compiles.
import { readFile } from "node:fs/promises";

import {
  Agent,
  run,
  defineTool,
  textResult,
  jsonResult,
  createSummarizingCompression,
  MessageAccumulator,
  type AgentEvent,
  type AgentOptions,
  type AfterCompressContext,
  type BeforeCompressContext,
  type CompressionHooks,
  type ContextCompressionStrategy,
  type SummarizingCompressionOptions,
  type CompressionReport,
  type CompleteToolOverridePolicy,
  type Message,
  type BeforeRequestUpdate,
  type RunHooks,
  type RunResult,
  type LLMClient,
  type LLMRequest,
  type LLMEvent,
  type ToolCall,
  type Usage,
  type AnyTool,
} from "agent-framework";
import { openaiClient } from "agent-framework/openai";
import { Node, type NodeOptions } from "agent-framework/workflow";
import { fauxClient } from "agent-framework/faux";
import { runConformance, formatResults, allPassed } from "agent-framework/conformance";
import {
  suggestFollowups,
  type FollowupOptions,
  type FollowupResult,
  type SuggestFollowupsOptions,
} from "agent-framework/followup";
import {
  createEditFileTool,
  createGenerateImageTool,
  createListDirectoryTool,
  createReadFileTool,
  createReadImageTool,
  createWriteFileTool,
  type EditFileArgs,
  type GenerateImageArgs,
  type GenerateImageToolOptions,
  type GeneratedImage,
  type ListDirectoryArgs,
  type ReadFileArgs,
  type WriteFileArgs,
} from "agent-framework/tools";
import {
  createRunCodeTool,
  createQuickJsSandbox,
  type CodeSandbox,
  type CodeSandboxResult,
  type CodeSandboxRunOptions,
  type QuickJsHostFunction,
  type QuickJsHostFunctionDefinition,
  type QuickJsHostFunctions,
  type QuickJsSandboxOptions,
  type RunCodeArgs,
  type RunCodeToolOptions,
} from "agent-framework/run-code";

// --- Agent: the options and methods the guide documents ---------------------

// The guide's compression section: a strategy is application code, and both
// methods may be sync or async.
const strategy: ContextCompressionStrategy = {
  shouldCompress: ({ usage }) => usage !== undefined,
  compress: async ({ messages }) => [...messages],
};

// The bundled strategy, as the guide presents it.
const summarizingOptions: SummarizingCompressionOptions = {
  client: fauxClient({ turns: [{ text: "summary" }] }),
  model: "gpt-4o-mini",
  threshold: 200_000,
  keepRecentMessages: 4,
  summaryInstruction: "Summarise the open work and the constraints that still apply.",
  onCompress: ({ summary, droppedMessages, keptMessages }) => {
    const report: CompressionReport = { summary, droppedMessages, keptMessages };
    console.log(report.droppedMessages, report.keptMessages);
  },
  onError: error => console.warn(error.message),
};
const bundled: ContextCompressionStrategy = createSummarizingCompression(summarizingOptions);
const compressionHooks: CompressionHooks = {
  beforeCompress: ({ trigger, turn, messages }: BeforeCompressContext) => {
    console.log(trigger, turn, messages.length);
  },
  afterCompress: ({ trigger, compressed }: AfterCompressContext) => {
    console.log(trigger, compressed.length);
  },
};
export const compressedAgent = new Agent({
  client: fauxClient({ turns: [{ text: "hello" }] }),
  model: "gpt-4o-mini",
  system: "Be brief.",
  contextCompression: bundled,
  compressionHooks,
});

// Compressing without a model request.
export async function compressNow(): Promise<boolean> {
  const replaced = await compressedAgent.compact();
  const aborted = await compressedAgent.compact({ signal: new AbortController().signal });
  return replaced || aborted;
}

export function agentOptions(historyFile: string): AgentOptions {
  return {
    client: fauxClient({ turns: [{ text: "hello" }] }),
    model: "gpt-4o-mini",
    system: "Be brief.", // becomes a leading system message
    historyFile, // JSON persistence; resolved against the working directory
    contextCompression: strategy,
    compressionHooks,
    tools: [read, search],
    maxTurns: 12,
    parallelTools: true,
    maxOutputTokens: 512,
    temperature: 0.2,
    reasoningEffort: "low",
  };
}

export async function useAgent(historyFile: string): Promise<void> {
  const agent = new Agent(agentOptions(historyFile));

  // Input is a string or content blocks; omitting it continues the history.
  await agent.run("Read a.ts");
  await agent.run([{ type: "text", text: "What changed?" }]);
  await agent.run(); // each committed turn is saved to historyFile automatically

  const transcript: Message[] = agent.messages; // snapshot, safe to keep
  agent.replaceMessages(agent.system, transcript.slice(1));
  agent.setSystemPrompt("Be brief.");
  agent.reset(); // back to the current system prompt
  console.log(agent.lastRequest?.usage, agent.lastRequest?.model);

  agent.setToolOverride("read_file", "read_file is temporarily unavailable.");
  agent.setToolOverrideForAll("all tools are temporarily unavailable.");
  agent.clearToolOverride("read_file");
  agent.clearToolOverrides();

  // A stateless conversation: same configuration, no effect on the agent.
  const completeToolOverride: CompleteToolOverridePolicy = { deny: "Tool use is disabled here." };
  const side: RunResult = await agent.complete([
    { role: "system", content: [{ type: "text", text: "You summarise diffs." }] },
    { role: "user", content: [{ type: "text", text: "diff" }] },
  ], { maxTurns: 3, toolOverride: completeToolOverride });
  console.log(side.messages.at(-1), side.usage, side.stopReason);
  await agent.complete([
    { role: "system", content: [{ type: "text", text: "You summarise diffs." }] },
    { role: "user", content: [{ type: "text", text: "diff" }] },
  ], { toolOverride: "allow" });
}

// The event table in the guide: every member has to exist and be narrowable.
export function eventFields(event: AgentEvent): string {
  switch (event.type) {
    case "run_start":
      return `${event.messageCount} messages`;
    case "turn_start":
    case "turn_end":
      return `turn ${event.turn}`;
    case "text_delta":
    case "thinking_delta":
      return event.text;
    case "assistant_message":
      return `${event.message.toolCalls.length} calls`;
    case "tool_start":
      return `${event.toolName}(${JSON.stringify(event.args)})`;
    case "tool_update":
      return event.partial;
    case "tool_end":
      return `${event.toolName} ${event.durationMs}ms, error=${event.result.isError}`;
    case "run_end":
      return `${event.stopReason} ${event.messages.length}`;
    case "error":
      return `${event.error.kind} fatal=${event.fatal}`;
  }
}

// --- Built-in file tools ---------------------------------------------------

export const fileTools = [
  createListDirectoryTool({ maxEntries: 500, rootDir: "/srv/workspace" }),
  createReadFileTool({ maxBytes: 1024 * 1024, rootDir: "/srv/workspace" }),
  createReadImageTool({ name: "inspect_image", timeoutMs: 10_000, rootDir: "/srv/workspace" }),
  createWriteFileTool({ rootDir: "/srv/workspace" }),
  createEditFileTool({ timeoutMs: 5_000, rootDir: "/srv/workspace" }),
];

const imageOptions: GenerateImageToolOptions = {
  apiKey: "consumer-key",
  baseURL: "https://api.openai.com/v1",
  model: "gpt-image-2.6-sunburst",
  size: "1024x1536",
  transparent: false,
  compress: true,
  rootDir: "/srv/workspace",
  formatResult: (image: GeneratedImage) => textResult(`Saved ${image.path}`, { bytes: image.bytes }),
};
export const generateImageTool = createGenerateImageTool(imageOptions);
const imageArgs: GenerateImageArgs = { prompt: "a red fox" };
export const generatedImageArgs = imageArgs;

const listArgs: ListDirectoryArgs = { path: "src" };
export const listing = listArgs;

// The editor's argument names, and `replace_all`, are documented exactly so.
const editArgs: EditFileArgs = { file_path: "/a.txt", old_string: "a", new_string: "b", replace_all: true };
const writeArgs: WriteFileArgs = { path: "/a.txt", content: "hi" };
const rangeArgs: ReadFileArgs = { path: "/a.txt", offset: 0, limit: 10 };
export const toolArgs = [editArgs, writeArgs, rangeArgs];


// --- Tools ----------------------------------------------------------------

const read = defineTool<{ path: string }>({
  name: "read_file",
  description: "Read a text file.",
  parameters: {
    type: "object",
    properties: { path: { type: "string", description: "Path to read." } },
    required: ["path"],
    additionalProperties: false,
  },
  execute: async (args, ctx) => {
    ctx.onUpdate?.(`reading ${args.path}`);
    return textResult(await readFile(args.path, { encoding: "utf8", signal: ctx.signal }));
  },
  timeoutMs: 10_000,
});

const search = defineTool<{ query: string; limit?: number }>({
  name: "search",
  description: "Search the notes.",
  parameters: {
    type: "object",
    properties: { query: { type: "string" }, limit: { type: "number", minimum: 1, maximum: 50 } },
    required: ["query"],
    additionalProperties: false,
  },
  execute: (args) => jsonResult({ query: args.query, limit: args.limit ?? 10 }),
});

const anyTools: AnyTool[] = [read, search];
const byName = new Map<string, AnyTool>(anyTools.map((tool) => [tool.name, tool]));
export const toolIndex = byName.size;

// --- Hooks ----------------------------------------------------------------

/** The guide's answer to "args is unknown": narrow it where the shape is known. */
const argsOf = <T>(call: ToolCall): Partial<T> => (call.args ?? {}) as Partial<T>;

function trimHistory(messages: readonly Message[]): Message[] {
  const starts = messages.flatMap((message, index) => (message.role === "user" ? [index] : []));
  if (starts.length <= 6) return [...messages];

  const cut = starts.at(-6)!;
  const system = messages[0]?.role === "system" ? [messages[0]] : [];
  return [...system, ...messages.slice(cut)];
}

const hooks: RunHooks = {
  onBeforeRequest: [
    ({ request }) => ({ ...request, temperature: 0.2 }),
    ({ request }) => {
      const update: BeforeRequestUpdate = {
        request: { ...request, messages: trimHistory(request.messages) },
        replaceHistory: true,
      };
      return update;
    },
  ],

  onToolCall: async ({ call }) => {
    if (call.name === "read_file") {
      const { path } = argsOf<{ path: string }>(call);
      if (path !== undefined && !path.startsWith("/tmp")) {
        return { deny: "Refused: that path is outside the workspace." };
      }
    }
    if (call.name === "search") {
      const { query } = argsOf<{ query: string }>(call);
      const cache = new Map<string, string>([["a", "cached: a"]]);
      const hit = query === undefined ? undefined : cache.get(query);
      if (hit !== undefined) return { result: textResult(hit) };
    }
  },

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
};

// --- The loop -------------------------------------------------------------

export async function runOnce(): Promise<Usage> {
  // Options the guide names, spelled the way the guide spells them.
  const client = openaiClient({
    baseURL: "https://api.openai.com/v1",
    maxRetries: 0,
    reasoningEcho: "always",
  });

  const result = await run({
    client,
    model: "gpt-4o-mini",
    messages: [
      { role: "system", content: [{ type: "text", text: "You are a coding agent." }] },
      { role: "user", content: [{ type: "text", text: "What is in src/index.ts?" }] },
    ],
    tools: [read, search],
    maxTurns: 12,
    parallelTools: true,
    maxOutputTokens: 512,
    temperature: 0.2,
    reasoningEffort: "low",
    hooks,
    providerOptions: {},
    onEvent: (event) => {
      if (event.type === "text_delta") process.stdout.write(event.text);
      if (event.type === "error") console.error(event.error.kind, event.fatal);
    },
  });

  // Reading the result the way the guide describes.
  const assistant = result.messages.find((message) => message.role === "assistant");
  assistant?.content;
  assistant?.toolCalls;

  const stopReason: "completed" | "maxTurns" | "aborted" | "error" = result.stopReason;
  console.log(stopReason, result.turns, result.usage.totalTokens, result.error?.retryable);

  // Continuing a conversation: pass the transcript back in.
  const next = await run({ client, model: "gpt-4o-mini", messages: result.messages });
  return next.usage;
}

// --- Writing an adapter ---------------------------------------------------

export const myClient: LLMClient = {
  name: "my-gateway",
  async *stream(request: LLMRequest, options?: { signal?: AbortSignal }): AsyncIterable<LLMEvent> {
    const accumulator = new MessageAccumulator();
    if (!options?.signal?.aborted) {
      const event: LLMEvent = { type: "text_delta", text: "hello" };
      accumulator.push(event);
      yield event;
    }

    yield {
      type: "done",
      message: accumulator.build({
        stopReason: "stop",
        usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 2 },
        model: request.model,
        provider: "my-gateway",
      }),
    };
  },
};

export async function checkAdapter(): Promise<boolean> {
  const results = await runConformance(myClient, { model: "my-model", only: ["text"], skip: ["abort"] });
  console.log(formatResults(results));
  return allPassed(results);
}

// --- Testing without a model ----------------------------------------------

export async function withoutAModel(): Promise<void> {
  const client = fauxClient({
    turns: [
      { text: "Let me look.", toolCalls: [{ id: "c1", name: "read_file", args: { path: "a.txt" } }] },
      { text: "It contains hello.", delayMs: 1 },
    ],
    chunkSize: 4,
    onExhausted: "error",
  });

  const result = await run({
    client,
    model: "test",
    messages: [{ role: "user", content: [{ type: "text", text: "go" }] }],
    tools: [read],
  });

  // A scripted model that reacts to what it was sent.
  const scripted = fauxClient({
    turns: (_request, index) => (index === 0 ? { text: "first" } : { text: "second" }),
    name: "scripted",
  });
  await run({
    client: scripted,
    model: "test",
    messages: [{ role: "user", content: [{ type: "text", text: "go" }] }],
  });
  console.log(client.requests.length, result.stopReason);
}

// --- Followup suggestions ---------------------------------------------------

export async function useFollowup(): Promise<void> {
  const client = fauxClient({ turns: [{ text: "next" }] });
  const followup: FollowupOptions = {
    client,
    model: "gpt-4o-mini",
    instruction: "Suggest the next action.",
  };
  const options: SuggestFollowupsOptions = {
    ...followup,
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    signal: new AbortController().signal,
  };
  const result: FollowupResult = await suggestFollowups(options);
  console.log(result.suggestion, result.usage);

  const agent = new Agent({
    client,
    model: "gpt-4o-mini",
    system: "Be brief.",
  });
  const suggestion: FollowupResult = await agent.suggestFollowup({
    instruction: "Suggest the next action.",
    signal: new AbortController().signal,
  });
  console.log(suggestion.suggestion);
}

// --- run_code --------------------------------------------------------------

const runCodeOptions: RunCodeToolOptions = {
  sandbox: createQuickJsSandbox(),
  timeoutMs: 5_000,
  memoryLimitMb: 128,
  maxCodeChars: 100_000,
  maxOutputChars: 32_000,
  maxResultChars: 32_000,
};
export const runCodeTool = createRunCodeTool(runCodeOptions);
const runCodeArgs: RunCodeArgs = { code: "return 1;" };
export const runCodeArgument = runCodeArgs;

const lookupPrice: QuickJsHostFunctionDefinition = {
  description: "Return the unit price in cents for a SKU.",
  run: async (sku: string) => (sku === "A-123" ? 4_200 : null),
};
const echo: QuickJsHostFunction = (value: string) => value;
const hostFunctions: QuickJsHostFunctions = { lookupPrice, echo };
const sandboxOptions: QuickJsSandboxOptions = { functions: hostFunctions };
export const asyncRunCodeTool = createRunCodeTool({
  sandbox: createQuickJsSandbox(sandboxOptions),
});

export const customSandbox: CodeSandbox = {
  run: async (code: string, options: CodeSandboxRunOptions): Promise<CodeSandboxResult> => ({
    result: code.length,
    stdout: "",
    stderr: "",
    durationMs: options.timeoutMs,
  }),
  describe: () => "Custom capabilities: none.",
};

// --- Workflow Node ----------------------------------------------------------

const textNodeOptions: NodeOptions = {
  client: fauxClient({ turns: [{ text: "hello" }] }),
  model: "test-model",
  system: "You are a concise assistant.",
};
export const textNode = new Node<string>(textNodeOptions);

const nodeWithTools = new Node<number>({
  client: fauxClient({ turns: [{ text: "unused" }] }),
  model: "test-model",
  tools: [fileTools[0]!],
  outputTool: {
    name: "finish",
    description: "Submit the final number.",
    parameters: { value: { type: "integer" } },
  },
});
nodeWithTools.registerTool(fileTools[1]!);
export { nodeWithTools };
void nodeWithTools.run("unused", { signal: new AbortController().signal });
