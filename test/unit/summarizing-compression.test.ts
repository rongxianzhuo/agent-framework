import { describe, expect, it } from "vitest";
import {
  Agent,
  createSummarizingCompression,
  type CompressionReport,
  type Message,
  type Usage,
} from "../../src/index.js";
import { fauxClient } from "../../src/faux.js";

const usage = (inputTokens: number, outputTokens = 10): Usage => ({
  inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: inputTokens + outputTokens,
});

const prompt = "You are a coding agent.";
const system: Message = { role: "system", content: [{ type: "text", text: prompt }] };

function user(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}

function assistant(text: string): Message {
  return { role: "assistant", content: [{ type: "text", text }], toolCalls: [], stopReason: "stop" };
}

function summaryClient(text = "The user asked for a refactor; it is finished.") {
  return fauxClient({ turns: [{ text }], onExhausted: "repeatLast" });
}

const context = (messages: Message[], usageValue?: Usage) => ({
  messages,
  usage: usageValue,
  turn: 1,
  signal: undefined,
});

describe("createSummarizingCompression", () => {
  it("declines below the threshold", () => {
    const strategy = createSummarizingCompression({ client: summaryClient(), model: "summary-model", threshold: 1_000 });
    expect(strategy.shouldCompress(context([system, user("a"), assistant("b")], usage(500)))).toBe(false);
  });

  it("declines when the provider reported no usage", () => {
    const strategy = createSummarizingCompression({ client: summaryClient(), model: "summary-model", threshold: 1_000 });
    expect(strategy.shouldCompress(context([system, user("a"), assistant("b")]))).toBe(false);
  });

  it("counts input and output tokens together against the threshold", () => {
    const strategy = createSummarizingCompression({ client: summaryClient(), model: "summary-model", threshold: 1_000, keepRecentMessages: 2 });
    const transcript = [system, user("a"), assistant("b"), user("c"), assistant("d"), user("e")];
    expect(strategy.shouldCompress(context(transcript, usage(950, 60)))).toBe(true);
  });

  it("declines when the transcript is already short enough to keep", () => {
    const strategy = createSummarizingCompression({ client: summaryClient(), model: "summary-model", threshold: 10, keepRecentMessages: 4 });
    const short = [system, user("a"), assistant("b"), user("c")];
    expect(strategy.shouldCompress(context(short, usage(5_000)))).toBe(false);
  });

  it("places the summary after the system prompt and keeps the recent messages", async () => {
    const messages = [system, user("goal"), assistant("step one"), user("next"), assistant("step two"), user("latest")];
    const strategy = createSummarizingCompression({ client: summaryClient(), model: "summary-model", threshold: 10, keepRecentMessages: 3 });
    const result = await strategy.compress(context(messages, usage(5_000)));

    expect(result[0]).toEqual(system);
    expect(result[1]?.role).toBe("user");
    const text = result[1]?.content[0];
    expect(text?.type === "text" && text.text).toContain("[Earlier conversation summary]");
    expect(result.slice(2)).toEqual(messages.slice(3));
  });

  it("never drops the system prompt", async () => {
    const strategy = createSummarizingCompression({ client: summaryClient(), model: "summary-model", threshold: 10, keepRecentMessages: 1 });
    const result = await strategy.compress(context([system, user("a"), assistant("b"), user("c")], usage(5_000)));
    expect(result[0]).toEqual(system);
  });

  it("moves the cut back so a kept tool result keeps its call", async () => {
    const messages: Message[] = [
      system,
      user("goal"),
      { role: "assistant", content: [], toolCalls: [{ id: "c1", name: "read", args: {} }], stopReason: "toolUse" },
      { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "output" }], isError: false },
      assistant("done"),
      user("next"),
    ];
    const strategy = createSummarizingCompression({ client: summaryClient(), model: "summary-model", threshold: 10, keepRecentMessages: 3 });
    const result = await strategy.compress(context(messages, usage(5_000)));

    expect(result[0]).toEqual(system);
    expect(result[1]).toMatchObject({ role: "user" });
    expect(result.slice(2)).toEqual(messages.slice(2));
    const callKept = result.some((m) => m.role === "assistant" && m.toolCalls.length > 0);
    expect(callKept).toBe(true);
  });

  it("sends the system prompt, the dropped messages unchanged, and one instruction", async () => {
    const client = summaryClient();
    const dropped: Message[] = [
      user("goal"),
      { role: "assistant", content: [], toolCalls: [{ id: "c1", name: "read", args: { path: "a" } }], stopReason: "toolUse" },
      { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "output" }], isError: false },
    ];
    const messages: Message[] = [system, ...dropped, assistant("done"), user("after")];
    const strategy = createSummarizingCompression({ client, model: "summary-model", threshold: 10, keepRecentMessages: 2 });
    await strategy.compress(context(messages, usage(5_000)));

    const sent = client.requests[0]?.messages ?? [];
    expect(sent[0]).toEqual(system);
    expect(sent.slice(1, 1 + dropped.length)).toEqual(dropped);
    expect(sent).toHaveLength(dropped.length + 2);
    const instruction = sent.at(-1);
    expect(instruction?.role).toBe("user");
    expect(instruction?.content[0]?.type === "text" && instruction.content[0].text).toContain("Summarize the conversation above");
    expect(client.requests[0]?.tools).toEqual([]);
  });

  it("sends the agent's system prompt unchanged", async () => {
    const client = summaryClient();
    const custom: Message = { role: "system", content: [{ type: "text", text: "Answer in French." }] };
    const strategy = createSummarizingCompression({ client, model: "summary-model", threshold: 10, keepRecentMessages: 1 });
    await strategy.compress(context([custom, user("a"), assistant("b"), user("c")], usage(5_000)));
    expect(client.requests[0]?.messages[0]).toEqual(custom);
  });

  it("forwards images and reasoning blocks as they are", async () => {
    const client = summaryClient();
    const image: Message = { role: "user", content: [{ type: "image", mimeType: "image/png", data: "AAAA" }] };
    const reasoning: Message = {
      role: "assistant", content: [{ type: "thinking", text: "private reasoning" }], toolCalls: [], stopReason: "stop",
    };
    const strategy = createSummarizingCompression({ client, model: "summary-model", threshold: 10, keepRecentMessages: 1 });
    await strategy.compress(context([system, image, reasoning, user("after")], usage(5_000)));

    const sent = client.requests[0]?.messages ?? [];
    expect(sent[0]).toEqual(system);
    expect(sent[1]).toEqual(image);
    expect(sent[2]).toEqual(reasoning);
  });

  it("uses the configured model for the summary, not the request model", async () => {
    const client = summaryClient();
    const strategy = createSummarizingCompression({ client, model: "cheap", threshold: 10, keepRecentMessages: 1 });
    await strategy.compress(context([system, user("a"), assistant("b"), user("c")], usage(5_000)));
    expect(client.requests[0]?.model).toBe("cheap");
  });

  it("sends the default instruction when none is configured", async () => {
    const client = summaryClient();
    const strategy = createSummarizingCompression({ client, model: "summary-model", threshold: 10, keepRecentMessages: 1 });
    await strategy.compress(context([system, user("a"), assistant("b"), user("c")], usage(5_000)));
    const instruction = client.requests[0]?.messages.at(-1);
    const text = instruction?.content[0]?.type === "text" ? instruction.content[0].text : "";
    expect(text).toContain("Summarize the conversation above");
    expect(text).toContain("has ended");
  });

  it("sends a configured instruction instead of the default", async () => {
    const client = summaryClient();
    const custom = "Summarise in three bullets, newest first.";
    const strategy = createSummarizingCompression({
      client, model: "summary-model", threshold: 10, keepRecentMessages: 1, summaryInstruction: custom,
    });
    const messages = [system, user("a"), assistant("b"), user("c")];
    const compressed = await strategy.compress(context(messages, usage(5_000)));

    const sent = client.requests[0]?.messages ?? [];
    const instruction = sent.at(-1);
    expect(instruction?.role).toBe("user");
    expect(instruction?.content[0]).toEqual({ type: "text", text: custom });
    expect(JSON.stringify(sent)).not.toContain("Summarize the conversation above");
    expect(compressed).toHaveLength(3);
  });

  it("trims a configured instruction and keeps the rest of the request unchanged", async () => {
    const client = summaryClient();
    const strategy = createSummarizingCompression({
      client, model: "summary-model", threshold: 10, keepRecentMessages: 1, summaryInstruction: "  Custom rule.  ",
    });
    const dropped = [user("a"), assistant("b")];
    const messages = [system, ...dropped, user("c")];
    await strategy.compress(context(messages, usage(5_000)));

    const sent = client.requests[0]?.messages ?? [];
    expect(sent[0]).toEqual(system);
    expect(sent.slice(1, 1 + dropped.length)).toEqual(dropped);
    expect(sent.at(-1)?.content[0]).toEqual({ type: "text", text: "Custom rule." });
    expect(client.requests[0]?.tools).toEqual([]);
  });

  it("rejects an empty configured instruction at creation time", () => {
    const client = summaryClient();
    expect(() => createSummarizingCompression({
      client, model: "summary-model", threshold: 10, summaryInstruction: "   ",
    })).toThrow("summaryInstruction must not be empty");
    expect(() => createSummarizingCompression({
      client, model: "summary-model", threshold: 10, summaryInstruction: "",
    })).toThrow("summaryInstruction must not be empty");
  });

  it("leaves history untouched when the summary request fails", async () => {
    const client = fauxClient({ turns: [{ error: { kind: "network", message: "offline" } }], onExhausted: "repeatLast" });
    const messages = [system, user("a"), assistant("b"), user("c")];
    const strategy = createSummarizingCompression({ client, model: "summary-model", threshold: 10, keepRecentMessages: 1 });
    expect(await strategy.compress(context(messages, usage(5_000)))).toEqual(messages);
  });

  it("leaves history untouched when the model answers with an error stop reason", async () => {
    const client = fauxClient({ turns: [{ text: "boom", stopReason: "error" }], onExhausted: "repeatLast" });
    const messages = [system, user("a"), assistant("b"), user("c")];
    const strategy = createSummarizingCompression({ client, model: "summary-model", threshold: 10, keepRecentMessages: 1 });
    expect(await strategy.compress(context(messages, usage(5_000)))).toEqual(messages);
  });

  it("leaves history untouched when the summary is empty", async () => {
    const client = summaryClient("   ");
    const messages = [system, user("a"), assistant("b"), user("c")];
    const strategy = createSummarizingCompression({ client, model: "summary-model", threshold: 10, keepRecentMessages: 1 });
    expect(await strategy.compress(context(messages, usage(5_000)))).toEqual(messages);
  });

  it("reports a successful compression with what it replaced", async () => {
    const reports: CompressionReport[] = [];
    const strategy = createSummarizingCompression({
      client: summaryClient("the summary"), model: "summary-model", threshold: 10, keepRecentMessages: 1,
      onCompress: report => { reports.push(report); },
    });
    await strategy.compress(context([system, user("a"), assistant("b"), user("c")], usage(5_000)));
    expect(reports).toEqual([{ summary: "the summary", droppedMessages: 2, keptMessages: 1 }]);
  });

  it("does not report a compression when nothing could be dropped", async () => {
    const reports: CompressionReport[] = [];
    const strategy = createSummarizingCompression({
      client: summaryClient(), model: "summary-model", threshold: 10, keepRecentMessages: 4,
      onCompress: report => { reports.push(report); },
    });
    await strategy.compress(context([system, user("a")], usage(5_000)));
    expect(reports).toEqual([]);
  });

  it.each([
    ["a failed request", () => fauxClient({ turns: [{ error: { kind: "network" as const, message: "offline" } }], onExhausted: "repeatLast" })],
    ["an error stop reason", () => fauxClient({ turns: [{ text: "boom", stopReason: "error" as const }], onExhausted: "repeatLast" })],
    ["an empty summary", () => summaryClient("   ")],
  ])("reports %s through onError", async (_label, build) => {
    const errors: Error[] = [];
    const messages = [system, user("a"), assistant("b"), user("c")];
    const strategy = createSummarizingCompression({
      client: build(), model: "summary-model", threshold: 10, keepRecentMessages: 1,
      onError: error => { errors.push(error); },
    });
    expect(await strategy.compress(context(messages, usage(5_000)))).toEqual(messages);
    expect(errors).toHaveLength(1);
  });

  it("does not report an error when no compression was attempted", async () => {
    const errors: Error[] = [];
    const strategy = createSummarizingCompression({
      client: summaryClient(), model: "summary-model", threshold: 10, keepRecentMessages: 4,
      onError: error => { errors.push(error); },
    });
    await strategy.compress(context([system, user("a")], usage(5_000)));
    expect(errors).toEqual([]);
  });

  it("keeps the outcome when a callback throws", async () => {
    const client = summaryClient("the summary");
    const messages = [system, user("a"), assistant("b"), user("c")];
    const strategy = createSummarizingCompression({
      client, model: "summary-model", threshold: 10, keepRecentMessages: 1,
      onCompress: () => { throw new Error("logger failed"); },
    });
    const compressed = await strategy.compress(context(messages, usage(5_000)));
    expect(compressed).not.toEqual(messages);
    expect(JSON.stringify(compressed)).toContain("the summary");

    const failing = createSummarizingCompression({
      client: fauxClient({ turns: [{ error: { kind: "network" as const, message: "offline" } }], onExhausted: "repeatLast" }),
      model: "summary-model", threshold: 10, keepRecentMessages: 1,
      onError: () => { throw new Error("logger failed"); },
    });
    expect(await failing.compress(context(messages, usage(5_000)))).toEqual(messages);
  });

  it("rejects a non-function callback at creation time", () => {
    const client = summaryClient();
    // @ts-expect-error onCompress must be a function
    expect(() => createSummarizingCompression({ client, model: "m", threshold: 10, onCompress: "log" })).toThrow("onCompress must be a function");
    // @ts-expect-error onError must be a function
    expect(() => createSummarizingCompression({ client, model: "m", threshold: 10, onError: "log" })).toThrow("onError must be a function");
  });

  it("rejects invalid configuration at creation time", () => {
    const client = summaryClient();
    expect(() => createSummarizingCompression({ client, model: "summary-model", threshold: 0 })).toThrow("threshold must be a positive");
    expect(() => createSummarizingCompression({ client, model: "summary-model", threshold: Number.NaN })).toThrow("threshold must be a positive");
    expect(() => createSummarizingCompression({ client, model: "summary-model", threshold: 10, keepRecentMessages: 0 })).toThrow("keepRecentMessages must be a positive");
    expect(() => createSummarizingCompression({ client, model: "summary-model", threshold: 10, keepRecentMessages: 1.5 })).toThrow("keepRecentMessages must be a positive");
    expect(() => createSummarizingCompression({ client, model: "", threshold: 10 })).toThrow("model must be a nonempty string");
    // @ts-expect-error a model is required
    expect(() => createSummarizingCompression({ client, threshold: 10 })).toThrow("model must be a nonempty string");
    // @ts-expect-error a client is required
    expect(() => createSummarizingCompression({ model: "summary-model", threshold: 10 })).toThrow("requires a client");
  });
});

describe("the bundled strategy inside an Agent", () => {
  it("replaces history at the end of the turn and sends the shortened transcript next", async () => {
    const summarizer = summaryClient("Earlier: the user described a bug.");
    const client = fauxClient({ turns: [
      { text: "answer one", usage: usage(5_000) },
      { text: "answer two", usage: usage(10) },
    ] });
    const agent = new Agent({
      system: prompt, client, model: "main",
      contextCompression: createSummarizingCompression({ client: summarizer, model: "summary-model", threshold: 1_000, keepRecentMessages: 1 }),
    });

    await agent.run("first question");
    const afterFirst = agent.messages;
    expect(afterFirst[0]).toEqual(system);
    expect(JSON.stringify(afterFirst)).toContain("Earlier: the user described a bug.");
    expect(JSON.stringify(afterFirst)).not.toContain("first question");
    expect(afterFirst).toHaveLength(3);

    await agent.run("second question");
    const sent = client.requests[1]?.messages ?? [];
    expect(sent[0]).toEqual(system);
    expect(JSON.stringify(sent)).toContain("Earlier: the user described a bug.");
    expect(sent.at(-1)).toMatchObject({ role: "user", content: [{ type: "text", text: "second question" }] });
  });

  it("carries a previous summary into the next summary", async () => {
    const summarizer = summaryClient("second summary");
    const client = fauxClient({ turns: [
      { text: "one", usage: usage(5_000) },
      { text: "two", usage: usage(5_000) },
      { text: "three", usage: usage(5_000) },
      { text: "four", usage: usage(10) },
    ] });
    const agent = new Agent({
      system: prompt, client, model: "main",
      contextCompression: createSummarizingCompression({ client: summarizer, model: "summary-model", threshold: 1_000, keepRecentMessages: 1 }),
    });

    await agent.run("a");
    await agent.run("b");
    await agent.run("c");
    const second = summarizer.requests[1]?.messages;
    expect(second?.[0]).toEqual(system);
    expect(JSON.stringify(second)).toContain("second summary");
  });

  it("does not overwrite the agent's own last-request usage with the summary call", async () => {
    const summarizer = summaryClient();
    const client = fauxClient({ turns: [{ text: "answer", usage: usage(5_000, 250) }] });
    const agent = new Agent({
      system: prompt, client, model: "main",
      contextCompression: createSummarizingCompression({ client: summarizer, model: "summary-model", threshold: 1_000, keepRecentMessages: 1 }),
    });

    await agent.run("question");
    expect(agent.lastRequest?.usage?.inputTokens).toBe(5_000);
  });

  it("keeps the run intact when the summary fails", async () => {
    const summarizer = fauxClient({ turns: [{ error: { kind: "network", message: "offline" } }], onExhausted: "repeatLast" });
    const client = fauxClient({ turns: [
      { text: "answer one", usage: usage(5_000) },
      { text: "answer two", usage: usage(10) },
    ] });
    const agent = new Agent({
      system: prompt, client, model: "main",
      contextCompression: createSummarizingCompression({ client: summarizer, model: "summary-model", threshold: 1_000, keepRecentMessages: 1 }),
    });

    await agent.run("first");
    const second = await agent.run("second");
    expect(second.stopReason).toBe("completed");
    expect(agent.messages).toHaveLength(5);
  });

  it("persists the summary through historyFile", async () => {
    const { mkdtemp, readFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const directory = await mkdtemp(join(tmpdir(), "agent-framework-summary-"));
    const file = join(directory, "history.json");
    try {
      const summarizer = summaryClient("persisted summary");
      const client = fauxClient({ turns: [
        { text: "answer one", usage: usage(5_000) },
        { text: "answer two", usage: usage(10) },
      ] });
      const agent = new Agent({
        system: prompt, client, model: "main", historyFile: file,
        contextCompression: createSummarizingCompression({ client: summarizer, model: "summary-model", threshold: 1_000, keepRecentMessages: 1 }),
      });

      await agent.run("first");
      await agent.save();
      const saved = JSON.parse(await readFile(file, "utf8")) as Message[];
      expect(saved.every((message) => message.role !== "system")).toBe(true);
      expect(JSON.stringify(saved)).toContain("persisted summary");

      const reloaded = new Agent({ system: prompt, client, model: "main", historyFile: file });
      expect(JSON.stringify(reloaded.messages)).toContain("persisted summary");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
