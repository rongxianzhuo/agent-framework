/**
 * The contract between the `run_code` tool and the engine that executes code.
 *
 * A sandbox receives untrusted source text. Each call must run it in a fresh
 * isolated context with no ambient host objects, filesystem, network,
 * environment, timers or module loading. Capabilities the sandbox deliberately
 * exposes (for example host functions) are part of its contract and should be
 * described to the model. It must enforce the supplied limits even when the
 * script catches errors or schedules microtasks.
 */
export interface CodeSandbox {
  /**
   * Run `code` as the body of an async function.
   *
   * A script error, timeout, limit breach or a script that never settles is
   * reported in `error`. A failure of the sandbox itself may throw instead.
   */
  run(code: string, options: CodeSandboxRunOptions): Promise<CodeSandboxResult>;

  /**
   * Optional model-facing description of capabilities exposed to scripts.
   *
   * The `run_code` tool appends this text to its own description, so this is
   * where a sandbox documents host functions, their arguments and whether they
   * are asynchronous.
   */
  describe?(): string;
}

/** Per-run limits and cancellation supplied by the tool. */
export interface CodeSandboxRunOptions {
  /** Wall-clock limit for one execution, including waiting for its promise. */
  timeoutMs: number;
  /** Heap limit for the sandbox, in MiB (1024 * 1024 bytes). */
  memoryLimitMb: number;
  /** Maximum characters of stdout, and separately of stderr. */
  maxOutputChars: number;
  /** Maximum characters of the JSON encoding of the returned value. */
  maxResultChars: number;
  /** Aborts the run when the caller cancels. */
  signal?: AbortSignal;
}

/** What one sandbox run produced. */
export interface CodeSandboxResult {
  /** The script's return value after a JSON round trip. */
  result?: unknown;
  /** Captured `console.log`, `info`, `debug` and `dir` output. */
  stdout: string;
  /** Captured `console.warn` and `console.error` output. */
  stderr: string;
  /** Set when the script threw, rejected, timed out, exceeded a limit or never settled. */
  error?: string;
  /** Wall-clock execution time, in milliseconds. */
  durationMs: number;
}
