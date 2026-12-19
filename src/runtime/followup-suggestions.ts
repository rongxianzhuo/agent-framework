import { normalizeThrown, toNormalizedError, type NormalizedError } from "../core/errors.js";
import type { LLMClient, LLMRequest } from "../core/client.js";
import type { ContentBlock, Message, TextBlock, UserMessage } from "../core/messages.js";
import type { Usage } from "../core/usage.js";

/**
 * Next-message prediction for the caller's input box.
 *
 * The framework owns the parts an embedding agent should not have to get right
 * twice: the instruction that makes a model answer with a single message
 * instead of a reply, and the cleaning that keeps model output from reaching a
 * terminal or composer as markup or control sequences. Triggering, debouncing,
 * rendering and accepting the suggestion stay with the caller, because all four
 * are UI decisions.
 */

/** Configuration shared by `suggestFollowups()` and `Agent.suggestFollowup()`. */
export interface FollowupOptions {
  /** Client for the prediction request. Required: a cheap model is the usual choice. */
  client: LLMClient;
  /** Model for the prediction request. Required, so its cost is never inherited silently. */
  model: string;
  /** Replaces the default prediction instruction; trimmed, must not be empty. */
  instruction?: string;
}

export interface SuggestFollowupsOptions extends FollowupOptions {
  messages: readonly Message[];
  signal?: AbortSignal;
}

export interface FollowupResult {
  /** The predicted message, or an empty string when there is none to show. */
  suggestion: string;
  /** Usage of the prediction request alone; absent when no request completed. */
  usage?: Usage;
  /** Set when the prediction request failed; the suggestion is then empty. */
  error?: NormalizedError;
}

const MAX_SUGGESTION_CHARS = 120;

const NO_SUGGESTION = "NONE";

const DEFAULT_INSTRUCTION = [
  "Predict the next message the user would type in this conversation.",
  "Write only that message, in the user's language, on a single line.",
  "No quotes, no markdown, no explanation.",
  "Do not call any tools; reply directly with the predicted message.",
  "Do not reply to the assistant or comment on the conversation.",
  `If no next message is clearly predictable, write ${NO_SUGGESTION}.`,
].join(" ");

/** Validate and normalise the options shared by both entry paths. */
export function resolveFollowupOptions(options: FollowupOptions): {
  client: LLMClient;
  model: string;
  instruction: string;
} {
  const client = options.client;
  if (client === undefined || client === null || typeof client.stream !== "function") {
    throw new TypeError("Followup suggestions require a client with a stream() method.");
  }
  const model = options.model;
  if (typeof model !== "string" || model.trim().length === 0) {
    throw new TypeError("Followup suggestions require a nonempty model string.");
  }
  return { client, model: model.trim(), instruction: resolveInstruction(options.instruction) };
}

export function resolveInstruction(instruction: string | undefined): string {
  if (instruction === undefined) return DEFAULT_INSTRUCTION;
  if (typeof instruction !== "string") {
    throw new TypeError("instruction must be a string.");
  }
  const trimmed = instruction.trim();
  if (trimmed.length === 0) {
    throw new TypeError("instruction must not be empty.");
  }
  return trimmed;
}

/** The trailing user message that carries the prediction instruction. */
export function followupInstructionMessage(instruction: string): UserMessage {
  return { role: "user", content: [{ type: "text", text: instruction }] };
}

/**
 * Run one prediction request and return a cleaned suggestion.
 *
 * Never throws for model or network failures: a missing suggestion is the same
 * outcome as a failed one for a caller drawing ghost text, so the failure is
 * returned in `error` for logging instead of becoming an exception the caller
 * has to wrap. `conversation` is used only to reject a suggestion that repeats
 * the last user message.
 */
export async function runFollowupRequest(
  client: LLMClient,
  request: LLMRequest,
  conversation: readonly Message[],
  signal: AbortSignal | undefined,
): Promise<FollowupResult> {
  if (signal?.aborted) return { suggestion: "" };

  let text: string | undefined;
  let usage: Usage | undefined;
  try {
    const streamOptions = signal === undefined ? {} : { signal };
    for await (const event of client.stream(request, streamOptions)) {
      if (event.type === "error") {
        if (event.error.kind === "aborted" || signal?.aborted) return { suggestion: "" };
        return { suggestion: "", error: event.error };
      }
      if (event.type !== "done") continue;
      if (event.message.stopReason === "error") {
        return {
          suggestion: "",
          error: toNormalizedError("provider", "The followup suggestion request failed."),
        };
      }
      text = textOfContent(event.message.content);
      usage = event.message.usage;
    }
  } catch (thrown) {
    if (signal?.aborted) return { suggestion: "" };
    return { suggestion: "", error: normalizeThrown(thrown, client.name) };
  }

  if (signal?.aborted) return { suggestion: "" };
  if (text === undefined) {
    return {
      suggestion: "",
      error: toNormalizedError(
        "provider",
        `Client "${client.name}" ended the stream without emitting a done or error event.`,
      ),
    };
  }

  const result: FollowupResult = { suggestion: cleanSuggestion(text, conversation) };
  if (usage !== undefined) result.usage = usage;
  return result;
}

/**
 * Stateless prediction from a transcript the caller supplies.
 *
 * The request carries the conversation as given and the instruction, nothing
 * else. For the same conversation, `Agent.suggestFollowup()` can instead reuse
 * the last request as a prompt-cache prefix.
 */
export async function suggestFollowups(options: SuggestFollowupsOptions): Promise<FollowupResult> {
  const { client, model, instruction } = resolveFollowupOptions(options);
  const messages = options.messages;
  if (!Array.isArray(messages)) {
    throw new TypeError("suggestFollowups() requires a messages array.");
  }
  if (!messages.some((message) => message.role !== "system")) return { suggestion: "" };

  const request: LLMRequest = {
    model,
    messages: [...messages, followupInstructionMessage(instruction)],
    tools: [],
  };
  return runFollowupRequest(client, request, messages, options.signal);
}

/**
 * Turn raw model text into a suggestion a composer can show, or `""`.
 *
 * ANSI escapes and control characters are stripped first: a suggestion is drawn
 * by a terminal or a text field, and model text that carries an escape sequence
 * would be interpreted by whatever renders it. Only the first nonempty line is
 * used, because a model that ignored the one-line instruction should not turn
 * into a multi-line draft.
 */
export function cleanSuggestion(raw: string, conversation: readonly Message[]): string {
  const stripped = raw.replace(ANSI_PATTERN, "").replace(CONTROL_PATTERN, "");
  const firstLine =
    stripped
      .split(/\r\n|\r|\n/)
      .map((part) => part.replace(/\s+/g, " ").trim())
      .find((part) => part.length > 0) ?? "";

  let suggestion = firstLine
    .replace(/^(?:[-*•]|\d+[.)])\s+/, "")
    .replace(/^suggestion\s*:\s*/i, "")
    .trim();
  while (suggestion.length >= 2 && isWrapped(suggestion)) {
    suggestion = suggestion.slice(1, -1).trim();
  }
  if (suggestion.length === 0) return "";
  if (suggestion.toUpperCase() === NO_SUGGESTION) return "";
  if (suggestion.length > MAX_SUGGESTION_CHARS) {
    suggestion = suggestion.slice(0, MAX_SUGGESTION_CHARS).trimEnd();
  }
  if (suggestion.length === 0) return "";

  const lastUser = lastUserText(conversation);
  if (lastUser.length > 0 && suggestion === lastUser) return "";
  return suggestion;
}

const ANSI_PATTERN = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const CONTROL_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

function isWrapped(text: string): boolean {
  const first = text[0];
  const last = text[text.length - 1];
  return (
    (first === '"' && last === '"') ||
    (first === "'" && last === "'") ||
    (first === "`" && last === "`") ||
    (first === "“" && last === "”")
  );
}

function lastUserText(messages: readonly Message[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "user") {
      return textOfContent(message.content).replace(/\s+/g, " ").trim();
    }
  }
  return "";
}

function textOfContent(content: readonly ContentBlock[]): string {
  return content
    .filter((block): block is TextBlock => block.type === "text")
    .map((block) => block.text)
    .join("");
}
