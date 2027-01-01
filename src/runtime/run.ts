/**
 * The loop.
 *
 * One function, `run`, which takes a transcript and drives it forward: ask the
 * model, run whatever tools it asked for, feed the results back, repeat until it
 * stops asking. That is the whole job, and this file is deliberately the only
 * place in the project that owns it.
 *
 * Things that are here because they cannot live anywhere else:
 *
 * - Turn accounting and `maxTurns`. A run spans several model calls; somebody
 *   has to count them.
 * - Appending to the transcript in an order the next request can use. Tool
 *   results must be in call order even when the calls ran in parallel.
 * - Cancellation. A signal has to reach both the model call and the tools.
 * - Usage accumulation across turns, since each response only reports its own.
 *
 * Things that are deliberately not here: retries (they belong to the adapter,
 * so two backoff policies never stack), context trimming (offered to the caller
 * through `hooks.onBeforeRequest`), rendering, permissions (offered through
 * `hooks.onToolCall`), and any notion of a sub-agent. The stateless loop itself
 * never touches storage; `Agent` can supply an internal turn-commit callback so
 * each validated turn is persisted before the next request or return.
 */

import { EMPTY_USAGE, addUsage, type Usage } from "../core/usage.js";
import { normalizeThrown, type NormalizedError } from "../core/errors.js";
import { toToolSpec, type AnyTool, type ToolContext } from "../tools/definition.js";
import type { LLMClient, LLMRequest } from "../core/client.js";
import {
  HookError,
  applyResultHooks,
  deniedExecution,
  resolveHooks,
  type ResolvedHooks,
  type RunHooks,
} from "./hooks.js";
import { describeTranscriptProblems, findTranscriptProblems } from "./transcript.js";
import { executeTool } from "../tools/execute.js";
import { toResultMessage } from "../tools/results.js";
import type { AgentEvent, RunStopReason } from "./events.js";
import { copyMessages, type AssistantMessage, type Message, type ReasoningEffort } from "../core/messages.js";

/** Options for one `run`. */
export interface RunOptions {
  client: LLMClient;
  model: string;

  /**
   * The transcript to continue from, including a leading system message if the
   * agent has one. Not mutated: `run` appends to a copy and returns the result.
   */
  messages: readonly Message[];

  /** Tools offered to the model this run. Omit for a chat-only run. */
  tools?: readonly AnyTool[];

  /**
   * Cancels the run. Reaches the in-flight model call and every running tool.
   * A run cancelled this way returns with `stopReason: "aborted"` and does not
   * append results from tools that were interrupted.
   */
  signal?: AbortSignal;

  /**
   * Maximum model calls in this run. Defaults to unlimited: a model that keeps
   * working is not an error, and a fixed ceiling would truncate long tasks. Set
   * a value when a run must finish inside a budget.
   */
  maxTurns?: number;

  /**
   * Run the tools requested in one response concurrently. Defaults to `true`.
   * Turn it off when tools share a resource and ordering matters; the transcript
   * order is unaffected either way.
   */
  parallelTools?: boolean;

  /** Progress callback. Awaited, so an async logger applies backpressure. */
  onEvent?: (event: AgentEvent) => void | Promise<void>;

  /**
   * Interception points for the embedding agent: rewrite the request, deny a
   * tool call, rewrite a tool result, or reply after tools finish. Omit for a
   * plain loop.
   *
   * A hook that throws ends the run with `kind: "hook"` rather than falling
   * through, so a broken permission guard cannot turn into an open door.
   */
  hooks?: RunHooks;

  maxOutputTokens?: number;
  temperature?: number;
  /**
   * How hard to think before each answer in this run.
   *
   * Applies to every model call the run makes, including the ones that follow a
   * tool result. Set it on a long tool-using run to keep reasoning from eating
   * the budget on turns where a decision is straightforward.
   */
  reasoningEffort?: ReasoningEffort;
  /** Forwarded to the adapter untouched. */
  providerOptions?: Record<string, unknown>;
}

/** The outcome of one run. */
export interface RunResult {
  /**
   * The current transcript, including any explicit history replacements and
   * new messages. Persist this; pass it back in to continue the conversation.
   */
  messages: Message[];
  /** Cumulative usage over every model call in the run. */
  usage: Usage;
  /** Number of model calls made. */
  turns: number;
  stopReason: RunStopReason;
  /** Present when `stopReason` is `"error"` or `"aborted"`. */
  error?: NormalizedError;
}

/**
 * Drive one run to completion.
 *
 * Never throws for model or tool failures: they come back in the result, with
 * `onEvent` having already reported them. A thrown exception from `run` itself
 * means a programming error — a malformed tool definition, a client that
 * violates the contract by not emitting `done`.
 */
export async function run(options: RunOptions): Promise<RunResult> {
  return executeRun(options);
}

/**
 * Internal variant used by `Agent` to persist each turn after hooks validate the
 * transcript. Not exported from the package entry point.
 */
export async function runWithTurnCommit(
  options: RunOptions,
  persistTurn: (messages: readonly Message[]) => Promise<void>,
): Promise<RunResult> {
  return executeRun(options, persistTurn);
}

async function executeRun(
  options: RunOptions,
  persistTurn?: (messages: readonly Message[]) => Promise<void>,
): Promise<RunResult> {
  const {
    client,
    model,
    tools = [],
    signal,
    maxTurns = Number.POSITIVE_INFINITY,
    parallelTools = true,
    onEvent,
    hooks: hookOptions,
    maxOutputTokens,
    temperature,
    reasoningEffort,
    providerOptions,
  } = options;

  const emit = async (event: AgentEvent): Promise<void> => {
    await onEvent?.(event);
  };

  const hooks = resolveHooks(hookOptions);

  // Copy, so the caller's array is untouched. Everything below appends to this.
  let messages: Message[] = [...options.messages];
  const specs = toToolSpec(tools);
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  let usage = EMPTY_USAGE;
  let turns = 0;

  await emit({ type: "run_start", messageCount: messages.length });

  const finish = async (
    stopReason: RunStopReason,
    error?: NormalizedError,
  ): Promise<RunResult> => {
    if (error !== undefined) {
      await emit({ type: "error", error, fatal: stopReason === "error" });
    }
    await emit({ type: "run_end", stopReason, usage, messages });
    const result: RunResult = { messages, usage, turns, stopReason };
    if (error !== undefined) result.error = error;
    return result;
  };

  const commit = async (next: readonly Message[]): Promise<RunResult | undefined> => {
    if (persistTurn === undefined) return undefined;
    try {
      await persistTurn(next);
      return undefined;
    } catch (thrown) {
      return finish("error", normalizeThrown(thrown));
    }
  };

  while (turns < maxTurns) {
    if (signal?.aborted) {
      return finish("aborted", abortedError("The run was cancelled before the next turn."));
    }

    turns += 1;
    await emit({ type: "turn_start", turn: turns });

    // A snapshot, not the live array: an adapter may keep the request for
    // logging, and must not see it grow as the run continues.
    let request: LLMRequest = { model, messages: copyMessages(messages), tools: specs };
    if (maxOutputTokens !== undefined) request.maxOutputTokens = maxOutputTokens;
    if (temperature !== undefined) request.temperature = temperature;
    if (reasoningEffort !== undefined) request.reasoningEffort = reasoningEffort;
    if (providerOptions !== undefined) request.providerOptions = providerOptions;

    // --- let the caller rewrite the request --------------------------------
    let replacementHistory: Message[] | undefined;
    try {
      request = await hooks.beforeRequest({ turn: turns, request, signal }, history => {
        replacementHistory = history;
      });
    } catch (thrown) {
      if (signal?.aborted) {
        return finish("aborted", abortedError("The run was cancelled before the model request."));
      }
      if (thrown instanceof HookError) return finish("error", thrown.toNormalized());
      throw thrown;
    }

    // The hook is free to shorten the transcript, and the most common way to get
    // that wrong is to keep a tool call without its result. Catch it here, where
    // the offending message can be named, instead of letting the provider reject
    // the request with a message about roles.
    if (signal?.aborted) {
      return finish("aborted", abortedError("The run was cancelled before the model request."));
    }
    const problems = [
      ...findTranscriptProblems(request.messages),
      ...(replacementHistory === undefined ? [] : findTranscriptProblems(replacementHistory)),
    ];
    if (problems.length > 0) {
      const error = normalizeThrown(new Error(describeTranscriptProblems(problems)), client.name);
      error.kind = "invalidRequest";
      error.retryable = false;
      return finish("error", error);
    }

    // Commit only after every hook succeeded and both transcripts are valid.
    if (replacementHistory !== undefined) messages = replacementHistory;

    // --- ask the model -----------------------------------------------------
    let assistant: AssistantMessage | undefined;
    try {
      assistant = await consumeStream(client, request, signal, turns, emit);
    } catch (thrown) {
      const error = normalizeThrown(thrown, client.name);
      // A cancelled run is an outcome, not a failure: report it as such so the
      // caller does not retry something it just stopped.
      return finish(error.kind === "aborted" ? "aborted" : "error", error);
    }

    if (assistant === undefined) {
      return finish(
        "error",
        normalizeThrown(
          new Error(`Client "${client.name}" ended the stream without emitting a done or error event.`),
          client.name,
        ),
      );
    }

    messages.push(assistant);
    usage = addUsage(usage, assistant.usage);
    await emit({ type: "assistant_message", turn: turns, message: assistant });

    if (assistant.stopReason === "error") {
      const error = normalizeThrown(
        new Error(`The model call failed: ${assistant.provider ?? client.name} reported an error.`),
        client.name,
      );
      return finish("error", error);
    }

    // --- stop when the model stops asking for tools ------------------------
    if (assistant.toolCalls.length === 0) {
      const ended = await runTurnEndHooks(messages, assistant, turns, hooks, signal);
      if (ended.kind === "error") return finish("error", ended.error);
      messages = ended.messages;
      if (signal?.aborted) {
        return finish("aborted", abortedError("The run was cancelled before the turn committed."));
      }
      const commitError = await commit(messages);
      if (commitError !== undefined) return commitError;
      await emit({ type: "turn_end", turn: turns, toolCallCount: 0 });
      // A turn-end hook may append a queued user message; answer it in this run.
      if (endsWithQueuedUserMessage(messages)) continue;
      return finish("completed");
    }

    // --- run the tools -----------------------------------------------------
    const contexts = assistant.toolCalls.map<ToolContext>((call) => {
      const ctx: ToolContext = { callId: call.id, turn: turns };
      if (signal !== undefined) ctx.signal = signal;
      return ctx;
    });

    for (const [index, call] of assistant.toolCalls.entries()) {
      const ctx = contexts[index]!;
      // Progress updates are fire-and-forget: a slow or throwing listener must
      // not stall a tool that is already running.
      ctx.onUpdate = (partial: string) => {
        const pending = onEvent?.({
          type: "tool_update",
          toolCallId: call.id,
          toolName: call.name,
          partial,
        });
        if (pending !== undefined) void pending.catch(() => {});
      };
      await emit({
        type: "tool_start",
        turn: turns,
        toolCallId: call.id,
        toolName: call.name,
        args: call.args,
      });
    }

    // Each call goes through the same three stages: the caller's permission
    // decision, the tool itself, then the caller's result rewriting. Keeping
    // them in one function is what makes the sequential and parallel paths
    // behave identically.
    const runOne = async (call: (typeof assistant.toolCalls)[number], index: number) => {
      const decision = await hooks.toolCall({
        turn: turns,
        call,
        tool: byName.get(call.name),
        signal,
      });

      let execution =
        decision !== undefined && "deny" in decision
          ? deniedExecution(call, decision.deny, decision.details)
          : decision !== undefined && "result" in decision
            ? { aborted: false, message: toResultMessage(call, decision.result), durationMs: 0 }
            : await executeTool(byName.get(call.name), call, contexts[index]!);

      execution = await applyResultHooks(execution, call, turns, hooks, signal);
      return execution;
    };

    let executions: Awaited<ReturnType<typeof runOne>>[];
    try {
      executions = parallelTools
        ? await Promise.all(assistant.toolCalls.map((call, index) => runOne(call, index)))
        : await runSequentially(assistant.toolCalls, runOne);
    } catch (thrown) {
      // Only a hook can throw here; `executeTool` turns every failure into data.
      if (thrown instanceof HookError) return finish("error", thrown.toNormalized());
      throw thrown;
    }

    if (signal?.aborted) {
      // Results of a cancelled run are dropped rather than fed back: telling the
      // model "your tool was interrupted" invites it to redo work the caller
      // just cancelled.
      return finish("aborted", abortedError("The run was cancelled while tools were executing."));
    }

    // --- assemble the results, in call order -------------------------------
    for (const [index, execution] of executions.entries()) {
      const call = assistant.toolCalls[index]!;

      if (execution.aborted) {
        return finish("aborted", execution.error);
      }

      // An unknown tool or invalid arguments still produce a result: the model
      // needs to see why its call failed so it can correct course next turn.
      messages.push(execution.message);

      await emit({
        type: "tool_end",
        toolCallId: call.id,
        toolName: call.name,
        result: execution.message,
        durationMs: execution.durationMs,
      });

      if (execution.error !== undefined && execution.error.kind !== "invalidToolCall") {
        // A tool that failed is reported, but does not end the run: the model
        // may retry, switch approach, or explain the failure.
        await emit({ type: "error", error: execution.error, fatal: false });
      }
    }

    let reply: string | undefined;
    if (hookOptions?.onAfterTools !== undefined) {
      const results = executions.map((execution) => execution.message);
      const cancellation = "The run was cancelled while deciding how to reply after tools.";
      try {
        reply = await hooks.afterTools({ turn: turns, results, signal });
      } catch (thrown) {
        if (signal?.aborted) return finish("aborted", abortedError(cancellation));
        if (thrown instanceof HookError) return finish("error", thrown.toNormalized());
        throw thrown;
      }
      if (signal?.aborted) return finish("aborted", abortedError(cancellation));
    }

    if (reply !== undefined) {
      const message: AssistantMessage = {
        role: "assistant",
        content: [{ type: "text", text: reply }],
        toolCalls: [],
        stopReason: "stop",
      };
      messages.push(message);
      await emit({ type: "text_delta", turn: turns, text: reply });
      await emit({ type: "assistant_message", turn: turns, message });
    }

    const ended = await runTurnEndHooks(messages, assistant, turns, hooks, signal);
    if (ended.kind === "error") return finish("error", ended.error);
    messages = ended.messages;
    if (signal?.aborted) {
      return finish("aborted", abortedError("The run was cancelled before the turn committed."));
    }
    const commitError = await commit(messages);
    if (commitError !== undefined) return commitError;
    await emit({ type: "turn_end", turn: turns, toolCallCount: executions.length });
    if (reply !== undefined && !endsWithQueuedUserMessage(messages)) return finish("completed");
  }

  return finish("maxTurns");
}

function endsWithQueuedUserMessage(messages: readonly Message[]): boolean {
  let index = messages.length - 1;
  if (messages[index]?.role !== "user") return false;
  while (index >= 0 && messages[index]?.role === "user") index -= 1;
  // Require an assistant reply before the trailing user run so a user-role
  // transcript replacement, such as a compression summary, does not start a turn.
  return messages[index]?.role === "assistant";
}

/**
 * Run `onTurnEnd` and report the transcript to continue from.
 *
 * A hook that throws comes back as a `hook` error and an unusable transcript as
 * an `invalidRequest` error, rather than being thrown out of `run()`: a turn
 * that already reached the model should end as a reported outcome, the way a
 * failed request does.
 *
 * The pairing check mirrors the one before each request. A hook is most likely
 * to separate a tool call from its result, and catching that here names the
 * offending message while the turn that caused it is still the current one.
 */
async function runTurnEndHooks(
  messages: readonly Message[],
  message: AssistantMessage,
  turn: number,
  hooks: ResolvedHooks,
  signal: AbortSignal | undefined,
): Promise<{ kind: "ok"; messages: Message[] } | { kind: "error"; error: NormalizedError }> {
  if (signal?.aborted) return { kind: "ok", messages: [...messages] };

  let next: readonly Message[];
  try {
    next = await hooks.turnEnd({ turn, messages, message, signal });
  } catch (thrown) {
    if (thrown instanceof HookError) return { kind: "error", error: thrown.toNormalized() };
    throw thrown;
  }

  if (findTranscriptProblems(next).length > 0) return { kind: "error", error: endedError() };
  return { kind: "ok", messages: [...next] };
}

/** The error reported when `onTurnEnd` returned an unusable transcript. */
function endedError(): NormalizedError {
  const error = normalizeThrown(
    new Error("The onTurnEnd hook produced a transcript the next request cannot use."),
    "onTurnEnd",
  );
  error.kind = "invalidRequest";
  error.retryable = false;
  return error;
}

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

/**
 * Drain one model call, forwarding deltas and returning the assembled message.
 *
 * Returns `undefined` when the stream ended without a `done` (a contract
 * violation, reported by the caller) and throws the normalised error when the
 * adapter emitted an `error` event.
 */
async function consumeStream(
  client: LLMClient,
  request: LLMRequest,
  signal: AbortSignal | undefined,
  turn: number,
  emit: (event: AgentEvent) => Promise<void>,
): Promise<AssistantMessage | undefined> {
  const stream = client.stream(request, signal === undefined ? {} : { signal });
  let done: AssistantMessage | undefined;

  for await (const event of stream) {
    if (signal?.aborted) break;

    switch (event.type) {
      case "text_delta":
        await emit({ type: "text_delta", turn, text: event.text });
        break;
      case "thinking_delta":
        await emit({ type: "thinking_delta", turn, text: event.text });
        break;
      case "tool_call_delta":
        // Adapter bookkeeping; the assembled call arrives in `done`.
        break;
      case "done":
        done = event.message;
        break;
      case "error":
        throw event.error;
    }
  }

  if (signal?.aborted) {
    const error = abortedError("The model stream was cancelled.");
    throw error;
  }

  return done;
}

async function runSequentially<C, R>(
  calls: readonly C[],
  runOne: (call: C, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  for (const [index, call] of calls.entries()) {
    results.push(await runOne(call, index));
  }
  return results;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function abortedError(message: string): NormalizedError {
  return { kind: "aborted", message, retryable: false };
}
