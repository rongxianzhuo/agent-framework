import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { Agent, defineTool, textResult, type Message } from "../../src/index.js";
import { fauxClient } from "../../src/faux.js";

const prefix = resolve(tmpdir(), "agent-framework-history-");
let directory: string;
const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });
const assistant = (text: string): Message => ({ role: "assistant", content: [{ type: "text", text }], toolCalls: [], stopReason: "stop" });
// What a saved file holds: the turns, with only the fields the file keeps.
// System messages are never written, so they are dropped here too.
const stored = (messages: Message[]) => messages
  .filter(message => message.role !== "system")
  .map(message => Object.fromEntries(
    Object.entries(message).filter(([key]) => !["stopReason", "usage", "model", "provider", "details"].includes(key)),
  ));
const saved = async (path: string): Promise<Message[]> => JSON.parse(await readFile(path, "utf8")) as Message[];

beforeAll(async () => { directory = await mkdtemp(prefix); });
afterAll(async () => {
  if (directory === undefined) return;
  if (!resolve(directory).startsWith(prefix)) throw new Error("Unexpected fixture directory");
  await rm(directory, { recursive: true, force: true });
});

describe("Agent JSON history", () => {
  it("loads history at construction, prepends the current system prompt and saves each completed run", async () => {
    const path = join(directory, "loaded.json");
    const previous = [user("old question"), assistant("old answer")];
    await writeFile(path, JSON.stringify(previous));
    const client = fauxClient({ turns: [{ text: "new answer" }, { text: "another answer" }] });
    const agent = new Agent({ client, model: "test", system: "current system", historyFile: path });
    expect(agent.messages.map(m => m.role)).toEqual(["system", "user", "assistant"]);
    expect(agent.lastRequest).toBeUndefined();
    await agent.run("new question");
    expect(client.requests[0]?.messages.slice(1)).toEqual([...previous, user("new question")]);
    expect(await saved(path)).toEqual(stored(agent.messages));
    expect((await saved(path)).map(m => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    await agent.run("another question");
    expect(await saved(path)).toHaveLength(6);
    const restored = new Agent({ client, model: "test", system: "different system", historyFile: path });
    expect(stored(restored.messages.slice(1))).toEqual(await saved(path));
    expect(restored.messages[0]?.content).toEqual([{ type: "text", text: "different system" }]);
  });

  it("creates a missing history file when a turn commits, not while streaming", async () => {
    const path = join(directory, "new.json");
    const agent = new Agent({ system: "test prompt", client: fauxClient({ turns: [{ text: "answer" }] }), model: "test", historyFile: path });
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    await agent.run("question", { onEvent: async event => {
      if (event.type === "text_delta") await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
      if (event.type === "turn_end") expect(await saved(path)).toHaveLength(2);
      if (event.type === "run_end") expect(await saved(path)).toHaveLength(2);
    } });
    expect(await saved(path)).toHaveLength(2);
  });

  it("does not expose a manual save method", () => {
    const agent = new Agent({ system: "test prompt", client: fauxClient({ turns: [] }), model: "test" });
    expect("save" in agent).toBe(false);
  });

  it("supports relative paths and UTF-8 BOMs", async () => {
    const path = join(directory, "bom.json");
    await writeFile(path, "\uFEFF" + JSON.stringify([user("old"), assistant("answer")]));
    const agent = new Agent({ system: "test prompt", client: fauxClient({ turns: [] }), model: "test", historyFile: relative(process.cwd(), path) });
    expect(agent.messages).toHaveLength(3);
  });

  it.each([
    "", "{", "{}", '[{"role":"system","content":[]}]',
    '[{"role":"user","content":"bad"}]',
    '[{"role":"assistant","content":[],"toolCalls":"bad","stopReason":"stop"}]',
    '[{"role":"toolResult","toolCallId":"orphan","toolName":"read","content":[],"isError":false}]',
    '[{"role":"assistant","content":[],"toolCalls":[{"id":"pending","name":"read"}],"stopReason":"toolUse"}]',
  ])("rejects malformed or incomplete initial history: %s", async content => {
    const path = join(directory, "invalid.json");
    await writeFile(path, content);
    expect(() => new Agent({ system: "test prompt", client: fauxClient({ turns: [] }), model: "test", historyFile: path })).toThrow();
    expect(await readFile(path, "utf8")).toBe(content);
  });

  it("does not write a failed request, then saves it with the next completed turn", async () => {
    const path = join(directory, "retry.json");
    const initial = [user("prior"), assistant("prior answer")];
    await writeFile(path, JSON.stringify(initial));
    const agent = new Agent({ system: "test prompt", client: fauxClient({ turns: [
      { error: { kind: "network", message: "offline" } }, { text: "recovered" },
    ] }), model: "test", historyFile: path });
    expect((await agent.run("question")).stopReason).toBe("error");
    expect(await saved(path)).toEqual(initial);
    expect(agent.messages.at(-1)).toEqual(user("question"));
    expect((await agent.run()).stopReason).toBe("completed");
    expect(await saved(path)).toEqual(stored(agent.messages));
    expect((await saved(path)).map(m => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect((await saved(path))[2]).toEqual(user("question"));
  });

  it("writes a tool batch at maxTurns and continues it later", async () => {
    const path = join(directory, "tool.json");
    const tool = defineTool({ name: "read", description: "Read.", parameters: { type: "object" }, execute: () => textResult("contents") });
    const agent = new Agent({ system: "test prompt", client: fauxClient({ turns: [
      { toolCalls: [{ id: "c1", name: "read", args: {} }] }, { text: "final answer" },
    ] }), model: "test", historyFile: path, tools: [tool] });
    expect((await agent.run("read", { maxTurns: 1 })).stopReason).toBe("maxTurns");
    expect((await saved(path)).map(m => m.role)).toEqual(["user", "assistant", "toolResult"]);
    expect((await agent.run()).stopReason).toBe("completed");
    expect((await saved(path)).map(m => m.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
  });

  it("does not persist an aborted run or listener exception", async () => {
    const path = join(directory, "abort.json");
    await writeFile(path, "[]");
    const agent = new Agent({ system: "test prompt", client: fauxClient({ turns: [{ text: "answer" }] }), model: "test", historyFile: path });
    const controller = new AbortController();
    controller.abort();
    expect((await agent.run("cancel", { signal: controller.signal })).stopReason).toBe("aborted");
    expect(await saved(path)).toEqual([]);
    agent.reset();
    await expect(agent.run("listener", { onEvent: () => { throw new Error("UI failed"); } })).rejects.toThrow("UI failed");
    expect(await saved(path)).toEqual([]);
  });

  it("does not commit a turn cancelled during onTurnEnd", async () => {
    const path = join(directory, "cancel-turn-end.json");
    await writeFile(path, "[]");
    const controller = new AbortController();
    const agent = new Agent({
      system: "test prompt",
      client: fauxClient({ turns: [{ text: "answer" }] }),
      model: "test",
      historyFile: path,
      hooks: { onTurnEnd: () => { controller.abort(); } },
    });
    const result = await agent.run("question", { signal: controller.signal });
    expect(result.stopReason).toBe("aborted");
    expect(await saved(path)).toEqual([]);
  });

  it("preserves the previous file when a tool call is missing its result", async () => {
    const path = join(directory, "unfinished-tool.json");
    const previous = [user("earlier question"), assistant("earlier answer")];
    await writeFile(path, JSON.stringify(previous));
    const tool = defineTool({ name: "read", description: "Read.", parameters: { type: "object" }, execute: () => textResult("contents") });
    const client = fauxClient({ turns: [{ toolCalls: [{ id: "c1", name: "read", args: {} }] }] });
    const agent = new Agent({ client, model: "test", system: "test prompt", historyFile: path, tools: [tool] });
    const controller = new AbortController();
    const result = await agent.run("read", {
      signal: controller.signal,
      onEvent: (event) => { if (event.type === "tool_start") controller.abort(); },
    });

    expect(result.stopReason).toBe("aborted");
    await expect(agent.run()).rejects.toThrow("no result after it");
    expect(await saved(path)).toEqual(previous);
  });

  it("writes each committed tool turn before the next model request", async () => {
    const path = join(directory, "per-turn.json");
    const tool = defineTool({ name: "read", description: "Read.", parameters: { type: "object" }, execute: () => textResult("contents") });
    const agent = new Agent({ system: "test prompt", client: fauxClient({ turns: [
      { toolCalls: [{ id: "c1", name: "read", args: {} }] }, { text: "final answer" },
    ] }), model: "test", historyFile: path, tools: [tool] });
    let atFirstTurnEnd: Message[] | undefined;
    let atSecondTurnStart: Message[] | undefined;
    await agent.run("read", { onEvent: async event => {
      if (event.type === "tool_end") await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
      if (event.type === "turn_end" && event.turn === 1) atFirstTurnEnd = await saved(path);
      if (event.type === "turn_start" && event.turn === 2) atSecondTurnStart = await saved(path);
    } });
    expect(atFirstTurnEnd?.map(m => m.role)).toEqual(["user", "assistant", "toolResult"]);
    expect(atSecondTurnStart).toEqual(atFirstTurnEnd);
    expect((await saved(path)).map(m => m.role)).toEqual(["user", "assistant", "toolResult", "assistant"]);
  });

  it("continues and saves turns when onTurnEnd appends a user message", async () => {
    const path = join(directory, "queued-user.json");
    await writeFile(path, "[]");
    let injected = false;
    const snapshots: string[][] = [];
    const agent = new Agent({
      system: "test prompt",
      client: fauxClient({ turns: [{ text: "first" }, { text: "second" }] }),
      model: "test",
      historyFile: path,
      hooks: {
        onTurnEnd: ({ messages }) => {
          if (injected) return;
          injected = true;
          return [...messages, user("queued")];
        },
      },
    });
    const result = await agent.run("start", { onEvent: async event => {
      if (event.type === "turn_end") snapshots.push((await saved(path)).map(message => message.role));
    } });

    expect(result.stopReason).toBe("completed");
    expect(result.turns).toBe(2);
    expect(snapshots).toEqual([
      ["user", "assistant", "user"],
      ["user", "assistant", "user", "assistant"],
    ]);
    expect(await saved(path)).toEqual(stored(agent.messages));
  });

  it("saves only conversation fields and restores images and parallel tool results", async () => {
    const path = join(directory, "images.json");
    await writeFile(path, "[]");
    const tool = defineTool({ name: "image", description: "Image.", parameters: { type: "object" }, execute: () => ({
      content: [{ type: "image" as const, mimeType: "image/png", data: "aW1hZ2U=" }], details: { source: "fixture" },
    }) });
    const client = fauxClient({ turns: [
      { toolCalls: [{ id: "c1", name: "image", args: {} }, { id: "c2", name: "image", args: {} }] },
      { text: "both images", usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25, cacheReadTokens: 0, cacheWriteTokens: 0 } },
      { text: "continued" },
    ] });
    const agent = new Agent({ system: "test prompt", client, model: "test", historyFile: path, tools: [tool] });
    await agent.run([{ type: "image", url: "https://example.com/image.png" }], { onEvent: async event => {
      if (event.type === "tool_end") expect(await saved(path)).toEqual([]);
    } });
    const archive = await saved(path);
    expect(archive).toEqual(stored(agent.messages));
    expect(archive.map(m => m.role)).toEqual(["user", "assistant", "toolResult", "toolResult", "assistant"]);
    expect(archive[2]).toMatchObject({ toolCallId: "c1" });
    for (const message of archive) {
      expect(Object.keys(message).every(key => ["role", "content", "toolCalls", "toolCallId", "toolName", "isError"].includes(key))).toBe(true);
    }
    expect(agent.messages.at(-1)).toHaveProperty("usage");
    expect(archive.at(-1)).not.toHaveProperty("usage");
    expect(archive[3]).toMatchObject({ toolCallId: "c2" });
    const restored = new Agent({ system: "test prompt", client, model: "test", historyFile: path });
    expect(stored(restored.messages)).toEqual(archive);
    expect(restored.messages[2]).toHaveProperty("stopReason", "toolUse");
    expect(restored.messages[3]).toHaveProperty("isError", false);
    expect(restored.messages.at(-1)).toHaveProperty("stopReason", "stop");
    expect((await restored.run("continue")).stopReason).toBe("completed");
    expect(client.requests.at(-1)?.messages).toEqual([...restored.messages.slice(0, -2), user("continue")]);
  });

  it("restores tool result error flags", async () => {
    const path = join(directory, "tool-error.json");
    await writeFile(path, "[]");
    const tool = defineTool({
      name: "read", description: "Read.", parameters: { type: "object" },
      execute: () => ({ content: [{ type: "text" as const, text: "denied" }], isError: true }),
    });
    const agent = new Agent({
      system: "test prompt",
      client: fauxClient({ turns: [{ toolCalls: [{ id: "c1", name: "read", args: {} }] }, { text: "done" }] }),
      model: "test",
      historyFile: path,
      tools: [tool],
    });
    await agent.run("go");
    const archive = await saved(path);
    expect(archive[2]).toMatchObject({ role: "toolResult", isError: true });
    const restored = new Agent({ system: "test prompt", client: fauxClient({ turns: [] }), model: "test", historyFile: path });
    expect(restored.messages[3]).toMatchObject({ role: "toolResult", isError: true });
  });

  it("saves the compressed current context when context is compressed", async () => {
    const path = join(directory, "compression.json");
    const previous = [user("original"), assistant("original answer")];
    await writeFile(path, JSON.stringify(previous));
    const client = fauxClient({ turns: [{ text: "new answer" }] });
    const agent = new Agent({ client, model: "test", system: "system", historyFile: path, contextCompression: {
      shouldCompress: () => true,
      compress: () => [user("synthetic summary")],
    } });
    await agent.run("actual new input");
    expect(agent.messages[0]).toEqual(user("synthetic summary"));
    const archive = await saved(path);
    expect(archive).toEqual(stored(agent.messages));
    expect(archive[0]).toEqual(user("synthetic summary"));
    expect(archive.some(m => m.role === "system")).toBe(false);
    expect(JSON.stringify(archive)).not.toContain("original answer");
  });

  it("reports a history write failure as a run error and recovers on a later commit", async () => {
    const parent = join(directory, "create-parent-later");
    const path = join(parent, "history.json");
    const client = fauxClient({ turns: [{ text: "answer" }, { text: "later answer" }] });
    const agent = new Agent({ system: "test prompt", client, model: "test", historyFile: path });
    const failed = await agent.run("question");
    expect(failed.stopReason).toBe("error");
    expect(failed.error).toMatchObject({ kind: "unknown" });
    expect(failed.error?.message).toContain("Could not write history file");
    expect(agent.messages).toHaveLength(3);
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    await mkdir(parent);
    expect((await agent.run("second")).stopReason).toBe("completed");
    expect(await saved(path)).toEqual(stored(agent.messages));
    expect((await saved(path)).map(m => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(client.requests).toHaveLength(2);
  });

  it("stops a tool run when a turn cannot be written before the next request", async () => {
    const path = join(directory, "missing-tool-parent", "history.json");
    const tool = defineTool({ name: "read", description: "Read.", parameters: { type: "object" }, execute: () => textResult("contents") });
    const client = fauxClient({ turns: [
      { toolCalls: [{ id: "c1", name: "read", args: {} }] }, { text: "should not run" },
    ] });
    const agent = new Agent({ system: "test prompt", client, model: "test", historyFile: path, tools: [tool] });
    const result = await agent.run("read");
    expect(result.stopReason).toBe("error");
    expect(result.error?.message).toContain("Could not write history file");
    expect(client.requests).toHaveLength(1);
    expect(agent.messages.map(m => m.role)).toEqual(["system", "user", "assistant", "toolResult"]);
  });

  it("ignores non-serializable tool details when saving", async () => {
    const path = join(directory, "serialization.json");
    await writeFile(path, "[]");
    const tool = defineTool({ name: "read", description: "Read.", parameters: { type: "object" }, execute: () => textResult("ok", { value: 1n }) });
    const agent = new Agent({ system: "test prompt", client: fauxClient({ turns: [
      { toolCalls: [{ id: "c1", name: "read", args: {} }] }, { text: "done" },
    ] }), model: "test", historyFile: path, tools: [tool] });
    expect((await agent.run("read")).stopReason).toBe("completed");
    expect(await saved(path)).toHaveLength(4);
    expect((await saved(path))[2]).not.toHaveProperty("details");
  });

  it("saves reset and replaced context without running the model", async () => {
    const path = join(directory, "reset.json");
    const previous = [user("previous"), assistant("answer")];
    await writeFile(path, JSON.stringify(previous));
    const agent = new Agent({ client: fauxClient({ turns: [] }), model: "test", system: "system", historyFile: path });
    agent.reset();
    expect(agent.messages.map(m => m.role)).toEqual(["system"]);
    expect(await saved(path)).toEqual([]);
    agent.replaceMessages("replacement prompt", [user("external context")]);
    expect(agent.messages.map(m => m.role)).toEqual(["system", "user"]);
    expect(await saved(path)).toEqual([user("external context")]);
  });

  it("leaves memory and file unchanged when a synchronous history write fails", async () => {
    const path = join(directory, "missing-sync-parent", "history.json");
    const agent = new Agent({ client: fauxClient({ turns: [] }), model: "test", system: "system", historyFile: path });
    expect(() => agent.replaceMessages("replacement", [user("external")])).toThrow("Could not write history file");
    expect(agent.messages.map(m => m.role)).toEqual(["system"]);
    expect(() => agent.reset()).toThrow("Could not write history file");
    expect(agent.messages.map(m => m.role)).toEqual(["system"]);
  });
});
