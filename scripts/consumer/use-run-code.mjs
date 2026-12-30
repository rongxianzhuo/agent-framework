// The optional run_code tool, consumed by package name from an installed tarball.
import assert from "node:assert/strict";
import { executeTool } from "agent-framework";
import { createQuickJsSandbox, createRunCodeTool } from "agent-framework/run-code";

const tool = createRunCodeTool({ sandbox: createQuickJsSandbox(), timeoutMs: 500 });
const ctx = { callId: "run", turn: 1 };

const result = await executeTool(tool, {
  id: "run",
  name: "run_code",
  args: { code: `console.log("hi"); return { answer: 6 * 7 };` },
}, ctx);
assert.equal(result.message.isError, false);
const payload = JSON.parse(result.message.content[0].text);
assert.equal(payload.result.answer, 42);
assert.equal(payload.stdout, "hi\n");

const timedOut = await executeTool(tool, {
  id: "loop",
  name: "run_code",
  args: { code: `console.log("before"); while (true) {}` },
}, { callId: "loop", turn: 2 });
assert.equal(timedOut.message.isError, true);
const failure = JSON.parse(timedOut.message.content[0].text);
assert.match(failure.error, /timed out/);
assert.equal(failure.stdout, "before\n");

const hostSandbox = createQuickJsSandbox({
  functions: {
    delayedSum: {
      description: "Return the sum of two numbers after a short asynchronous delay.",
      run: async (a, b) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return a + b;
      },
    },
  },
});
const hostTool = createRunCodeTool({ sandbox: hostSandbox, timeoutMs: 500 });
assert.match(hostTool.description, /delayedSum/);
const hostResult = await executeTool(hostTool, {
  id: "host",
  name: "run_code",
  args: { code: `return await delayedSum(2, 3);` },
}, { callId: "host", turn: 3 });
assert.equal(hostResult.message.isError, false);
const hostPayload = JSON.parse(hostResult.message.content[0].text);
assert.equal(hostPayload.result, 5);

console.log("  run_code consumer: passed");
