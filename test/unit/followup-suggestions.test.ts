import { describe, expect, it } from "vitest";
import { Agent, defineTool, type LLMRequest, type Message, type Usage } from "../../src/index.js";
import { suggestFollowups } from "../../src/followup.js";
import { fauxClient } from "../../src/faux.js";

const prompt = "You are a coding agent.";

const readFileTool = defineTool({
  name: "read_file",
  description: "Read a file.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
  execute: () => ({ content: [] }),
});

function system(text: string): Message {
  return { role: "system", content: [{ type: "text", text }] };
}

function user(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}

function assistant(
  text: string,
  toolCalls: { id: string; name: string; args?: unknown }[] = [],
): Message {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    toolCalls: toolCalls.map((call) => ({ id: call.id, name: call.name, args: call.args ?? {} })),
    stopReason: toolCalls.length > 0 ? "toolUse" : "stop",
  };
}

function textOf(message: Message | undefined): string {
  if (message === undefined) return "";
  return message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
}

function lastMessage(request: LLMRequest | undefined): Message | undefined {
  return request?.messages.at(-1);
}

describe("suggestFollowups", () => {
  it("sends the conversation and the instruction, then cleans the reply", async () => {
    const client = fauxClient({ turns: [{ text: "  \"Show me the tests.\"  " }] });
    const messages = [system(prompt), user("Run the build."), assistant("The build passed.")];

    const result = await suggestFollowups({ client, model: "cheap", messages });

    expect(result.suggestion).toBe("Show me the tests.");
    expect(result.error).toBeUndefined();
    const request = client.requests[0]!;
    expect(request.model).toBe("cheap");
    expect(request.tools).toEqual([]);
    expect(request.messages.slice(0, -1)).toEqual(messages);
    expect(request.messages[3]?.role).toBe("user");
    expect(textOf(lastMessage(request))).toContain("Predict the next message the user would type");
    expect(textOf(lastMessage(request))).toContain("Do not call any tools");
    expect(result.usage?.outputTokens).toBeGreaterThan(0);
  });

  it("returns an empty suggestion for NONE, blank output, and a repeat of the last user message", async () => {
    const client = fauxClient({
      turns: [{ text: "NONE" }, { text: "none" }, { text: "   \n  " }, { text: "Run the build." }],
      onExhausted: "error",
    });
    const messages = [user("Run the build."), assistant("The build passed.")];

    for (let index = 0; index < 4; index += 1) {
      const result = await suggestFollowups({ client, model: "cheap", messages });
      expect(result.suggestion).toBe("");
    }
  });

  it("strips ANSI escapes and control characters and keeps the first line", async () => {
    const client = fauxClient({
      turns: [{ text: "\u001b[31mRun the tests\u001b[0m\u0007\nThen commit the change." }],
    });
    const result = await suggestFollowups({ client, model: "cheap", messages: [user("hi")] });
    expect(result.suggestion).toBe("Run the tests");
  });

  it("caps the suggestion at 120 characters", async () => {
    const client = fauxClient({ turns: [{ text: "x".repeat(200) }] });
    const result = await suggestFollowups({ client, model: "cheap", messages: [user("hi")] });
    expect(result.suggestion).toHaveLength(120);
  });

  it("returns a provider failure as data with an empty suggestion", async () => {
    const client = fauxClient({ turns: [{ error: { kind: "overloaded", message: "busy" } }] });
    const result = await suggestFollowups({ client, model: "cheap", messages: [user("hi")] });
    expect(result.suggestion).toBe("");
    expect(result.error?.kind).toBe("overloaded");
    expect(result.usage).toBeUndefined();
  });

  it("sends no request when already aborted and drops a stream aborted mid-flight", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const idle = fauxClient({ turns: [{ text: "next" }] });
    expect(await suggestFollowups({ client: idle, model: "cheap", messages: [user("hi")], signal: preAborted.signal }))
      .toEqual({ suggestion: "" });
    expect(idle.requests).toHaveLength(0);

    const slow = fauxClient({ turns: [{ text: "a long reply", chunkSize: 1, chunkDelayMs: 10 }] });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 25);
    const result = await suggestFollowups({
      client: slow,
      model: "cheap",
      messages: [user("hi")],
      signal: controller.signal,
    });
    expect(result.suggestion).toBe("");
  });

  it("validates its options", async () => {
    const client = fauxClient({ turns: [{ text: "x" }] });
    const messages = [user("hi")];
    await expect(suggestFollowups({ client: undefined as never, model: "m", messages })).rejects.toThrow(/client/);
    await expect(suggestFollowups({ client, model: "  ", messages })).rejects.toThrow(/model/);
    await expect(suggestFollowups({ client, model: "m", instruction: "  ", messages })).rejects.toThrow(/instruction/);
  });

  it("returns an empty suggestion when there is nothing to predict from", async () => {
    const client = fauxClient({ turns: [{ text: "next" }] });
    const result = await suggestFollowups({ client, model: "cheap", messages: [system(prompt)] });
    expect(result).toEqual({ suggestion: "" });
    expect(client.requests).toHaveLength(0);
  });

  it("uses a custom instruction in place of the default", async () => {
    const client = fauxClient({ turns: [{ text: "next" }] });
    await suggestFollowups({ client, model: "cheap", messages: [user("hi")], instruction: "Say the next thing." });
    expect(textOf(lastMessage(client.requests[0]))).toBe("Say the next thing.");
  });
});

describe("Agent.suggestFollowup", () => {
  it("returns empty before a completed run, after a failed or cancelled run, and after a reset", async () => {
    const client = fauxClient({
      turns: [{ text: "first" }, { error: { kind: "provider", message: "down" } }, { text: "never" }],
      onExhausted: "error",
    });
    const agent = new Agent({ system: prompt, client, model: "test" });

    expect((await agent.suggestFollowup()).suggestion).toBe("");
    expect(client.requests).toHaveLength(0);

    await agent.run("hello");
    const failed = await agent.run("again");
    expect(failed.stopReason).toBe("error");
    const afterFailed = client.requests.length;
    expect((await agent.suggestFollowup()).suggestion).toBe("");
    expect(client.requests).toHaveLength(afterFailed);

    const cancelled = new AbortController();
    cancelled.abort();
    expect((await agent.run("third", { signal: cancelled.signal })).stopReason).toBe("aborted");
    const afterCancelled = client.requests.length;
    expect((await agent.suggestFollowup()).suggestion).toBe("");
    expect(client.requests).toHaveLength(afterCancelled);

    const freshClient = fauxClient({ turns: [{ text: "hello there" }] });
    const fresh = new Agent({
      system: prompt,
      client: freshClient,
      model: "test",
    });
    await fresh.run("hello");
    fresh.reset();
    const afterRun = freshClient.requests.length;
    expect((await fresh.suggestFollowup()).suggestion).toBe("");
    expect(freshClient.requests).toHaveLength(afterRun);
  });

  it("reuses the agent's transcript, tools and model as a prompt-cache prefix", async () => {
    const client = fauxClient({ turns: [{ text: "Answer." }, { text: "Summarize this." }] });
    const agent = new Agent({
      system: prompt,
      client,
      model: "test",
      temperature: 0.2,
      maxOutputTokens: 256,
      reasoningEffort: "low",
      providerOptions: { seed: 7 },
      tools: [readFileTool],
    });

    const run = await agent.run("What happened?");
    expect(run.stopReason).toBe("completed");
    const beforeMessages = JSON.stringify(agent.messages);
    const beforeLastRequest = JSON.stringify(agent.lastRequest);
    const beforeRequests = client.requests.length;

    const result = await agent.suggestFollowup();
    expect(result.suggestion).toBe("Summarize this.");

    const suggestionRequest = client.requests[beforeRequests]!;
    const sent = suggestionRequest.messages;
    expect(sent.slice(0, -1)).toEqual(agent.messages);
    expect(textOf(lastMessage(suggestionRequest))).toContain("Predict the next message");
    expect(suggestionRequest.tools.map((tool) => tool.name)).toEqual(["read_file"]);
    expect(suggestionRequest.model).toBe("test");
    expect(suggestionRequest.providerOptions).toEqual({ seed: 7 });
    expect(suggestionRequest.temperature).toBeUndefined();
    expect(suggestionRequest.maxOutputTokens).toBeUndefined();
    expect(suggestionRequest.reasoningEffort).toBeUndefined();
    expect(result.usage).toBeDefined();

    expect(JSON.stringify(agent.messages)).toBe(beforeMessages);
    expect(JSON.stringify(agent.lastRequest)).toBe(beforeLastRequest);
  });

  it("uses a custom instruction", async () => {
    const client = fauxClient({ turns: [{ text: "Hello." }, { text: "Next." }] });
    const agent = new Agent({ system: prompt, client, model: "test" });
    await agent.run("hi");
    await agent.suggestFollowup({ instruction: "Say the next thing." });
    expect(textOf(lastMessage(client.requests[1]))).toBe("Say the next thing.");
  });

  it("returns empty without a request while a run is in flight or the signal is aborted", async () => {
    const client = fauxClient({ turns: [{ text: "slow", delayMs: 30 }, { text: "next" }] });
    const agent = new Agent({
      system: prompt,
      client,
      model: "test",
    });

    const running = agent.run("hello");
    expect((await agent.suggestFollowup()).suggestion).toBe("");
    await running;
    const afterRun = client.requests.length;

    const aborted = new AbortController();
    aborted.abort();
    expect((await agent.suggestFollowup({ signal: aborted.signal })).suggestion).toBe("");
    expect(client.requests).toHaveLength(afterRun);
  });

  it("reports a suggestion request failure without changing agent state", async () => {
    const client = fauxClient({
      turns: [{ text: "Hello." }, { error: { kind: "rateLimit", message: "slow down" } }],
    });
    const agent = new Agent({
      system: prompt,
      client,
      model: "test",
    });
    await agent.run("hi");
    const before = JSON.stringify(agent.messages);

    const result = await agent.suggestFollowup();
    expect(result.suggestion).toBe("");
    expect(result.error?.kind).toBe("rateLimit");
    expect(JSON.stringify(agent.messages)).toBe(before);
  });

  it("validates instruction", async () => {
    const agent = new Agent({ system: prompt, client: fauxClient({ turns: [] }), model: "test" });
    await expect(agent.suggestFollowup({ instruction: "  " })).rejects.toThrow(/instruction/);
    await expect(agent.suggestFollowup({ instruction: 7 as never })).rejects.toThrow(/instruction/);
  });

  it("returns usage for the suggestion request alone", async () => {
    const mainUsage: Usage = {
      inputTokens: 11,
      outputTokens: 22,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 33,
    };
    const client = fauxClient({
      turns: [
        { text: "Hello.", usage: mainUsage },
        {
          text: "Next question.",
          usage: {
            inputTokens: 5,
            outputTokens: 6,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 11,
          },
        },
      ],
    });
    const agent = new Agent({
      system: prompt,
      client,
      model: "test",
    });
    await agent.run("hi");
    const result = await agent.suggestFollowup();
    expect(result.usage).toEqual({
      inputTokens: 5,
      outputTokens: 6,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 11,
    });
    expect(agent.lastRequest?.usage).toEqual(mainUsage);
  });
});
