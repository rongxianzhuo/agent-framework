/**
 * Hooks let an embedding agent intervene in a run.
 *
 * The core stays policy-free — it does not know how much context a model can
 * afford, whether a tool is allowed to touch the filesystem, or whether a file
 * path in a result has to be hidden from the user. Those are all decisions a
 * caller makes, and each one needs to happen at a specific point in the loop.
 *
 *   onBeforeRequest  — rewrite the request just before it is sent. Context
 *                      trimming, injecting a reminder, swapping the model.
 *   onToolCall       — allow, deny, or answer from cache, before the tool runs.
 *                      This is where permission prompts live.
 *   onToolResult     — rewrite a result after the tool ran. Truncation,
 *                      redaction, reformatting for a UI.
 *   onAfterTools     — return a local reply after a turn's tools have finished.
 *   onTurnEnd        — rewrite the transcript after a turn completed, when the
 *                      response and any tool results are already part of it.
 *                      Context compression lives here: the request that just
 *                      finished is the one whose usage describes how large the
 *                      conversation has grown.
 *
 * Every hook is optional and every hook defaults to "change nothing". Each can
 * be given as a single function or an array; arrays run in order.
 *
 * Chaining rules differ by kind, because the right answer differs:
 *
 * - `onBeforeRequest`, `onToolResult` and `onTurnEnd` **chain**: the second hook
 *   sees the first one's output. Trimming and redacting are both
 *   transformations, and two of them composed is what callers expect.
 * - `onToolCall` **short-circuits**: the first hook that returns a decision wins.
 *   A permission guard must not be overridable by a later hook that means to
 *   allow, so "deny" is final once said.
 * - `onAfterTools` **short-circuits**: the first reply completes the run.
 *
 * A hook that throws fails the run with `kind: "hook"`. It does not fall through
 * and it does not fall back to "allowed": a guard that crashes is not a guard,
 * and silently proceeding after one is the worst outcome available. A hook that
 * returns something that is not a decision — `null`, say — fails the same way,
 * rather than as an unexpected `TypeError` from inside the loop.
 */

import { toNormalizedError, type NormalizedError } from "../core/errors.js";
import { toResultMessage } from "../tools/results.js";
import type { LLMRequest } from "../core/client.js";
import type { AnyTool } from "../tools/definition.js";
import type { ToolExecution } from "../tools/execute.js";
import {
  copyMessages,
  type AssistantMessage,
  type Message,
  type ToolCall,
  type ToolResult,
  type ToolResultMessage,
} from "../core/messages.js";

// ---------------------------------------------------------------------------
// Hook signatures
// ---------------------------------------------------------------------------

export interface BeforeRequestContext {
  /** 1-based turn index within the run. */
  turn: number;
  /**
   * The request the loop is about to send: a snapshot of the transcript, the
   * tool specs, and the sampling parameters. Message data is detached from the
   * stored history; opaque tool-result details remain caller-owned references.
   */
  request: LLMRequest;
  signal: AbortSignal | undefined;
}

/**
 * Explicit request replacement. Only messages are persisted; model, tools and
 * generation settings still apply to this request only.
 */
export interface BeforeRequestUpdate {
  request: LLMRequest;
  /** Replace stored history with these messages after the full hook chain validates. */
  replaceHistory?: boolean;
}

export type BeforeRequestResult = LLMRequest | BeforeRequestUpdate | void;

/**
 * Return a request (temporary), { request, replaceHistory: true } (persistent
 * messages), or nothing. In-place message edits are temporary by default too.
 *
 * Returning a partial object is not supported on purpose: the request is a
 * small, flat structure, and `{ ...request, messages: trimmed }` says exactly
 * what changed.
 */
export type BeforeRequestHook = (
  context: BeforeRequestContext,
) => BeforeRequestResult | Promise<BeforeRequestResult>;

export interface ToolCallContext {
  turn: number;
  /** The call the model asked for, with arguments already parsed. */
  call: ToolCall;
  /**
   * The definition, or `undefined` when the model named a tool that was never
   * offered. A hook that inspects the definition must handle both.
   */
  tool: AnyTool | undefined;
  signal: AbortSignal | undefined;
}

/**
 * What a `onToolCall` hook decides.
 *
 * - `undefined` / nothing: no opinion, continue to the next hook or execute.
 * - `{ deny }`: do not run the tool. The message becomes an `isError` tool
 *   result, so the model reads the refusal and can try something else. This is
 *   data, not an exception: a run that is told "no" does not die, it changes
 *   plan. Use it for permissions, budget limits, and cost caps.
 * - `{ result }`: do not run the tool, and use this result instead. For caching,
 *   stubbing in tests, and short-circuiting a tool whose answer is already known.
 */
export type ToolCallDecision =
  | void
  | undefined
  | { deny: string; details?: unknown }
  | { result: ToolResult };

export type ToolCallHook = (
  context: ToolCallContext,
) => ToolCallDecision | Promise<ToolCallDecision>;

export interface ToolResultContext {
  turn: number;
  call: ToolCall;
  /** The result as the tool produced it. */
  result: ToolResult;
  /** Wall-clock time the tool took, before any rewriting. */
  durationMs: number;
  /** Present when the tool failed; absent for hooks that short-circuited it. */
  error: NormalizedError | undefined;
  signal: AbortSignal | undefined;
}

/**
 * Return a replacement result, or nothing to leave it unchanged.
 *
 * Rewriting `isError` is allowed but rarely right: a hook that hides a failure
 * removes the signal the model needs to correct course.
 */
export type ToolResultHook = (
  context: ToolResultContext,
) => ToolResult | void | undefined | Promise<ToolResult | void | undefined>;

export interface AfterToolsContext {
  /** 1-based turn index within the run. */
  turn: number;
  /** A snapshot of this turn's tool results in call order. Opaque details retain their ownership. */
  results: readonly ToolResultMessage[];
  signal: AbortSignal | undefined;
}

/** A local assistant reply, or no decision to continue the run normally. */
export type AfterToolsDecision = { reply: string } | void;

export type AfterToolsHook = (
  context: AfterToolsContext,
) => AfterToolsDecision | Promise<AfterToolsDecision>;

export interface TurnEndContext {
  /** 1-based turn index within the run. */
  turn: number;
  /**
   * The transcript after this turn, including tool results and any local reply.
   * This is what the next request would send if the run continues.
   */
  messages: readonly Message[];
  /** The model response for this turn, with the usage the provider reported. */
  message: AssistantMessage;
  signal: AbortSignal | undefined;
}

/**
 * Return a replacement transcript, or nothing to leave it unchanged.
 *
 * A replacement is persistent: it becomes the history the run continues from and
 * the one `Agent` stores afterwards. Return the whole array, including the
 * leading system message when there is one, because this array *is* the
 * transcript from here on. If the resulting transcript ends with user messages
 * directly after an assistant reply, the run continues with another model request
 * even after a final assistant reply, so a hook can queue a follow-up without
 * leaving it unanswered.
 */
export type TurnEndHook = (
  context: TurnEndContext,
) => readonly Message[] | void | undefined | Promise<readonly Message[] | void | undefined>;

/** All hooks for a run. Omit it, or omit any member, to change nothing. */
export interface RunHooks {
  onBeforeRequest?: BeforeRequestHook | readonly BeforeRequestHook[];
  onToolCall?: ToolCallHook | readonly ToolCallHook[];
  onToolResult?: ToolResultHook | readonly ToolResultHook[];
  onAfterTools?: AfterToolsHook | readonly AfterToolsHook[];
  onTurnEnd?: TurnEndHook | readonly TurnEndHook[];
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * A hook threw, or returned a value the loop cannot interpret. Carried out of
 * the loop as a `hook` error rather than swallowed.
 */
export class HookError extends Error {
  constructor(
    readonly hook: "onBeforeRequest" | "onToolCall" | "onToolResult" | "onAfterTools" | "onTurnEnd",
    override readonly cause: unknown,
  ) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`The ${hook} hook threw: ${detail}`);
    this.name = "HookError";
  }

  toNormalized(): NormalizedError {
    return toNormalizedError("hook", this.message, { cause: this.cause });
  }
}

// ---------------------------------------------------------------------------
// The resolver the loop uses
// ---------------------------------------------------------------------------

/** Hooks normalised to arrays, with the chaining rules applied. */
export interface ResolvedHooks {
  /** Run `onBeforeRequest` in order and return the request to send. */
  beforeRequest(
    context: BeforeRequestContext,
    onReplaceHistory?: (messages: Message[]) => void,
  ): Promise<LLMRequest>;
  /** Run `onToolCall` until one returns a decision. */
  toolCall(context: ToolCallContext): Promise<ToolCallDecision>;
  /** Run `onToolResult` in order. Returns the execution with the result applied. */
  toolResult(context: ToolResultContext): Promise<ToolResult>;
  /** Run `onAfterTools` until one supplies a reply. */
  afterTools(context: AfterToolsContext): Promise<string | undefined>;
  /** Run `onTurnEnd` in order. Returns the transcript to continue from. */
  turnEnd(context: TurnEndContext): Promise<readonly Message[]>;
}

/** True when a hooks object was given and has at least one hook. */
export function hasHooks(hooks: RunHooks | undefined): boolean {
  return (
    hooks !== undefined &&
    (hooks.onBeforeRequest !== undefined ||
      hooks.onToolCall !== undefined ||
      hooks.onToolResult !== undefined ||
      hooks.onAfterTools !== undefined ||
      hooks.onTurnEnd !== undefined)
  );
}

export function resolveHooks(hooks: RunHooks | undefined): ResolvedHooks {
  if (!hooks) return NO_HOOKS;

  const before = toArray(hooks.onBeforeRequest);
  const call = toArray(hooks.onToolCall);
  const after = toArray(hooks.onToolResult);
  const afterTools = toArray(hooks.onAfterTools);
  const ended = toArray(hooks.onTurnEnd);

  return {
    async beforeRequest(context, onReplaceHistory) {
      let request = context.request;
      for (const hook of before) {
        try {
          const next = await hook({ ...context, request });
          if (next === undefined) continue;
          if ("request" in next) {
            request = next.request;
            if (next.replaceHistory === true) {
              // Capture here so later temporary hooks cannot change this snapshot.
              onReplaceHistory?.(copyMessages(request.messages));
            }
          } else {
            request = next;
          }
        } catch (thrown) {
          throw new HookError("onBeforeRequest", thrown);
        }
      }
      return request;
    },

    async toolCall(context) {
      for (const hook of call) {
        let decision: ToolCallDecision;
        try {
          // Checked here rather than in the loop, which inspects the decision
          // with `in`: a malformed value (null, a string, a boolean, an array)
          // would otherwise escape as a raw TypeError instead of a `hook` error.
          const returned: unknown = await hook(context);
          if (
            returned !== undefined
            && (returned === null || typeof returned !== "object" || Array.isArray(returned))
          ) {
            throw new TypeError(
              `Expected a tool call decision object ({ deny } or { result }), received ${
                returned === null ? "null" : Array.isArray(returned) ? "array" : typeof returned
              }.`,
            );
          }
          decision = returned as ToolCallDecision;
        } catch (thrown) {
          throw new HookError("onToolCall", thrown);
        }
        if (decision !== undefined) return decision;
      }
      return undefined;
    },

    async toolResult(context) {
      let result = context.result;
      for (const hook of after) {
        let next: ToolResult | void | undefined;
        try {
          next = await hook({ ...context, result });
        } catch (thrown) {
          throw new HookError("onToolResult", thrown);
        }
        if (next !== undefined) result = next;
      }
      return result;
    },

    async afterTools(context) {
      if (afterTools.length === 0 || context.signal?.aborted) return undefined;
      // Detach transcript data in the same way as onBeforeRequest.
      const results = copyMessages(context.results) as ToolResultMessage[];
      for (const hook of afterTools) {
        if (context.signal?.aborted) return undefined;
        try {
          const decision = await hook({ ...context, results });
          if (decision === undefined) continue;
          if (typeof decision?.reply !== "string") {
            throw new TypeError("Expected a decision with a string reply.");
          }
          return decision.reply;
        } catch (thrown) {
          throw new HookError("onAfterTools", thrown);
        }
      }
      return undefined;
    },

    async turnEnd(context) {
      let messages = context.messages;
      for (const hook of ended) {
        let next: readonly Message[] | void | undefined;
        try {
          next = await hook({ ...context, messages });
        } catch (thrown) {
          throw new HookError("onTurnEnd", thrown);
        }
        if (next !== undefined) messages = next;
      }
      return messages;
    },
  };
}

const NO_HOOKS: ResolvedHooks = {
  async beforeRequest(context) {
    return context.request;
  },
  async toolCall() {
    return undefined;
  },
  async toolResult(context) {
    return context.result;
  },
  async afterTools() {
    return undefined;
  },
  async turnEnd(context) {
    return context.messages;
  },
};

function toArray<T>(value: T | readonly T[] | undefined): readonly T[] {
  if (value === undefined) return [];
  return Array.isArray(value) ? (value as readonly T[]) : [value as T];
}

// ---------------------------------------------------------------------------
// Helpers a hook author needs
// ---------------------------------------------------------------------------

/**
 * Apply `onToolResult` to an execution, or pass it through untouched.
 *
 * Interrupted executions are never rewritten: their message is discarded rather
 * than fed back, so there is nothing for a hook to usefully do with it. Denials
 * and cached results do go through, since they are ordinary results from the
 * model's point of view.
 */
export async function applyResultHooks(
  execution: ToolExecution,
  call: ToolCall,
  turn: number,
  hooks: ResolvedHooks,
  signal: AbortSignal | undefined,
): Promise<ToolExecution> {
  if (execution.aborted) return execution;

  const current: ToolResult = {
    content: execution.message.content,
    isError: execution.message.isError,
    ...(execution.message.details !== undefined ? { details: execution.message.details } : {}),
  };

  const rewritten = await hooks.toolResult({
    turn,
    call,
    result: current,
    durationMs: execution.durationMs,
    error: execution.error,
    signal,
  });

  // Rebuilt unconditionally rather than only when the hook returned a new
  // object: a hook that mutated `result` in place and returned nothing is doing
  // the same thing, and must not have its work silently dropped.
  const message = toResultMessage(call, rewritten);
  const next: ToolExecution = { aborted: false, message, durationMs: execution.durationMs };
  if (execution.error !== undefined) next.error = execution.error;
  return next;
}

/**
 * A result to feed back when a hook denies a call.
 *
 * No `error` is attached: a refusal is a decision the caller made, not a fault.
 * It still arrives as `isError: true` so the model treats it as "that did not
 * work, try something else" rather than as a result to build on.
 */
export function deniedExecution(call: ToolCall, reason: string, details?: unknown): ToolExecution {
  const result: ToolResult = {
    content: [{ type: "text", text: reason }],
    isError: true,
  };
  if (details !== undefined) result.details = details;
  return { aborted: false, message: toResultMessage(call, result), durationMs: 0 };
}
