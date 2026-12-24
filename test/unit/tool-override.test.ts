import { describe, expect, it, vi } from "vitest";
import {
  Agent,
  defineTool,
  textResult,
  type AgentEvent,
  type CompleteToolOverridePolicy,
  type Message,
} from "../../src/index.js";
import { fauxClient } from "../../src/faux.js";

const searchDefinition = (execute: () => ReturnType<typeof textResult>) => defineTool<{ query?: string }>({
  name: "web_search",
  description: "Search the web.",
  parameters: {
    type: "object",
    properties: { query: { type: "string" } },
    additionalProperties: false,
  },
  execute,
});

const toolResult = (messages: readonly Message[], toolCallId: string) =>
  messages.find(message => message.role === "toolResult" && message.toolCallId === toolCallId);

describe("Agent tool overrides", () => {
  it("skips the tool and returns the configured text without changing the tool list", async () => {
    const execute = vi.fn(() => textResult("live result"));
    const webSearch = searchDefinition(execute);
    const client = fauxClient({ turns: [
      { toolCalls: [{ id: "c1", name: "web_search", args: { query: "news" } }] },
      { text: "fallback answer" },
    ] });
    const agent = new Agent({ system: "test prompt", client, model: "test", tools: [webSearch] });
    const events: AgentEvent[] = [];

    agent.setToolOverride("web_search", "web_search is temporarily unavailable.");
    const result = await agent.run("search", { onEvent: event => { events.push(event); } });

    expect(result.stopReason).toBe("completed");
    expect(execute).not.toHaveBeenCalled();
    expect(client.requests[0]?.tools).toEqual([{
      name: "web_search",
      description: "Search the web.",
      parameters: webSearch.parameters,
    }]);
    expect(toolResult(client.requests[1]!.messages, "c1")).toMatchObject({
      role: "toolResult",
      toolCallId: "c1",
      toolName: "web_search",
      isError: false,
      content: [{ type: "text", text: "web_search is temporarily unavailable." }],
    });
    expect(events.find(event => event.type === "tool_end")).toMatchObject({
      type: "tool_end",
      toolName: "web_search",
      durationMs: 0,
      result: { isError: false },
    });
  });

  it("clears one overridden tool and restores its real execution", async () => {
    const execute = vi.fn(() => textResult("live result"));
    const webSearch = searchDefinition(execute);
    const client = fauxClient({ turns: [
      { toolCalls: [{ id: "c1", name: "web_search", args: {} }] },
      { text: "first answer" },
      { toolCalls: [{ id: "c2", name: "web_search", args: {} }] },
      { text: "second answer" },
    ] });
    const agent = new Agent({ system: "test prompt", client, model: "test", tools: [webSearch] });

    agent.setToolOverride("web_search", "stub result");
    await agent.run("first");
    agent.clearToolOverride("web_search");
    agent.clearToolOverride("web_search");
    await agent.run("second");

    expect(execute).toHaveBeenCalledTimes(1);
    expect(toolResult(agent.messages, "c1")?.content).toEqual([{ type: "text", text: "stub result" }]);
    expect(toolResult(agent.messages, "c2")?.content).toEqual([{ type: "text", text: "live result" }]);
  });

  it("supports overriding several tools and clearing all of them", async () => {
    const firstExecute = vi.fn(() => textResult("first live"));
    const secondExecute = vi.fn(() => textResult("second live"));
    const first = defineTool({ name: "first", description: "First.", parameters: { type: "object" }, execute: firstExecute });
    const second = defineTool({ name: "second", description: "Second.", parameters: { type: "object" }, execute: secondExecute });
    const client = fauxClient({ turns: [
      { toolCalls: [{ id: "a", name: "first", args: {} }, { id: "b", name: "second", args: {} }] },
      { text: "first answer" },
      { toolCalls: [{ id: "c", name: "first", args: {} }] },
      { text: "second answer" },
    ] });
    const agent = new Agent({ system: "test prompt", client, model: "test", tools: [first, second] });

    agent.setToolOverride("first", "first stub");
    agent.setToolOverride("second", "second stub");
    await agent.run("first");
    agent.clearToolOverrides();
    await agent.run("second");

    expect(firstExecute).toHaveBeenCalledTimes(1);
    expect(secondExecute).not.toHaveBeenCalled();
    expect(toolResult(agent.messages, "a")?.content).toEqual([{ type: "text", text: "first stub" }]);
    expect(toolResult(agent.messages, "b")?.content).toEqual([{ type: "text", text: "second stub" }]);
    expect(toolResult(agent.messages, "c")?.content).toEqual([{ type: "text", text: "first live" }]);
  });

  it("overrides all configured tools with one reply and supports per-tool clearing", async () => {
    const firstExecute = vi.fn(() => textResult("first live"));
    const secondExecute = vi.fn(() => textResult("second live"));
    const first = defineTool({ name: "first", description: "First.", parameters: { type: "object" }, execute: firstExecute });
    const second = defineTool({ name: "second", description: "Second.", parameters: { type: "object" }, execute: secondExecute });
    const client = fauxClient({ turns: [
      { toolCalls: [{ id: "a", name: "first", args: {} }, { id: "b", name: "second", args: {} }] },
      { text: "first answer" },
      { toolCalls: [{ id: "c", name: "first", args: {} }, { id: "d", name: "second", args: {} }] },
      { text: "second answer" },
    ] });
    const agent = new Agent({ system: "test prompt", client, model: "test", tools: [first, second] });

    agent.setToolOverride("first", "specific first");
    agent.setToolOverrideForAll("all blocked");
    await agent.run("first");
    expect(firstExecute).not.toHaveBeenCalled();
    expect(secondExecute).not.toHaveBeenCalled();
    expect(toolResult(agent.messages, "a")?.content).toEqual([{ type: "text", text: "all blocked" }]);
    expect(toolResult(agent.messages, "b")?.content).toEqual([{ type: "text", text: "all blocked" }]);

    agent.clearToolOverride("first");
    await agent.run("second");
    expect(firstExecute).toHaveBeenCalledTimes(1);
    expect(secondExecute).not.toHaveBeenCalled();
    expect(toolResult(agent.messages, "c")?.content).toEqual([{ type: "text", text: "first live" }]);
    expect(toolResult(agent.messages, "d")?.content).toEqual([{ type: "text", text: "all blocked" }]);
    expect(() => agent.setToolOverrideForAll(42 as never)).toThrow("reply text string");
  });

  it("applies a new override to later tool calls in the same run", async () => {
    let agent!: Agent;
    const first = defineTool({
      name: "first",
      description: "First.",
      parameters: { type: "object" },
      execute: () => {
        agent.setToolOverride("second", "blocked mid-run");
        return textResult("first result");
      },
    });
    const secondExecute = vi.fn(() => textResult("second live"));
    const second = defineTool({
      name: "second",
      description: "Second.",
      parameters: { type: "object" },
      execute: secondExecute,
    });
    const client = fauxClient({ turns: [
      { toolCalls: [{ id: "a", name: "first", args: {} }, { id: "b", name: "second", args: {} }] },
      { text: "done" },
    ] });
    agent = new Agent({ system: "test prompt", client, model: "test", tools: [first, second], parallelTools: false });

    const result = await agent.run("go");

    expect(result.stopReason).toBe("completed");
    expect(secondExecute).not.toHaveBeenCalled();
    expect(toolResult(client.requests[1]!.messages, "b")?.content).toEqual([
      { type: "text", text: "blocked mid-run" },
    ]);
  });

  it("honors overrides in complete() without inheriting parent hooks", async () => {
    const execute = vi.fn(() => textResult("live result"));
    const webSearch = searchDefinition(execute);
    const client = fauxClient({ turns: [
      { toolCalls: [{ id: "c1", name: "web_search", args: {} }] },
      { text: "done" },
    ] });
    let parentHooks = 0;
    let parentEvents = 0;
    const agent = new Agent({
      system: "test prompt",
      client,
      model: "test",
      tools: [webSearch],
      hooks: { onToolCall: () => { parentHooks += 1; return undefined; } },
      onEvent: () => { parentEvents += 1; },
    });

    agent.setToolOverride("web_search", "complete stub");
    const result = await agent.complete([
      { role: "system", content: [{ type: "text", text: "test prompt" }] },
      { role: "user", content: [{ type: "text", text: "search" }] },
    ]);

    expect(result.stopReason).toBe("completed");
    expect(execute).not.toHaveBeenCalled();
    expect(parentHooks).toBe(0);
    expect(parentEvents).toBe(0);
    expect(toolResult(result.messages, "c1")?.content).toEqual([{ type: "text", text: "complete stub" }]);
  });

  it("allows all tools in complete() when toolOverride is allow", async () => {
    const execute = vi.fn(() => textResult("live result"));
    const webSearch = searchDefinition(execute);
    const client = fauxClient({ turns: [
      { toolCalls: [{ id: "c1", name: "web_search", args: {} }] },
      { text: "done" },
    ] });
    const agent = new Agent({ system: "test prompt", client, model: "test", tools: [webSearch] });
    agent.setToolOverride("web_search", "stub");

    const result = await agent.complete([
      { role: "system", content: [{ type: "text", text: "test prompt" }] },
      { role: "user", content: [{ type: "text", text: "search" }] },
    ], { toolOverride: "allow" });

    expect(result.stopReason).toBe("completed");
    expect(execute).toHaveBeenCalledTimes(1);
    expect(toolResult(result.messages, "c1")).toMatchObject({
      isError: false,
      content: [{ type: "text", text: "live result" }],
    });
  });

  it("denies all tools in complete() with default or custom denial text", async () => {
    const cases: [CompleteToolOverridePolicy, string][] = [
      ["deny", "Tool calls are not allowed in this completion."],
      [{ deny: "custom denial" }, "custom denial"],
    ];

    for (const [toolOverride, expected] of cases) {
      const execute = vi.fn(() => textResult("live result"));
      const webSearch = searchDefinition(execute);
      const client = fauxClient({ turns: [
        { toolCalls: [{ id: "c1", name: "web_search", args: {} }] },
        { text: "done" },
      ] });
      const agent = new Agent({ system: "test prompt", client, model: "test", tools: [webSearch] });
      agent.setToolOverride("web_search", "stub");

      const result = await agent.complete([
        { role: "system", content: [{ type: "text", text: "test prompt" }] },
        { role: "user", content: [{ type: "text", text: "search" }] },
      ], { toolOverride });

      expect(result.stopReason).toBe("completed");
      expect(execute).not.toHaveBeenCalled();
      expect(toolResult(result.messages, "c1")).toMatchObject({
        isError: true,
        content: [{ type: "text", text: expected }],
      });
    }
  });

  it("rejects an invalid complete() toolOverride policy", async () => {
    const webSearch = searchDefinition(() => textResult("live result"));
    const agent = new Agent({
      system: "test prompt",
      client: fauxClient({ turns: [] }),
      model: "test",
      tools: [webSearch],
    });

    await expect(agent.complete([
      { role: "system", content: [{ type: "text", text: "test prompt" }] },
      { role: "user", content: [{ type: "text", text: "search" }] },
    ], { toolOverride: "invalid" as never })).rejects.toThrow(
      'toolOverride must be "allow", "inherit", "deny", or { deny: string }.',
    );
  });

  it("lets onToolResult hooks rewrite an override while skipping user onToolCall hooks", async () => {
    const calls: string[] = [];
    const execute = vi.fn(() => textResult("live result"));
    const webSearch = searchDefinition(execute);
    const client = fauxClient({ turns: [
      { toolCalls: [{ id: "c1", name: "web_search", args: {} }] },
      { text: "done" },
    ] });
    const agent = new Agent({
      system: "test prompt",
      client,
      model: "test",
      tools: [webSearch],
      hooks: {
        onToolCall: () => { calls.push("onToolCall"); return undefined; },
        onToolResult: ({ result }) => {
          calls.push("onToolResult");
          return { ...result, content: [{ type: "text", text: "rewritten override" }] };
        },
      },
    });

    agent.setToolOverride("web_search", "stub");
    await agent.run("search");

    expect(execute).not.toHaveBeenCalled();
    expect(calls).toEqual(["onToolResult"]);
    expect(toolResult(client.requests[1]!.messages, "c1")?.content).toEqual([
      { type: "text", text: "rewritten override" },
    ]);
  });

  it("validates overrides and keeps them across reset until cleared", async () => {
    const execute = vi.fn(() => textResult("live result"));
    const webSearch = searchDefinition(execute);
    const client = fauxClient({ turns: [
      { toolCalls: [{ id: "c1", name: "web_search", args: {} }] },
      { text: "first answer" },
      { toolCalls: [{ id: "c2", name: "web_search", args: {} }] },
      { text: "second answer" },
    ] });
    const agent = new Agent({ system: "test prompt", client, model: "test", tools: [webSearch] });

    expect(() => agent.setToolOverride("missing", "stub")).toThrow(
      'Unknown tool "missing". Available: web_search.',
    );
    expect(() => agent.setToolOverride("web_search", 42 as never)).toThrow("reply text string");

    agent.setToolOverride("web_search", "stub");
    agent.reset();
    await agent.run("first");
    expect(execute).not.toHaveBeenCalled();

    agent.clearToolOverrides();
    agent.reset();
    await agent.run("second");
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
