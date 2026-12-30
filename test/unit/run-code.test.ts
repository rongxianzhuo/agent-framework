import { describe, expect, it, vi } from "vitest";
import { executeTool, type ToolContext, type ToolResult } from "../../src/index.js";
import {
  createQuickJsSandbox,
  createRunCodeTool,
  type CodeSandbox,
  type CodeSandboxResult,
  type CodeSandboxRunOptions,
} from "../../src/run-code.js";

const sandbox = createQuickJsSandbox();
const tool = createRunCodeTool({ sandbox });
const ctx: ToolContext = { callId: "test", turn: 1 };

interface SuccessPayload {
  result: unknown;
  stdout: string;
  stderr: string;
  durationMs: number;
}

interface ErrorPayload {
  error: string;
  stdout: string;
  stderr: string;
  durationMs: number;
}

function textOf(result: ToolResult): string {
  const block = result.content[0];
  if (block === undefined || block.type !== "text") throw new Error("Expected a text tool result.");
  return block.text;
}

function successPayload(result: ToolResult): SuccessPayload {
  return JSON.parse(textOf(result)) as SuccessPayload;
}

function errorPayload(result: ToolResult): ErrorPayload {
  return JSON.parse(textOf(result)) as ErrorPayload;
}

describe("run_code tool", () => {
  it("runs code and captures stdout, stderr and the result", async () => {
    const result = await tool.execute({
      code: `console.log("hello", { a: 1 });
console.warn("careful");
return { sum: 1 + 2 };`,
    }, ctx);
    expect(result.isError).toBeUndefined();
    const payload = successPayload(result);
    expect(payload.result).toEqual({ sum: 3 });
    expect(payload.stdout).toBe('hello {"a":1}\n');
    expect(payload.stderr).toBe("careful\n");
    expect(payload.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("maps every console method to the right stream", async () => {
    const payload = successPayload(await tool.execute({
      code: `console.log("log"); console.info("info"); console.debug("debug"); console.dir("dir");
console.warn("warn"); console.error("error"); return true;`,
    }, ctx));
    expect(payload.stdout).toBe("log\ninfo\ndebug\ndir\n");
    expect(payload.stderr).toBe("warn\nerror\n");
    expect(payload.result).toBe(true);
  });

  it("runs async function bodies with top-level await", async () => {
    const payload = successPayload(await tool.execute({
      code: `const n = await Promise.resolve(7); return n * 2;`,
    }, ctx));
    expect(payload.result).toBe(14);
  });

  it("turns a thrown error into a failed result that keeps prior output", async () => {
    const result = await tool.execute({
      code: `console.log("before");
throw new Error("boom");`,
    }, ctx);
    expect(result.isError).toBe(true);
    const payload = errorPayload(result);
    expect(payload.error).toContain("Error: boom");
    expect(payload.error).toContain("run_code.js:2");
    expect(payload.stdout).toBe("before\n");
    expect(payload.stderr).toBe("");
  });

  it("reports syntax errors with their line number", async () => {
    const result = await tool.execute({ code: "const x = ;" }, ctx);
    expect(result.isError).toBe(true);
    const payload = errorPayload(result);
    expect(payload.error).toContain("SyntaxError");
    expect(payload.error).toContain("run_code.js:1");
  });

  it("maps an absent return value to null", async () => {
    const payload = successPayload(await tool.execute({ code: `console.log("nothing");` }, ctx));
    expect(payload.result).toBeNull();
    expect(payload.stdout).toBe("nothing\n");
  });

  it.each([
    ["circular", `const a = {}; a.self = a; return a;`, "circular"],
    ["BigInt", `return 123n;`, "BigInt"],
  ])("rejects a %s return value", async (_name, code, expected) => {
    const result = await tool.execute({ code }, ctx);
    expect(result.isError).toBe(true);
    const payload = errorPayload(result);
    expect(payload.error).toContain("not JSON-serializable");
    expect(payload.error).toContain(expected);
  });

  it("enforces the configured result size", async () => {
    const limited = createRunCodeTool({ sandbox, maxResultChars: 20 });
    const result = await limited.execute({ code: `return "x".repeat(100);` }, ctx);
    expect(result.isError).toBe(true);
    expect(errorPayload(result).error).toContain("too large");
  });

  it("truncates each output stream independently", async () => {
    const limited = createRunCodeTool({ sandbox, maxOutputChars: 20 });
    const result = await limited.execute({
      code: `console.log("x".repeat(100)); console.error("e".repeat(100)); return 1;`,
    }, ctx);
    const payload = successPayload(result);
    expect(payload.result).toBe(1);
    expect(payload.stdout.endsWith("\n[output truncated]")).toBe(true);
    expect(payload.stderr.endsWith("\n[output truncated]")).toBe(true);
    expect(payload.stdout.length).toBeLessThanOrEqual(20 + "\n[output truncated]".length);
    expect(payload.stderr.length).toBeLessThanOrEqual(20 + "\n[output truncated]".length);
  });

  it("times out and keeps output printed before the loop", async () => {
    const limited = createRunCodeTool({ sandbox, timeoutMs: 50 });
    const result = await limited.execute({
      code: `console.log("before"); while (true) {}`,
    }, ctx);
    expect(result.isError).toBe(true);
    const payload = errorPayload(result);
    expect(payload.error).toContain("timed out after 50ms");
    expect(payload.stdout).toBe("before\n");
  });

  it("does not let a script catch its way past the timeout", async () => {
    const limited = createRunCodeTool({ sandbox, timeoutMs: 50 });
    const result = await limited.execute({
      code: `let caught = 0; while (true) { try { while (true) {} } catch (error) { caught++; } } return caught;`,
    }, ctx);
    expect(result.isError).toBe(true);
    expect(errorPayload(result).error).toContain("timed out");
  }, 10_000);

  it("reports a promise that never settles", async () => {
    const result = await tool.execute({
      code: `console.log("before"); await new Promise(() => {}); return 1;`,
    }, ctx);
    expect(result.isError).toBe(true);
    expect(errorPayload(result).error).toContain("did not settle");
  });

  it("enforces the configured memory limit", async () => {
    const limited = createRunCodeTool({ sandbox, memoryLimitMb: 4, timeoutMs: 2_000 });
    const result = await limited.execute({
      code: `return "x".repeat(20 * 1024 * 1024);`,
    }, ctx);
    expect(result.isError).toBe(true);
    expect(errorPayload(result).error).toMatch(/memory limit/);
  });

  it("exposes no Node or browser capabilities", async () => {
    const payload = successPayload(await tool.execute({
      code: `let imported = "loaded";
try { await import("node:fs"); } catch (error) { imported = "blocked"; }
return {
  process: typeof process,
  require: typeof require,
  module: typeof module,
  fetch: typeof fetch,
  setTimeout: typeof setTimeout,
  Buffer: typeof Buffer,
  global: typeof global,
  imported,
  internalGlobals: Object.getOwnPropertyNames(globalThis).filter((name) => name.startsWith("__agentFramework")).length,
};`,
    }, ctx));
    expect(payload.result).toEqual({
      process: "undefined",
      require: "undefined",
      module: "undefined",
      fetch: "undefined",
      setTimeout: "undefined",
      Buffer: "undefined",
      global: "undefined",
      imported: "blocked",
      internalGlobals: 0,
    });
  });

  it("honors an already-aborted signal before running code", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(sandbox.run("return 1", {
      timeoutMs: 50,
      memoryLimitMb: 4,
      maxOutputChars: 10,
      maxResultChars: 10,
      signal: controller.signal,
    })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("starts each call with fresh globals", async () => {
    await tool.execute({ code: `globalThis.leaked = 1; return globalThis.leaked;` }, ctx);
    const payload = successPayload(await tool.execute({
      code: `return typeof globalThis.leaked;`,
    }, ctx));
    expect(payload.result).toBe("undefined");
  });

  it("keeps concurrent calls isolated", async () => {
    const [first, second] = await Promise.all([
      tool.execute({ code: `globalThis.value = "a"; await Promise.resolve(); return globalThis.value;` }, ctx),
      tool.execute({ code: `globalThis.value = "b"; await Promise.resolve(); return globalThis.value;` }, ctx),
    ]);
    expect(successPayload(first).result).toBe("a");
    expect(successPayload(second).result).toBe("b");
  });
});

describe("run_code host functions", () => {
  it("calls synchronous host functions and returns their JSON value", async () => {
    const functions = createQuickJsSandbox({
      functions: {
        add: (a: number, b: number) => a + b,
        echo: (value: unknown) => value,
      },
    });
    const functionsTool = createRunCodeTool({ sandbox: functions });
    const sum = successPayload(await functionsTool.execute({ code: `return add(2, 3);` }, ctx));
    expect(sum.result).toBe(5);
    const echoed = successPayload(await functionsTool.execute({
      code: `return echo({ nested: [1, 2], ok: true });`,
    }, ctx));
    expect(echoed.result).toEqual({ nested: [1, 2], ok: true });
  });

  it("awaits asynchronous host functions", async () => {
    const functions = createQuickJsSandbox({
      functions: {
        delayedAdd: async (a: number, b: number): Promise<number> => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return a + b;
        },
      },
    });
    const functionsTool = createRunCodeTool({ sandbox: functions });
    const payload = successPayload(await functionsTool.execute({
      code: `return await delayedAdd(4, 5);`,
    }, ctx));
    expect(payload.result).toBe(9);
  });

  it("keeps concurrent runs separate while host promises are pending", async () => {
    const functions = createQuickJsSandbox({
      functions: {
        delayed: async (value: string): Promise<string> => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return value;
        },
      },
    });
    const functionsTool = createRunCodeTool({ sandbox: functions });
    const [first, second] = await Promise.all([
      functionsTool.execute({ code: `globalThis.value = "first"; await delayed("first"); return globalThis.value;` }, ctx),
      functionsTool.execute({ code: `globalThis.value = "second"; await delayed("second"); return globalThis.value;` }, ctx),
    ]);
    expect(successPayload(first).result).toBe("first");
    expect(successPayload(second).result).toBe("second");
  });

  it("supports several pending host promises at once", async () => {
    const functions = createQuickJsSandbox({
      functions: {
        delayed: async (value: number): Promise<number> => {
          await new Promise((resolve) => setTimeout(resolve, 5));
          return value;
        },
      },
    });
    const functionsTool = createRunCodeTool({ sandbox: functions });
    const payload = successPayload(await functionsTool.execute({
      code: `const values = await Promise.all([delayed(1), delayed(2), delayed(3)]); return values;`,
    }, ctx));
    expect(payload.result).toEqual([1, 2, 3]);
  });

  it.each([
    ["synchronous", `try { failSync(); } catch (error) { return error.message; }`, "sync boom"],
    ["asynchronous", `try { await failAsync(); } catch (error) { return error.message; }`, "async boom"],
  ])("turns a %s host error into a catchable script error", async (_kind, code, message) => {
    const functions = createQuickJsSandbox({
      functions: {
        failSync: (): never => {
          throw new Error("sync boom");
        },
        failAsync: async (): Promise<never> => {
          await Promise.resolve();
          throw new Error("async boom");
        },
      },
    });
    const functionsTool = createRunCodeTool({ sandbox: functions });
    const payload = successPayload(await functionsTool.execute({ code }, ctx));
    expect(payload.result).toBe(message);
  });

  it("rejects a synchronous host result that is not JSON-serializable", async () => {
    const sandbox = createQuickJsSandbox({ functions: { bad: () => 1n } });
    const functionsTool = createRunCodeTool({ sandbox });
    const result = await functionsTool.execute({ code: `return await bad();` }, ctx);
    expect(result.isError).toBe(true);
    expect(errorPayload(result).error).toContain("not JSON-serializable");
  });

  it("rejects an asynchronous host result that is not JSON-serializable", async () => {
    const sandbox = createQuickJsSandbox({ functions: { badAsync: async () => 1n } });
    const functionsTool = createRunCodeTool({ sandbox });
    const result = await functionsTool.execute({ code: `return await badAsync();` }, ctx);
    expect(result.isError).toBe(true);
    expect(errorPayload(result).error).toContain("not JSON-serializable");
  });

  it("reports an uncaught asynchronous host failure", async () => {
    const functions = createQuickJsSandbox({
      functions: {
        failAsync: async (): Promise<never> => {
          await Promise.resolve();
          throw new Error("async boom");
        },
      },
    });
    const functionsTool = createRunCodeTool({ sandbox: functions });
    const result = await functionsTool.execute({ code: `await failAsync();` }, ctx);
    expect(result.isError).toBe(true);
    expect(errorPayload(result).error).toContain("async boom");
  });

  it("does not wait for a host promise the script did not await", async () => {
    let release: (value: number) => void = () => {};
    const gate = new Promise<number>((resolve) => {
      release = resolve;
    });
    const functions = createQuickJsSandbox({ functions: { gate: () => gate } });
    const functionsTool = createRunCodeTool({ sandbox: functions, timeoutMs: 500 });
    const result = await functionsTool.execute({ code: `gate(); return "done";` }, ctx);
    expect(successPayload(result).result).toBe("done");
    release(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it("times out while waiting for a host promise and keeps prior output", async () => {
    const functions = createQuickJsSandbox({
      functions: {
        never: () => new Promise<never>(() => {}),
      },
    });
    const functionsTool = createRunCodeTool({ sandbox: functions, timeoutMs: 50 });
    const result = await functionsTool.execute({
      code: `console.log("before"); await never(); return 1;`,
    }, ctx);
    expect(result.isError).toBe(true);
    const payload = errorPayload(result);
    expect(payload.error).toContain("timed out after 50ms");
    expect(payload.stdout).toBe("before\n");
  });

  it("aborts while waiting for a host promise", async () => {
    const functions = createQuickJsSandbox({
      functions: {
        never: () => new Promise<never>(() => {}),
      },
    });
    const controller = new AbortController();
    const running = functions.run(`await never(); return 1;`, {
      timeoutMs: 1_000,
      memoryLimitMb: 8,
      maxOutputChars: 100,
      maxResultChars: 100,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 20);
    await expect(running).rejects.toMatchObject({ name: "AbortError" });
  });

  it("survives a host promise that resolves after the timeout", async () => {
    let resolveLate: (value: string) => void = () => {};
    const late = new Promise<string>((resolve) => {
      resolveLate = resolve;
    });
    const functions = createQuickJsSandbox({
      functions: { late: () => late },
    });
    const functionsTool = createRunCodeTool({ sandbox: functions, timeoutMs: 30 });
    const timedOut = await functionsTool.execute({ code: `await late(); return 1;` }, ctx);
    expect(timedOut.isError).toBe(true);
    resolveLate("done");
    await new Promise((resolve) => setTimeout(resolve, 0));
    const after = await functionsTool.execute({ code: `return 2;` }, ctx);
    expect(successPayload(after).result).toBe(2);
  });

  it("documents host functions to the model and hides the bridge", async () => {
    const functions = createQuickJsSandbox({
      functions: {
        lookupPrice: {
          description: "Return the unit price in cents for a SKU.",
          run: async (sku: unknown): Promise<number | null> => (sku === "A-123" ? 4_200 : null),
        },
        noDescription: () => true,
      },
    });
    const functionsTool = createRunCodeTool({ sandbox: functions });
    expect(functionsTool.description).toContain("Host functions");
    expect(functionsTool.description).toContain("lookupPrice");
    expect(functionsTool.description).toContain("Return the unit price in cents for a SKU.");
    expect(functionsTool.description).toContain("noDescription");
    const payload = successPayload(await functionsTool.execute({
      code: `return { price: await lookupPrice("A-123"), bridge: typeof globalThis.__agentFrameworkHostCall, hidden: typeof __hostCall };`,
    }, ctx));
    expect(payload.result).toEqual({ price: 4_200, bridge: "undefined", hidden: "undefined" });
  });

  it("includes sandbox capabilities in the tool description", () => {
    const fake: CodeSandbox = {
      run: async () => ({ result: null, stdout: "", stderr: "", durationMs: 0 }),
      describe: () => "Host functions: foo()",
    };
    expect(createRunCodeTool({ sandbox: fake }).description).toContain("Host functions: foo()");
  });

  it("validates host function names at creation", () => {
    expect(() => createQuickJsSandbox({ functions: { "has space": () => 1 } })).toThrow(/identifier/);
    expect(() => createQuickJsSandbox({ functions: { console: () => 1 } })).toThrow(/identifier/);
    expect(() => createQuickJsSandbox({ functions: { class: () => 1 } })).toThrow(/identifier/);
    expect(() => createQuickJsSandbox({ functions: { __agentFrameworkThing: () => 1 } })).toThrow(/__agentFramework/);
  });
});

describe("run_code configuration", () => {
  it("passes the default limits to the sandbox", async () => {
    const run = vi.fn(async (_code: string, _options: CodeSandboxRunOptions): Promise<CodeSandboxResult> => ({
      result: 1,
      stdout: "",
      stderr: "",
      durationMs: 1,
    }));
    const custom = createRunCodeTool({ sandbox: { run } });
    await custom.execute({ code: "return 1" }, ctx);
    expect(run).toHaveBeenCalledWith("return 1", {
      timeoutMs: 10_000,
      memoryLimitMb: 128,
      maxOutputChars: 32_000,
      maxResultChars: 32_000,
    });
  });

  it("passes developer-owned limits and the caller signal to the sandbox", async () => {
    const run = vi.fn(async (_code: string, _options: CodeSandboxRunOptions): Promise<CodeSandboxResult> => ({
      result: 1,
      stdout: "",
      stderr: "",
      durationMs: 1,
    }));
    const controller = new AbortController();
    const custom = createRunCodeTool({
      sandbox: { run },
      timeoutMs: 123,
      memoryLimitMb: 16,
      maxCodeChars: 50,
      maxOutputChars: 10,
      maxResultChars: 200,
    });
    await custom.execute({ code: "return 1" }, { ...ctx, signal: controller.signal });
    expect(run).toHaveBeenCalledWith("return 1", {
      timeoutMs: 123,
      memoryLimitMb: 16,
      maxOutputChars: 10,
      maxResultChars: 200,
      signal: controller.signal,
    });
  });

  it("surfaces a sandbox error as a failed tool result", async () => {
    const fake: CodeSandbox = {
      run: async () => ({ error: "boom", stdout: "out", stderr: "err", durationMs: 2 }),
    };
    const result = await createRunCodeTool({ sandbox: fake }).execute({ code: "return 1" }, ctx);
    expect(result.isError).toBe(true);
    expect(errorPayload(result)).toEqual({ error: "boom", stdout: "out", stderr: "err", durationMs: 2 });
  });

  it("caps output and result from a sandbox that ignores its limits", async () => {
    const noisy: CodeSandbox = {
      run: async () => ({
        result: "ok",
        stdout: "x".repeat(100),
        stderr: "e".repeat(100),
        durationMs: 1,
      }),
    };
    const limited = createRunCodeTool({ sandbox: noisy, maxOutputChars: 10, maxResultChars: 10 });
    const output = await limited.execute({ code: "return 1" }, ctx);
    expect(output.isError).toBeUndefined();
    const payload = successPayload(output);
    expect(payload.stdout).toBe("x".repeat(10) + "\n[output truncated]");
    expect(payload.stderr).toBe("e".repeat(10) + "\n[output truncated]");

    const oversized: CodeSandbox = {
      run: async () => ({ result: "x".repeat(100), stdout: "", stderr: "", durationMs: 1 }),
    };
    const rejected = await createRunCodeTool({ sandbox: oversized, maxResultChars: 10 })
      .execute({ code: "return 1" }, ctx);
    expect(rejected.isError).toBe(true);
    expect(errorPayload(rejected).error).toContain("too large");
  });

  it("propagates a thrown sandbox failure through the tool executor", async () => {
    const fake: CodeSandbox = {
      run: async () => {
        throw new Error("engine down");
      },
    };
    const custom = createRunCodeTool({ sandbox: fake });
    const execution = await executeTool(custom, { id: "c1", name: "run_code", args: { code: "return 1" } }, ctx);
    expect(execution.message.isError).toBe(true);
    expect(execution.message.content).toEqual([
      { type: "text", text: expect.stringContaining("engine down") },
    ]);
  });

  it("rejects code over the schema limit before the sandbox runs", async () => {
    const run = vi.fn(async (): Promise<CodeSandboxResult> => ({
      result: null,
      stdout: "",
      stderr: "",
      durationMs: 0,
    }));
    const custom = createRunCodeTool({ sandbox: { run }, maxCodeChars: 5 });
    const execution = await executeTool(custom, {
      id: "c1",
      name: "run_code",
      args: { code: "123456" },
    }, ctx);
    expect(execution.error?.kind).toBe("invalidToolCall");
    expect(execution.message.content[0]).toMatchObject({ text: expect.stringContaining("at most 5") });
    expect(run).not.toHaveBeenCalled();
    await expect(custom.execute({ code: "123456" }, ctx)).rejects.toThrow(/at most 5/);
  });

  it("validates the sandbox and each limit at creation", () => {
    expect(() => createRunCodeTool({} as never)).toThrow(/requires a sandbox/);
    expect(() => createRunCodeTool({ sandbox: {} } as never)).toThrow(/requires a sandbox/);
    expect(() => createRunCodeTool({ sandbox, timeoutMs: 0 })).toThrow(/timeoutMs/);
    expect(() => createRunCodeTool({ sandbox, memoryLimitMb: 0 })).toThrow(/memoryLimitMb/);
    expect(() => createRunCodeTool({ sandbox, maxCodeChars: 0 })).toThrow(/maxCodeChars/);
    expect(() => createRunCodeTool({ sandbox, maxOutputChars: 0 })).toThrow(/maxOutputChars/);
    expect(() => createRunCodeTool({ sandbox, maxResultChars: 0 })).toThrow(/maxResultChars/);
    expect(() => createRunCodeTool({ sandbox, memoryLimitMb: Number.MAX_SAFE_INTEGER })).toThrow(/too large/);
  });

  it("defaults the name to run_code and allows an override", () => {
    expect(createRunCodeTool({ sandbox }).name).toBe("run_code");
    expect(createRunCodeTool({ sandbox, name: "js" }).name).toBe("js");
  });
});
