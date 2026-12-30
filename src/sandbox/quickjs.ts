import type {
  QuickJSContext,
  QuickJSDeferredPromise,
  QuickJSHandle,
  QuickJSWASMModule,
} from "quickjs-emscripten";
import type { CodeSandbox, CodeSandboxResult, CodeSandboxRunOptions } from "./types.js";

const ERROR_LIMIT_CHARS = 4_000;
const STACK_LIMIT_BYTES = 1024 * 1024;
const OUTPUT_TRUNCATION_MARKER = "\n[output truncated]";
const ERROR_TRUNCATION_MARKER = "\n[error truncated]";
const PRELUDE_FILENAME = "agent_framework_prelude.js";
const USER_FILENAME = "run_code.js";
const HOST_BRIDGE_NAME = "__agentFrameworkHostCall";
const IDENTIFIER_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const RESERVED_HOST_FUNCTION_NAMES = new Set(
  (
    "break case catch class const continue debugger default delete do else enum export extends false finally for " +
    "function if implements import in instanceof interface let new null package private protected public return " +
    "static super switch this throw true try typeof var void while with yield await console undefined NaN Infinity " +
    "globalThis eval arguments __proto__"
  ).split(" "),
);

let enginePromise: Promise<QuickJSWASMModule> | undefined;

/** A host function callable from sandboxed scripts. Arguments and results are JSON values. */
export type QuickJsHostFunction = (...args: never[]) => unknown;

/** A host function with a description shown to the model. */
export interface QuickJsHostFunctionDefinition {
  /** Appended to the run_code tool description so the model knows what the function does. */
  description?: string;
  /** The implementation. It may be asynchronous; scripts call it with await. */
  run: QuickJsHostFunction;
}

/** Host functions exposed to scripts, keyed by the global name scripts call. */
export type QuickJsHostFunctions = Record<string, QuickJsHostFunction | QuickJsHostFunctionDefinition>;

/** Configuration for the QuickJS sandbox. */
export interface QuickJsSandboxOptions {
  /**
   * Functions made callable from scripts as globals. They run on the host, with
   * the capabilities their closures have; only expose functions that validate
   * their arguments and return JSON-compatible data.
   */
  functions?: QuickJsHostFunctions;
}

interface ResolvedHostFunction {
  description?: string;
  run: QuickJsHostFunction;
}

interface PendingHostOperation {
  name: string;
  deferred: QuickJSDeferredPromise;
  abandoned: boolean;
}

/**
 * Create a sandbox backed by QuickJS compiled to WebAssembly.
 *
 * The WebAssembly module is loaded once on first use; every run gets its own
 * QuickJS runtime and context, so no globals survive between calls. Host
 * functions supplied in `options.functions` are the only host capabilities the
 * scripts can reach. QuickJS itself still exposes no Node or browser APIs.
 */
export function createQuickJsSandbox(options: QuickJsSandboxOptions = {}): CodeSandbox {
  const functions = resolveHostFunctions(options.functions);
  return {
    async run(code, runOptions) {
      runOptions.signal?.throwIfAborted();
      validateRunOptions(runOptions);
      const engine = await loadEngine();
      runOptions.signal?.throwIfAborted();
      const result = await execute(engine, code, runOptions, functions);
      runOptions.signal?.throwIfAborted();
      return result;
    },
    describe: () => describeHostFunctions(functions),
  };
}

async function loadEngine(): Promise<QuickJSWASMModule> {
  if (enginePromise === undefined) {
    enginePromise = import("quickjs-emscripten").then((module) => module.getQuickJS());
    void enginePromise.catch(() => {
      enginePromise = undefined;
    });
  }
  return enginePromise;
}

function resolveHostFunctions(input: QuickJsHostFunctions | undefined): Map<string, ResolvedHostFunction> {
  const functions = new Map<string, ResolvedHostFunction>();
  if (input === undefined) return functions;
  for (const [name, value] of Object.entries(input)) {
    if (
      !IDENTIFIER_PATTERN.test(name) ||
      RESERVED_HOST_FUNCTION_NAMES.has(name) ||
      name.startsWith("__agentFramework")
    ) {
      throw new Error(
        `Host function name "${name}" must be a valid, non-reserved JavaScript identifier ` +
          "and must not start with \"__agentFramework\".",
      );
    }
    if (typeof value === "function") {
      functions.set(name, { run: value });
      continue;
    }
    if (value === null || typeof value !== "object" || typeof value.run !== "function") {
      throw new Error(`Host function "${name}" must be a function or an object with a run function.`);
    }
    if (value.description !== undefined && typeof value.description !== "string") {
      throw new Error(`Host function "${name}" has a non-string description.`);
    }
    const resolved: ResolvedHostFunction = { run: value.run };
    if (value.description !== undefined) resolved.description = value.description;
    functions.set(name, resolved);
  }
  return functions;
}

function describeHostFunctions(functions: ReadonlyMap<string, ResolvedHostFunction>): string {
  if (functions.size === 0) return "";
  const lines = [
    "Host functions are available as globals. Arguments and results are JSON values; a function may return a Promise, so await it when you need its value.",
  ];
  for (const [name, definition] of functions) {
    const description = definition.description?.trim();
    lines.push(description === undefined || description === "" ? `- ${name}` : `- ${name}: ${description}`);
  }
  return lines.join("\n");
}

function validateRunOptions(options: CodeSandboxRunOptions): void {
  requirePositiveSafeInteger(options.timeoutMs, "timeoutMs");
  requirePositiveSafeInteger(options.memoryLimitMb, "memoryLimitMb");
  requirePositiveSafeInteger(options.maxOutputChars, "maxOutputChars");
  requirePositiveSafeInteger(options.maxResultChars, "maxResultChars");
  if (!Number.isSafeInteger(options.memoryLimitMb * 1024 * 1024)) {
    throw new Error("memoryLimitMb is too large.");
  }
}

function requirePositiveSafeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive safe integer.`);
  }
}

async function execute(
  engine: QuickJSWASMModule,
  code: string,
  options: CodeSandboxRunOptions,
  hostFunctions: ReadonlyMap<string, ResolvedHostFunction>,
): Promise<CodeSandboxResult> {
  const startedAt = performance.now();
  const runtime = engine.newRuntime();
  const deadline = startedAt + options.timeoutMs;
  let context: QuickJSContext | undefined;
  let helperOwner: QuickJSHandle | undefined;
  const helperHandles: QuickJSHandle[] = [];
  const pendingOperations = new Set<PendingHostOperation>();
  const activityWaiters: Array<() => void> = [];
  let timedOut = false;
  let active = true;

  const notifyActivity = (): void => {
    const current = activityWaiters.splice(0, activityWaiters.length);
    for (const resolve of current) resolve();
  };

  const waitForActivity = (timeoutMs: number): Promise<"activity" | "timeout" | "aborted"> =>
    new Promise((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (kind: "activity" | "timeout" | "aborted"): void => {
        if (done) return;
        done = true;
        if (timer !== undefined) clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        const index = activityWaiters.indexOf(onActivity);
        if (index !== -1) activityWaiters.splice(index, 1);
        resolve(kind);
      };
      const onActivity = (): void => finish("activity");
      const onAbort = (): void => finish("aborted");
      if (options.signal?.aborted) {
        finish("aborted");
        return;
      }
      activityWaiters.push(onActivity);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => finish("timeout"), timeoutMs);
    });

  const abandonPendingOperations = (): void => {
    active = false;
    for (const operation of pendingOperations) {
      operation.abandoned = true;
      try {
        operation.deferred.dispose();
      } catch {
        // The context may already be partly disposed; nothing else can be done.
      }
    }
    pendingOperations.clear();
  };

  try {
    runtime.setMemoryLimit(options.memoryLimitMb * 1024 * 1024);
    runtime.setMaxStackSize(STACK_LIMIT_BYTES);
    runtime.setInterruptHandler(() => {
      if (options.signal?.aborted) return true;
      if (performance.now() > deadline) {
        timedOut = true;
        return true;
      }
      return false;
    });

    const vm = runtime.newContext();
    context = vm;

    const settleHostOperation = (
      operation: PendingHostOperation,
      succeeded: boolean,
      valueOrError: unknown,
    ): void => {
      if (operation.abandoned || !active) return;
      let ok = succeeded;
      let value = valueOrError;
      if (ok) {
        try {
          const json = serializeHostResult(operation.name, value);
          const handle = vm.newString(json);
          try {
            operation.deferred.resolve(handle);
          } finally {
            handle.dispose();
          }
        } catch (error) {
          ok = false;
          value = error;
        }
      }
      if (!ok) {
        try {
          const handle = vm.newError(hostErrorInfo(value));
          try {
            operation.deferred.reject(handle);
          } finally {
            handle.dispose();
          }
        } catch {
          // The sandbox may already be shutting down.
        }
      }
      try {
        operation.deferred.dispose();
      } catch {
        // Already disposed.
      }
      pendingOperations.delete(operation);
      notifyActivity();
    };

    const callHostFunction = (name: string, args: unknown[]): QuickJSHandle => {
      const definition = hostFunctions.get(name);
      if (definition === undefined) {
        throw new Error(`Unknown host function "${name}".`);
      }
      const run = definition.run as (...args: unknown[]) => unknown;
      const result = run(...args);
      if (!isThenable(result)) return vm.newString(serializeHostResult(name, result));

      const deferred = vm.newPromise();
      const operation: PendingHostOperation = { name, deferred, abandoned: false };
      pendingOperations.add(operation);
      void Promise.resolve(result)
        .then(
          (value) => settleHostOperation(operation, true, value),
          (error) => settleHostOperation(operation, false, error),
        )
        .catch(() => {
          // Settling catches its own context errors; this is a last-resort guard.
        });
      return deferred.handle;
    };

    if (hostFunctions.size > 0) {
      const bridgeHandle = vm.newFunction(HOST_BRIDGE_NAME, (nameHandle, argsHandle) => {
        const name = vm.getString(nameHandle);
        let args: unknown;
        try {
          args = JSON.parse(vm.getString(argsHandle));
        } catch (error) {
          throw new TypeError(`Host function "${name}" received invalid arguments.`, { cause: error });
        }
        if (!Array.isArray(args)) {
          throw new TypeError(`Host function "${name}" expects a JSON array of arguments.`);
        }
        return callHostFunction(name, args);
      });
      vm.setProp(vm.global, HOST_BRIDGE_NAME, bridgeHandle);
      bridgeHandle.dispose();
    }

    const prelude = vm.evalCode(buildPrelude(options, [...hostFunctions.keys()]), PRELUDE_FILENAME);
    if (prelude.error) {
      const message = dumpError(vm, prelude.error);
      prelude.error.dispose();
      throw new Error(`The QuickJS sandbox could not initialize: ${message}`);
    }
    helperOwner = prelude.value;
    const resultFunction = requireFunction(vm, helperOwner, "result");
    helperHandles.push(resultFunction);
    const errorFunction = requireFunction(vm, helperOwner, "error");
    helperHandles.push(errorFunction);
    const failureFunction = requireFunction(vm, helperOwner, "failure");
    helperHandles.push(failureFunction);

    const elapsed = (): number => Math.max(0, Math.round(performance.now() - startedAt));
    const deadlinePassed = (): boolean => {
      if (timedOut) return true;
      if (performance.now() > deadline) {
        timedOut = true;
        return true;
      }
      return false;
    };

    const callHelper = (fn: QuickJSHandle, argument: QuickJSHandle): HelperCall => {
      const called = vm.callFunction(fn, vm.undefined, [argument]);
      if (called.error) {
        const message = dumpError(vm, called.error);
        called.error.dispose();
        return { error: message };
      }
      const value = called.value;
      try {
        return { text: vm.getString(value) };
      } catch (error) {
        return { error: describeError(error) };
      } finally {
        value.dispose();
      }
    };

    const toResult = (envelope: string): CodeSandboxResult =>
      parseEnvelope(envelope, elapsed());

    const failureResult = (message: string): CodeSandboxResult => {
      runtime.removeInterruptHandler();
      const argument = vm.newString(message);
      try {
        const called = callHelper(failureFunction, argument);
        if ("error" in called) {
          throw new Error(`The QuickJS sandbox could not report a failure: ${called.error}`);
        }
        return toResult(called.text);
      } finally {
        argument.dispose();
      }
    };

    const timeoutResult = (): CodeSandboxResult =>
      failureResult(`Execution timed out after ${options.timeoutMs}ms.`);

    const memoryResult = (): CodeSandboxResult => ({
      error: `The script exceeded the ${options.memoryLimitMb} MiB memory limit.`,
      stdout: "",
      stderr: "",
      durationMs: elapsed(),
    });

    const reportHelperFailure = (label: string, called: HelperCall): CodeSandboxResult => {
      if ("text" in called) return toResult(called.text);
      throw new Error(`The QuickJS sandbox could not report ${label}: ${called.error}`);
    };

    const reportError = (errorHandle: QuickJSHandle): CodeSandboxResult => {
      options.signal?.throwIfAborted();
      if (deadlinePassed()) return timeoutResult();
      const message = dumpError(vm, errorHandle);
      if (isOutOfMemory(message)) return memoryResult();
      const called = callHelper(errorFunction, errorHandle);
      options.signal?.throwIfAborted();
      if (deadlinePassed()) return timeoutResult();
      return reportHelperFailure("the script error", called);
    };

    const evaluation = vm.evalCode(buildUserSource(code), USER_FILENAME);
    if (evaluation.error) {
      const errorHandle = evaluation.error;
      try {
        return reportError(errorHandle);
      } finally {
        errorHandle.dispose();
      }
    }

    const promiseHandle = evaluation.value;
    try {
      let state = vm.getPromiseState(promiseHandle);
      while (state.type === "pending") {
        options.signal?.throwIfAborted();
        if (deadlinePassed()) return timeoutResult();

        const jobs = runtime.executePendingJobs();
        if (jobs.error) {
          const jobError = jobs.error;
          try {
            return reportError(jobError);
          } finally {
            jobs.dispose();
          }
        }
        jobs.dispose();
        state = vm.getPromiseState(promiseHandle);
        if (state.type !== "pending") break;

        if (pendingOperations.size === 0) {
          return failureResult(
            "The script did not settle. The sandbox has no timers or I/O, so a promise that depends on either can never resolve.",
          );
        }

        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          timedOut = true;
          return timeoutResult();
        }
        const waited = await waitForActivity(remaining);
        if (waited === "aborted") {
          options.signal?.throwIfAborted();
          throw new Error("The code run was cancelled.");
        }
        if (waited === "timeout") {
          timedOut = true;
          return timeoutResult();
        }
      }

      if (state.type === "fulfilled") {
        const valueHandle = state.value;
        try {
          options.signal?.throwIfAborted();
          if (deadlinePassed()) return timeoutResult();
          const called = callHelper(resultFunction, valueHandle);
          options.signal?.throwIfAborted();
          if (deadlinePassed()) return timeoutResult();
          return reportHelperFailure("the result", called);
        } finally {
          valueHandle.dispose();
        }
      }

      if (state.type === "rejected") {
        const errorHandle = state.error;
        try {
          return reportError(errorHandle);
        } finally {
          errorHandle.dispose();
        }
      }

      options.signal?.throwIfAborted();
      return failureResult(
        "The script did not settle. The sandbox has no timers or I/O, so a promise that depends on either can never resolve.",
      );
    } finally {
      promiseHandle.dispose();
    }
  } finally {
    abandonPendingOperations();
    for (const handle of helperHandles) handle.dispose();
    helperOwner?.dispose();
    try {
      context?.dispose();
    } finally {
      runtime.dispose();
    }
  }
}

type HelperCall = { text: string } | { error: string };

function requireFunction(context: QuickJSContext, owner: QuickJSHandle, name: string): QuickJSHandle {
  const handle = context.getProp(owner, name);
  if (context.typeof(handle) !== "function") {
    handle.dispose();
    throw new Error(`The QuickJS sandbox helper "${name}" is missing.`);
  }
  return handle;
}

function parseEnvelope(text: string, durationMs: number): CodeSandboxResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error("The QuickJS sandbox returned unreadable output.", { cause: error });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("The QuickJS sandbox returned unreadable output.");
  }
  const record = parsed as Record<string, unknown>;
  const stdout = typeof record["stdout"] === "string" ? record["stdout"] : "";
  const stderr = typeof record["stderr"] === "string" ? record["stderr"] : "";
  const error = record["error"];
  if (typeof error === "string") return { error, stdout, stderr, durationMs };
  return { result: record["result"], stdout, stderr, durationMs };
}

function dumpError(context: QuickJSContext, handle: QuickJSHandle): string {
  try {
    return describeError(context.dump(handle));
  } catch (error) {
    return describeError(error);
  }
}

function describeError(value: unknown): string {
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const name = typeof record["name"] === "string" ? record["name"] : "Error";
    const message = typeof record["message"] === "string" ? record["message"] : "";
    const stack = typeof record["stack"] === "string" ? record["stack"] : "";
    const header = message === "" ? name : `${name}: ${message}`;
    return stack === "" ? header : `${header}\n${stack}`;
  }
  if (typeof value === "string") return value;
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}

function isOutOfMemory(message: string): boolean {
  return /out of memory/i.test(message);
}

function hostErrorInfo(error: unknown): { name: string; message: string } {
  if (error instanceof Error) return { name: error.name === "" ? "Error" : error.name, message: error.message };
  if (error !== null && typeof error === "object") {
    const record = error as { name?: unknown; message?: unknown };
    if (typeof record.message === "string") {
      return {
        name: typeof record.name === "string" && record.name !== "" ? record.name : "Error",
        message: record.message,
      };
    }
  }
  if (typeof error === "string") return { name: "Error", message: error };
  try {
    return { name: "Error", message: String(error) };
  } catch {
    return { name: "Error", message: "[unprintable error]" };
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function serializeHostResult(name: string, value: unknown): string {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? "null" : json;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new TypeError(`Host function "${name}" returned a value that is not JSON-serializable: ${message}`);
  }
}

function buildUserSource(code: string): string {
  // The prefix adds no newline, so error stacks and line numbers inside `code`
  // match the source the model wrote.
  return `(async () => {${code}\n})()`;
}

function buildPrelude(options: CodeSandboxRunOptions, functionNames: readonly string[]): string {
  const hostFunctionSetup =
    functionNames.length === 0
      ? ""
      : `  const __hostCall = globalThis[${JSON.stringify(HOST_BRIDGE_NAME)}];
  delete globalThis[${JSON.stringify(HOST_BRIDGE_NAME)}];
  const __jsonParse = JSON.parse;
  const __promiseThen = Promise.prototype.then;
${functionNames
  .map(
    (name) => `  globalThis[${JSON.stringify(name)}] = (...args) => {
    const result = __hostCall(${JSON.stringify(name)}, __stringify(args));
    if (typeof result === 'object' && result !== null) {
      return __promiseThen.call(result, __jsonParse);
    }
    return __jsonParse(result);
  };`,
  )
  .join("\n")}
`;

  return `(() => {
  'use strict';
  const __outputLimit = ${options.maxOutputChars};
  const __resultLimit = ${options.maxResultChars};
  const __errorLimit = ${ERROR_LIMIT_CHARS};
  const __truncationMarker = ${JSON.stringify(OUTPUT_TRUNCATION_MARKER)};
  const __errorMarker = ${JSON.stringify(ERROR_TRUNCATION_MARKER)};
  const __stringify = JSON.stringify;
  const __state = { stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false };

${hostFunctionSetup}
  const __format = (value) => {
    if (typeof value === 'string') return value;
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'bigint') return String(value) + 'n';
    if (typeof value === 'symbol') return value.toString();
    if (typeof value === 'function') return '[Function ' + (value.name || 'anonymous') + ']';
    try {
      const json = __stringify(value);
      if (json !== undefined) return json;
    } catch (error) {}
    try { return String(value); } catch (error) { return '[unprintable]'; }
  };

  const __write = (field, args) => {
    if (__state[field + 'Truncated']) return;
    let line;
    try { line = args.map((arg) => __format(arg)).join(' ') + '\\n'; }
    catch (error) { line = '[unprintable]\\n'; }
    const current = __state[field];
    const remaining = __outputLimit - current.length;
    if (remaining <= 0) { __state[field + 'Truncated'] = true; return; }
    if (line.length <= remaining) { __state[field] = current + line; return; }
    __state[field] = current + line.slice(0, remaining);
    __state[field + 'Truncated'] = true;
  };

  globalThis.console = {
    log: (...args) => __write('stdout', args),
    info: (...args) => __write('stdout', args),
    debug: (...args) => __write('stdout', args),
    dir: (...args) => __write('stdout', args),
    warn: (...args) => __write('stderr', args),
    error: (...args) => __write('stderr', args),
  };

  const __stdoutJson = () => __stringify(__state.stdout + (__state.stdoutTruncated ? __truncationMarker : ''));
  const __stderrJson = () => __stringify(__state.stderr + (__state.stderrTruncated ? __truncationMarker : ''));
  const __envelope = (field, jsonValue) =>
    '{' + __stringify(field) + ':' + jsonValue + ',"stdout":' + __stdoutJson() + ',"stderr":' + __stderrJson() + '}';

  const __describeError = (error) => {
    try {
      if (error && typeof error === 'object') {
        const name = typeof error.name === 'string' ? error.name : 'Error';
        const message = typeof error.message === 'string' ? error.message : '';
        const stack = typeof error.stack === 'string' ? error.stack : '';
        const header = message ? name + ': ' + message : name;
        return stack ? header + '\\n' + stack : header;
      }
      if (typeof error === 'string') return error;
      const json = __stringify(error);
      return json === undefined ? String(error) : json;
    } catch (caught) { return '[unprintable error]'; }
  };

  const __briefError = (error) => {
    try {
      if (error && typeof error === 'object') {
        const name = typeof error.name === 'string' ? error.name : 'Error';
        const message = typeof error.message === 'string' ? error.message : '';
        return message ? name + ': ' + message : name;
      }
      return String(error);
    } catch (caught) { return '[unprintable error]'; }
  };

  const __text = (text) => {
    text = String(text);
    if (text.length > __errorLimit) text = text.slice(0, __errorLimit) + __errorMarker;
    return __stringify(text);
  };

  return {
    result: (value) => {
      let json;
      try {
        json = value === undefined ? 'null' : __stringify(value);
        if (json === undefined) json = 'null';
      } catch (error) {
        return __envelope('error', __text('The return value is not JSON-serializable: ' + __briefError(error)));
      }
      if (json.length > __resultLimit) {
        return __envelope('error', __text('The return value is too large: ' + json.length + ' characters (limit ' + __resultLimit + ').'));
      }
      return __envelope('result', json);
    },
    error: (error) => __envelope('error', __text(__describeError(error))),
    failure: (message) => __envelope('error', __text(message)),
  };
})()`;
}
