import type { Message } from "../core/messages.js";
import type { Usage } from "../core/usage.js";

/** The latest model request, not cumulative usage for an entire Agent run. */
export interface LastRequestInfo {
  model: string;
  provider?: string;
  /** Absent if the request failed or its provider did not report usage. */
  usage?: Usage;
}

/**
 * What a strategy sees at the end of a turn.
 *
 * This is the moment the response has arrived and any tool results are already in
 * the transcript, so `usage` is the exact cost of the request that just finished
 * and `messages` is exactly what the next request would send. Measuring here
 * avoids the lag of reading a previous request's usage before sending the next.
 */
export interface CompressionContext {
  /** The transcript after this turn: the response, plus any tool results. */
  messages: readonly Message[];
  /** Usage the provider reported for the response that ended this turn. */
  usage: Usage | undefined;
  signal: AbortSignal | undefined;
}

/**
 * Application-owned trigger and compression algorithm. No default policy beyond
 * `createSummarizingCompression()`.
 *
 * `compress` returns the whole transcript to continue from, including the leading
 * system message when there is one. Returning the messages unchanged declines to
 * compress this turn.
 */
export interface ContextCompressionStrategy {
  shouldCompress(context: CompressionContext): boolean | Promise<boolean>;
  compress(context: CompressionContext): readonly Message[] | Promise<readonly Message[]>;
}

/** Which path started a compression pass. */
export type CompressionTrigger = "run" | "compact";

/** State seen by `beforeCompress` hooks before the strategy runs. */
export interface BeforeCompressContext {
  /** `"run"` for end-of-turn compression, `"compact"` for `Agent.compact()`. */
  trigger: CompressionTrigger;
  /** 1-based turn index when triggered by a run; absent for `compact()`. */
  turn?: number;
  /** The transcript handed to the strategy, detached from live history. */
  messages: readonly Message[];
  /** Usage of the turn that triggered compression; `compact()` uses the latest request. */
  usage: Usage | undefined;
  signal: AbortSignal | undefined;
}

/** State seen by `afterCompress` hooks once the strategy returned a replacement. */
export interface AfterCompressContext extends BeforeCompressContext {
  /** The complete replacement transcript returned by the strategy. */
  compressed: readonly Message[];
}

export type BeforeCompressHook = (context: BeforeCompressContext) => void | Promise<void>;
export type AfterCompressHook = (context: AfterCompressContext) => void | Promise<void>;

/**
 * Side-effect hooks around compression, independent of the strategy.
 *
 * Hooks run in order and do not replace the transcript; throwing aborts the
 * compression and leaves history unchanged. `afterCompress` runs as soon as the
 * strategy returns, before transcript validation and commit.
 */
export interface CompressionHooks {
  beforeCompress?: BeforeCompressHook | readonly BeforeCompressHook[];
  afterCompress?: AfterCompressHook | readonly AfterCompressHook[];
}
