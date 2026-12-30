import type { ToolResult } from "../core/messages.js";
import type { CodeSandboxRunOptions } from "../sandbox/types.js";
import { defineTool, type ToolDefinition } from "../tools/definition.js";
import { jsonResult } from "../tools/results.js";
import type { RunCodeArgs, RunCodeToolOptions } from "./options.js";

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MEMORY_LIMIT_MB = 128;
const DEFAULT_MAX_CODE_CHARS = 100_000;
const DEFAULT_MAX_OUTPUT_CHARS = 32_000;
const DEFAULT_MAX_RESULT_CHARS = 32_000;
const ERROR_LIMIT_CHARS = 4_000;
const OUTPUT_TRUNCATION_MARKER = "\n[output truncated]";
const ERROR_TRUNCATION_MARKER = "\n[error truncated]";

interface RunCodeSuccessPayload {
  result: unknown;
  stdout: string;
  stderr: string;
  durationMs: number;
}

interface RunCodeErrorPayload {
  error: string;
  stdout: string;
  stderr: string;
  durationMs: number;
}

/**
 * Create an opt-in tool that runs JavaScript in a supplied sandbox.
 *
 * Limits are developer configuration, never model arguments. The tool itself
 * performs no I/O; `sandbox` is the only way code reaches an execution engine.
 */
export function createRunCodeTool(options: RunCodeToolOptions): ToolDefinition<RunCodeArgs> {
  if (typeof options?.sandbox?.run !== "function") {
    throw new Error("createRunCodeTool requires a sandbox with a run(code, options) method.");
  }
  const sandbox = options.sandbox;
  const timeoutMs = positiveInteger(options.timeoutMs, DEFAULT_TIMEOUT_MS, "timeoutMs");
  const memoryLimitMb = positiveInteger(options.memoryLimitMb, DEFAULT_MEMORY_LIMIT_MB, "memoryLimitMb");
  const maxCodeChars = positiveInteger(options.maxCodeChars, DEFAULT_MAX_CODE_CHARS, "maxCodeChars");
  const maxOutputChars = positiveInteger(options.maxOutputChars, DEFAULT_MAX_OUTPUT_CHARS, "maxOutputChars");
  const maxResultChars = positiveInteger(options.maxResultChars, DEFAULT_MAX_RESULT_CHARS, "maxResultChars");
  if (!Number.isSafeInteger(memoryLimitMb * 1024 * 1024)) {
    throw new Error("memoryLimitMb is too large.");
  }
  const capabilities = sandbox.describe?.().trim() ?? "";

  return defineTool<RunCodeArgs>({
    name: options.name ?? "run_code",
    description:
      "Run JavaScript in a fresh isolated sandbox. Supply only the body of an async function: " +
      "use return to produce the result, console.log/info/debug/dir for stdout, and console.warn/error for stderr. " +
      "Top-level await is allowed. The sandbox has standard JavaScript built-ins and console. Apart from the host " +
      "functions listed below, if any, it has no filesystem, network, process, timer, environment variable, require " +
      "or import access. State does not persist " +
      "between calls. The return value must be JSON-serializable (undefined becomes null). Successes return JSON " +
      "{ result, stdout, stderr, durationMs }; a script error or limit breach returns JSON with error plus any " +
      "captured output." +
      (capabilities === "" ? "" : `\n\n${capabilities}`) +
      `\n\nLimits: ${timeoutMs} ms, ${memoryLimitMb} MiB heap, ` +
      `${maxCodeChars} characters of code, ${maxOutputChars} characters per output stream, ` +
      `${maxResultChars} characters of JSON result.`,
    parameters: {
      type: "object",
      properties: {
        code: {
          type: "string",
          minLength: 1,
          maxLength: maxCodeChars,
          description: "JavaScript code as the body of an async function; do not wrap it in a function yourself.",
        },
      },
      required: ["code"],
      additionalProperties: false,
    },
    execute: async ({ code }, ctx) => {
      if (code.length > maxCodeChars) {
        throw new Error(`code must be at most ${maxCodeChars} characters.`);
      }
      const runOptions: CodeSandboxRunOptions = {
        timeoutMs,
        memoryLimitMb,
        maxOutputChars,
        maxResultChars,
      };
      if (ctx.signal !== undefined) runOptions.signal = ctx.signal;

      const outcome = await sandbox.run(code, runOptions);
      ctx.signal?.throwIfAborted();

      const stdout = capOutput(outcome.stdout, maxOutputChars);
      const stderr = capOutput(outcome.stderr, maxOutputChars);
      const durationMs = sanitizeDuration(outcome.durationMs);

      if (outcome.error !== undefined) {
        return errorResult({
          error: capError(outcome.error),
          stdout,
          stderr,
          durationMs,
        });
      }

      const result = outcome.result === undefined ? null : outcome.result;
      let serialized: string | undefined;
      try {
        serialized = JSON.stringify(result);
      } catch (error) {
        return errorResult({
          error: capError(`The return value is not JSON-serializable: ${describeError(error)}`),
          stdout,
          stderr,
          durationMs,
        });
      }
      if (serialized === undefined) serialized = "null";
      if (serialized.length > maxResultChars) {
        return errorResult({
          error: `The return value is too large: ${serialized.length} characters (limit ${maxResultChars}).`,
          stdout,
          stderr,
          durationMs,
        });
      }

      const payload: RunCodeSuccessPayload = { result, stdout, stderr, durationMs };
      return jsonResult(payload);
    },
  });
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new Error(`${name} must be a positive safe integer.`);
  }
  return resolved;
}

function sanitizeDuration(value: number): number {
  return Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
}

function capOutput(text: string, limit: number): string {
  if (text.length <= limit) return text;
  if (text.length <= limit + OUTPUT_TRUNCATION_MARKER.length && text.endsWith(OUTPUT_TRUNCATION_MARKER)) {
    return text;
  }
  return text.slice(0, limit) + OUTPUT_TRUNCATION_MARKER;
}

function capError(text: string): string {
  return text.length <= ERROR_LIMIT_CHARS ? text : text.slice(0, ERROR_LIMIT_CHARS) + ERROR_TRUNCATION_MARKER;
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function errorResult(payload: RunCodeErrorPayload): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    details: payload,
    isError: true,
  };
}
