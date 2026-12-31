import { copyMessages, type ContentBlock, type Message } from "../core/messages.js";
import type { LLMClient, LLMEvent, LLMRequest, LLMStreamOptions } from "../core/client.js";
import { run, runWithTurnCommit, type RunOptions, type RunResult } from "./run.js";
import { describeTranscriptProblems, findTranscriptProblems } from "./transcript.js";
import type {
  AfterCompressContext,
  AfterCompressHook,
  BeforeCompressContext,
  BeforeCompressHook,
  CompressionContext,
  CompressionHooks,
  CompressionTrigger,
  ContextCompressionStrategy,
  LastRequestInfo,
} from "./compression.js";
import type { RunHooks, ToolCallHook, TurnEndHook } from "./hooks.js";
import { loadHistory, saveHistory, saveHistorySync } from "./history.js";
import {
  followupInstructionMessage,
  resolveInstruction,
  runFollowupRequest,
  type FollowupResult,
} from "./followup-suggestions.js";
import { toToolSpec } from "../tools/definition.js";
import { resolve } from "node:path";

const DEFAULT_COMPLETE_DENY_TEXT = "Tool calls are not allowed in this completion.";

/** Defaults for one conversation, with optional JSON history persistence. */
export interface AgentOptions extends Omit<RunOptions, "messages" | "signal"> {
  system: string;
  /** Omit or set null to disable automatic context compression. */
  contextCompression?: ContextCompressionStrategy | null;
  /** Lifecycle hooks around compression; only run when compression is enabled. */
  compressionHooks?: CompressionHooks;
  /** Load history at construction and save committed turns automatically. */
  historyFile?: string;
}

/** Overrides for one execution; omitted fields keep the agent's defaults. */
export type AgentRunOptions = Omit<RunOptions, "client" | "model" | "messages" | "tools">;

/**
 * How `complete()` applies tool overrides.
 *
 * `"allow"` ignores the agent's overrides, `"inherit"` uses them, and `"deny"`
 * or `{ deny: text }` rejects every tool call with the given text.
 */
export type CompleteToolOverridePolicy = "allow" | "inherit" | "deny" | { deny: string };

/**
 * Overrides for `complete()`.
 *
 * The shape matches `AgentRunOptions`, but the defaults differ: the agent's own
 * `hooks` and `onEvent` are not inherited, so a stateless completion never runs
 * the conversation's interception points or reports into its event stream.
 * Tool overrides default to `"inherit"` and can be changed with `toolOverride`.
 */
export type AgentCompleteOptions = AgentRunOptions & {
  /** Defaults to `"inherit"`. */
  toolOverride?: CompleteToolOverridePolicy;
};

/** A text input or structured user content, including images. */
export type AgentInput = string | readonly ContentBlock[];

export interface AgentCompactOptions {
  /** Aborting leaves history unchanged. */
  signal?: AbortSignal;
}

/**
 * One conversation, driven by the same stateless run() loop.
 *
 * Message data is copied; opaque tool-result details remain caller-owned and
 * are kept by reference. No conversation state is shared across instances.
 */
export class Agent {
  readonly #defaults: Omit<RunOptions, "messages" | "signal">;
  readonly #client: LLMClient;
  readonly #toolOverrides = new Map<string, string>();
  #system: string;
  readonly #compression: ContextCompressionStrategy | null | undefined;
  readonly #compressionLifecycle: {
    before: readonly BeforeCompressHook[];
    after: readonly AfterCompressHook[];
  };
  readonly #historyFile: string | undefined;
  #messages: Message[];
  #lastRequest: LastRequestInfo | undefined;
  #lastRunCompleted = false;
  #running = false;

  constructor({ system, contextCompression, compressionHooks, historyFile, ...defaults }: AgentOptions) {
    const prompt = requireSystemString(system, "new Agent()");
    const client = defaults.client;
    this.#client = client;
    this.#defaults = {
      ...defaults,
      client: { name: client.name, stream: (request, options) => this.#stream(client, request, options) },
    };
    this.#compression = contextCompression;
    this.#compressionLifecycle = {
      before: resolveHookArray(compressionHooks?.beforeCompress, "beforeCompress"),
      after: resolveHookArray(compressionHooks?.afterCompress, "afterCompress"),
    };
    if (defaults.tools !== undefined) this.#defaults.tools = [...defaults.tools];
    this.#system = prompt;
    this.#historyFile = historyFile === undefined ? undefined : resolve(historyFile);
    this.#messages = this.#historyFile === undefined ? [] : loadHistory(this.#historyFile);
    this.#messages.unshift({ role: "system", content: [{ type: "text", text: prompt }] });
    this.#assertComplete(this.#messages);
  }

  /** A message snapshot for inspection or persistence; opaque details stay by reference. */
  get messages(): Message[] {
    return copyMessages(this.#messages);
  }

  /**
   * The current system prompt, without the message wrapper.
   *
   * `messages` includes it as a leading system message, so this is the other half
   * of what `replaceMessages()` takes apart.
   */
  get system(): string {
    return this.#system;
  }

  /** Latest request snapshot, retained across runs; usage may be unknown. */
  get lastRequest(): LastRequestInfo | undefined {
    return this.#lastRequest === undefined ? undefined : structuredClone(this.#lastRequest);
  }

  /**
   * Restore a conversation: its system prompt and its messages, separately.
   *
   * The prompt is required and must be a string, but it may be empty: an empty
   * prompt is a conversation that says nothing up front, not a mistake.
   *
   * `messages` must not contain system messages — the prompt is `systemPrompt`
   * and nothing else, so a transcript carrying its own would be ambiguous.
   *
   * Every check runs before any field is written, so a rejected call leaves the
   * agent exactly as it was. Tool-call/result pairing is checked the same way.
   */
  replaceMessages(systemPrompt: string, messages: readonly Message[]): void {
    this.#assertIdle();
    const prompt = requireSystemString(systemPrompt, "replaceMessages()");

    const withSystem = messages.filter((message) => message.role === "system");
    if (withSystem.length > 0) {
      throw new Error(
        "replaceMessages() takes the system prompt as its first argument; " +
          `the messages array must not contain system messages (found ${withSystem.length}).`,
      );
    }

    const next: Message[] = [
      { role: "system", content: [{ type: "text", text: prompt }] },
      ...copyMessages(messages),
    ];
    this.#assertComplete(next);
    this.#persistSync(next);

    this.#system = prompt;
    this.#messages = next;
    this.#lastRequest = undefined;
    this.#lastRunCompleted = false;
  }

  /**
   * Change the system prompt while keeping the rest of the conversation.
   *
   * The prompt must be a string and may be empty, like the constructor option.
   * `reset()` keeps the new prompt; `replaceMessages()` replaces both halves.
   */
  setSystemPrompt(systemPrompt: string): void {
    this.#assertIdle();
    const prompt = requireSystemString(systemPrompt, "setSystemPrompt()");
    this.#system = prompt;
    this.#messages = [
      { role: "system", content: [{ type: "text", text: prompt }] },
      ...this.#messages.slice(1),
    ];
  }

  /**
   * Start over with the current system prompt and configuration.
   *
   * The prompt is configuration, not conversation: a `replaceMessages()` call
   * that installed a different one stays in effect here.
   */
  reset(): void {
    this.#assertIdle();
    const messages: Message[] = [{ role: "system", content: [{ type: "text", text: this.#system }] }];
    this.#persistSync(messages);
    this.#messages = messages;
    this.#lastRequest = undefined;
    this.#lastRunCompleted = false;
  }

  /**
   * Append user input and execute, or omit input to continue existing history.
   * Returned errors/aborts retain their transcript. An unanswered tool call
   * blocks the next run until the caller supplies results via replaceMessages()
   * or resets the conversation; tools are never automatically replayed.
   *
   * With `historyFile`, each validated turn is written before the run continues
   * or returns. A write failure ends the run with an error result.
   */
  async run(input?: AgentInput, options: AgentRunOptions = {}): Promise<RunResult> {
    this.#assertIdle();
    this.#assertComplete(this.#messages);
    this.#running = true;
    try {
      const messages = this.messages;
      if (input !== undefined) {
        const content = typeof input === "string" ? [{ type: "text" as const, text: input }] : [...input];
        messages.push({ role: "user", content: structuredClone(content) });
      }
      const settings = { ...this.#defaults, ...options, messages };
      let hooks = this.#toolOverrideHooks(settings.hooks);
      if (this.#compression != null) hooks = this.#compressionHooks(hooks, this.#compression);
      settings.hooks = hooks;
      const historyFile = this.#historyFile;
      const result = historyFile === undefined
        ? await run(settings)
        : await runWithTurnCommit(settings, async (committed) => {
            await saveHistory(historyFile, committed);
            this.#messages = copyMessages([...committed]);
          });
      this.#messages = copyMessages(result.messages);
      this.#lastRunCompleted = result.stopReason === "completed";
      return result;
    } finally {
      this.#running = false;
    }
  }

  /**
   * Run one conversation from a transcript the caller supplies, without touching
   * this agent's own conversation.
   *
   * A stateless `run()` that reuses the agent's client, model, tools and sampling
   * settings. The whole loop applies, so a response that asks for tools gets them
   * executed and fed back until the model stops asking. What does not apply is
   * anything tied to this instance's state: `messages` and `lastRequest` are
   * untouched, compression is off, and the agent's default `hooks` and `onEvent`
   * are not inherited. Pass them per call if this completion needs them.
   *
   * `messages` is used as given, system prompt included: the agent's own `system`
   * is not prepended and no system message is added when the transcript has none.
   * The same idle check as `run()` does not apply, so this may be called while the
   * agent is running.
   *
   * `toolOverride` controls this call's tool behavior: `"inherit"` (default)
   * uses the agent's overrides, `"allow"` ignores them, and `"deny"` or
   * `{ deny: text }` rejects every tool call with the denial text.
   */
  async complete(messages: readonly Message[], options: AgentCompleteOptions = {}): Promise<RunResult> {
    const { hooks: _defaultHooks, onEvent: _defaultOnEvent, ...defaults } = this.#defaults;
    const { toolOverride = "inherit", ...completeOptions } = options;
    const settings = {
      ...defaults,
      ...completeOptions,
      client: this.#client,
      messages: copyMessages(messages),
    };
    settings.hooks = this.#toolOverrideHooks(settings.hooks, toolOverride);
    return run(settings);
  }

  /**
   * Short-circuit a configured tool for the next calls that ask for it.
   *
   * The tool stays in the model's tool list, so the request prefix and prompt
   * cache are unchanged. When the model calls it, the configured reply is
   * returned as a normal tool result and the tool's `execute` never runs.
   */
  setToolOverride(toolName: string, text: string): void {
    if (typeof toolName !== "string") throw new TypeError("setToolOverride() requires a tool name string.");
    if (typeof text !== "string") throw new TypeError("setToolOverride() requires a reply text string.");
    const tools = this.#defaults.tools ?? [];
    if (!tools.some(tool => tool.name === toolName)) {
      const available = tools.map(tool => tool.name).join(", ") || "none";
      throw new Error(`Unknown tool "${toolName}". Available: ${available}.`);
    }
    this.#toolOverrides.set(toolName, text);
  }

  /** Short-circuit every configured tool with the same reply text. */
  setToolOverrideForAll(text: string): void {
    if (typeof text !== "string") throw new TypeError("setToolOverrideForAll() requires a reply text string.");
    for (const tool of this.#defaults.tools ?? []) {
      this.#toolOverrides.set(tool.name, text);
    }
  }

  /** Restore one tool overridden by `setToolOverride()`. Does nothing if absent. */
  clearToolOverride(toolName: string): void {
    this.#toolOverrides.delete(toolName);
  }

  /** Restore every tool overridden by `setToolOverride()`. */
  clearToolOverrides(): void {
    this.#toolOverrides.clear();
  }

  /**
   * Compress now, without a model request and without asking `shouldCompress`.
   *
   * A strategy that returns the transcript unchanged still counts as success.
   * Returns false when a run is in flight, compression is disabled, or the signal
   * was already aborted. With `historyFile`, the compressed transcript is saved
   * before this resolves.
   */
  async compact(options: AgentCompactOptions = {}): Promise<boolean> {
    if (this.#running) return false;
    if (this.#compression == null) return false;
    this.#assertComplete(this.#messages);

    this.#running = true;
    try {
      const context: CompressionContext = {
        messages: this.messages,
        usage: this.#lastRequest?.usage,
        signal: options.signal,
      };
      if (context.signal?.aborted) return false;

      const hookContext = compressionHookContext(context, "compact");
      await runCompressionHooks(this.#compressionLifecycle.before, hookContext);
      if (context.signal?.aborted) return false;

      const compressed = copyMessages([...(await this.#compression.compress(context))]);
      const afterContext: AfterCompressContext = { ...hookContext, compressed };
      await runCompressionHooks(this.#compressionLifecycle.after, afterContext);
      if (context.signal?.aborted) return false;
      this.#assertComplete(compressed);
      if (this.#historyFile !== undefined) await saveHistory(this.#historyFile, compressed);

      this.#messages = compressed;
      return true;
    } finally {
      this.#running = false;
    }
  }

  /**
   * Suggest the user's next action from the current conversation.
   *
   * Returns an empty suggestion without sending a request while a run is in
   * flight, before any completed turn, after a failed or cancelled run, or when
   * cancelled. `instruction` replaces the default suggestion instruction;
   * whitespace-only or non-string input throws. Nothing on the agent —
   * messages, lastRequest, historyFile — changes.
   *
   * The request uses the agent's own client, model, tools and default
   * providerOptions with the current transcript, so the provider's prompt cache
   * can hit when the transcript has not been rewritten since the last request.
   * Last-run sampling settings are not copied.
   */
  async suggestFollowup(options: { instruction?: string; signal?: AbortSignal } = {}): Promise<FollowupResult> {
    const instruction = resolveInstruction(options.instruction);
    const signal = options.signal;
    if (this.#running || !this.#lastRunCompleted) return { suggestion: "" };
    if (signal?.aborted) return { suggestion: "" };

    const messages = this.messages;
    const request: LLMRequest = {
      model: this.#defaults.model,
      messages: [...messages, followupInstructionMessage(instruction)],
      tools: toToolSpec(this.#defaults.tools ?? []),
    };
    if (this.#defaults.providerOptions !== undefined) {
      request.providerOptions = this.#defaults.providerOptions;
    }
    return runFollowupRequest(this.#client, request, messages, signal);
  }

  #toolOverrideHooks(
    hooks: RunHooks | undefined,
    policy: CompleteToolOverridePolicy = "inherit",
  ): RunHooks {
    let override: ToolCallHook;
    if (policy === "inherit") {
      override = ({ call }) => {
        const text = this.#toolOverrides.get(call.name);
        if (text === undefined) return undefined;
        return { result: { content: [{ type: "text", text }], isError: false } };
      };
    } else if (policy === "allow") {
      return hooks ?? {};
    } else if (policy === "deny") {
      override = () => ({ deny: DEFAULT_COMPLETE_DENY_TEXT });
    } else if (typeof policy === "object" && policy !== null && typeof policy.deny === "string") {
      const text = policy.deny;
      override = () => ({ deny: text });
    } else {
      throw new TypeError('toolOverride must be "allow", "inherit", "deny", or { deny: string }.');
    }
    const existing = hooks?.onToolCall;
    return {
      ...hooks,
      onToolCall: [override, ...(existing === undefined ? [] : Array.isArray(existing) ? existing : [existing])],
    };
  }

  #compressionHooks(hooks: RunHooks | undefined, strategy: ContextCompressionStrategy): RunHooks {
    const compress: TurnEndHook = async ({ turn, messages, message, signal }) => {
      const snapshot = copyMessages([...messages]);
      const context: CompressionContext = { messages: snapshot, usage: message.usage, signal };
      if (!await strategy.shouldCompress(context) || signal?.aborted) return;

      const hookContext = compressionHookContext(context, "run", turn);
      await runCompressionHooks(this.#compressionLifecycle.before, hookContext);
      if (signal?.aborted) return;

      const compressed = copyMessages([...(await strategy.compress(context))]);
      const afterContext: AfterCompressContext = { ...hookContext, compressed };
      await runCompressionHooks(this.#compressionLifecycle.after, afterContext);
      return compressed;
    };
    const ended = hooks?.onTurnEnd;
    return {
      ...hooks,
      onTurnEnd: [compress, ...(ended === undefined ? [] : Array.isArray(ended) ? ended : [ended])],
    };
  }

  async *#stream(client: LLMClient, request: LLMRequest, options?: LLMStreamOptions): AsyncGenerator<LLMEvent> {
    const info: LastRequestInfo = { model: request.model, provider: client.name };
    this.#lastRequest = info;
    try {
      for await (const event of client.stream(request, options)) {
        if (event.type === "done") {
          this.#lastRequest = { ...info, provider: event.message.provider ?? client.name };
          if (event.message.usage !== undefined && event.message.stopReason !== "error") {
            this.#lastRequest.usage = structuredClone(event.message.usage);
          }
        } else if (event.type === "error") {
          this.#lastRequest = info;
        }
        yield event;
      }
    } catch (error) {
      this.#lastRequest = info;
      throw error;
    }
  }

  #persistSync(messages: readonly Message[]): void {
    if (this.#historyFile !== undefined) saveHistorySync(this.#historyFile, messages);
  }

  #assertIdle(): void {
    if (this.#running) throw new Error("This Agent is already running. Wait for it to finish or use another instance.");
  }

  #assertComplete(messages: readonly Message[]): void {
    const problems = findTranscriptProblems(messages);
    if (problems.length > 0) {
      throw new Error(`${describeTranscriptProblems(problems)} Supply the missing results with replaceMessages() or reset() before continuing.`);
    }
  }
}

function compressionHookContext(
  context: CompressionContext,
  trigger: CompressionTrigger,
  turn?: number,
): BeforeCompressContext {
  const hookContext: BeforeCompressContext = {
    trigger,
    messages: context.messages,
    usage: context.usage,
    signal: context.signal,
  };
  if (turn !== undefined) hookContext.turn = turn;
  return hookContext;
}

async function runCompressionHooks<C>(
  hooks: readonly ((context: C) => void | Promise<void>)[],
  context: C,
): Promise<void> {
  for (const hook of hooks) await hook(context);
}

function resolveHookArray<T extends (...args: never[]) => unknown>(
  value: T | readonly T[] | undefined,
  name: string,
): readonly T[] {
  if (value === undefined) return [];
  const items = Array.isArray(value) ? value : [value as T];
  for (const item of items) {
    if (typeof item !== "function") throw new TypeError(`${name} must be a function or an array of functions.`);
  }
  return items as readonly T[];
}

/** Name a rejected argument's type for an error message, without echoing its value. */
function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  return typeof value;
}

function requireSystemString(value: unknown, caller: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`${caller} requires a system prompt string; received ${describeValue(value)}.`);
  }
  return value;
}


