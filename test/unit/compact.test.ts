import { describe, expect, it } from "vitest";
import { Agent, createSummarizingCompression, type AfterCompressContext, type BeforeCompressContext, type CompressionContext, type Message, type Usage } from "../../src/index.js";
import { fauxClient } from "../../src/faux.js";

const usage = (inputTokens: number, outputTokens = 10): Usage => ({
  inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: inputTokens + outputTokens,
});

const prompt = "You are a coding agent.";

function user(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}

function assistant(text: string): Message {
  return { role: "assistant", content: [{ type: "text", text }], toolCalls: [], stopReason: "stop" };
}

const summary = (): Message[] => [user("[Earlier conversation summary]\ncompressed")];

describe("Agent.compact", () => {
  it("compresses on request even below the threshold the strategy would use", async () => {
    const client = fauxClient({ turns: [{ text: "one", usage: usage(10) }] });
    let checks = 0;
    let compressions = 0;
    const agent = new Agent({
      system: prompt, client, model: "test",
      contextCompression: {
        shouldCompress: () => { checks += 1; return false; },
        compress: ({ messages }) => { compressions += 1; return [messages[0]!, ...summary()]; },
      },
    });

    await agent.run("first");
    expect(compressions).toBe(0);
    const checksDuringRun = checks;

    expect(await agent.compact()).toBe(true);
    expect(compressions).toBe(1);
    expect(checks).toBe(checksDuringRun);
    expect(agent.messages).toHaveLength(2);
  });

  it("compresses with the bundled strategy below its threshold", async () => {
    const summarizer = fauxClient({ turns: [{ text: "manual summary" }], onExhausted: "repeatLast" });
    const agent = new Agent({
      system: prompt,
      client: fauxClient({ turns: [{ text: "answer", usage: usage(5) }] }),
      model: "test",
      contextCompression: createSummarizingCompression({
        client: summarizer, model: "cheap", threshold: 1_000_000, keepRecentMessages: 1,
      }),
    });

    await agent.run("question");
    expect(summarizer.requests).toHaveLength(0);

    expect(await agent.compact()).toBe(true);
    expect(summarizer.requests).toHaveLength(1);
    const roles = agent.messages.map((message) => message.role);
    expect(roles).toEqual(["system", "user", "assistant"]);
    const summaryText = agent.messages[1]?.content[0];
    expect(summaryText?.type === "text" ? summaryText.text : "").toContain("manual summary");
  });

  it("reports true when the strategy hands back the transcript it was given", async () => {
    const client = fauxClient({ turns: [{ text: "one" }] });
    let compressions = 0;
    const agent = new Agent({
      system: prompt, client, model: "test",
      contextCompression: {
        shouldCompress: () => false,
        compress: ({ messages }) => { compressions += 1; return messages; },
      },
    });

    await agent.run("first");
    const before = agent.messages;
    expect(await agent.compact()).toBe(true);
    expect(compressions).toBe(1);
    expect(agent.messages).toEqual(before);
  });

  it("reports true when the bundled strategy has nothing left to drop", async () => {
    const summarizer = fauxClient({ turns: [{ text: "summary" }], onExhausted: "repeatLast" });
    const agent = new Agent({
      system: prompt, client: fauxClient({ turns: [{ text: "a" }] }), model: "test",
      contextCompression: createSummarizingCompression({
        client: summarizer, model: "cheap", threshold: 10, keepRecentMessages: 4,
      }),
    });
    agent.replaceMessages(prompt, [user("a"), assistant("b")]);

    expect(await agent.compact()).toBe(true);
    expect(summarizer.requests).toHaveLength(0);
    expect(agent.messages).toHaveLength(3);
  });

  it("runs compression lifecycle hooks around compact with the compact trigger", async () => {
    const events: string[] = [];
    const beforeSeen: BeforeCompressContext[] = [];
    const afterSeen: AfterCompressContext[] = [];
    const agent = new Agent({
      system: prompt,
      client: fauxClient({ turns: [{ text: "one", usage: usage(120) }] }),
      model: "test",
      contextCompression: {
        shouldCompress: () => { events.push("check"); return false; },
        compress: ({ messages }) => { events.push("compress"); return [messages[0]!, ...summary()]; },
      },
      compressionHooks: {
        beforeCompress: context => { events.push("before"); beforeSeen.push(context); },
        afterCompress: context => { events.push("after"); afterSeen.push(context); },
      },
    });

    await agent.run("first");
    events.length = 0;
    expect(await agent.compact()).toBe(true);

    expect(events).toEqual(["before", "compress", "after"]);
    expect(beforeSeen[0]).toMatchObject({ trigger: "compact" });
    expect(beforeSeen[0] && "turn" in beforeSeen[0]).toBe(false);
    expect(beforeSeen[0]?.usage?.inputTokens).toBe(120);
    expect(beforeSeen[0]?.messages).toHaveLength(3);
    expect(afterSeen[0]?.compressed).toHaveLength(2);
    expect(agent.messages).toHaveLength(2);
  });

  it.each(["beforeCompress", "afterCompress"])(
    "rejects and keeps history when %s fails during compact",
    async failure => {
      const agent = new Agent({
        system: prompt,
        client: fauxClient({ turns: [{ text: "one" }] }),
        model: "test",
        contextCompression: {
          shouldCompress: () => false,
          compress: ({ messages }) => [messages[0]!, ...summary()],
        },
        compressionHooks: failure === "beforeCompress"
          ? { beforeCompress: () => { throw new Error("before failed"); } }
          : { afterCompress: () => { throw new Error("after failed"); } },
      });

      await agent.run("first");
      const before = agent.messages;
      await expect(agent.compact()).rejects.toThrow(failure === "beforeCompress" ? "before failed" : "after failed");
      expect(agent.messages).toEqual(before);
    },
  );

  it("skips compression lifecycle hooks when compact is already aborted", async () => {
    let calls = 0;
    const controller = new AbortController();
    const agent = new Agent({
      system: prompt,
      client: fauxClient({ turns: [{ text: "one" }] }),
      model: "test",
      contextCompression: { shouldCompress: () => false, compress: () => summary() },
      compressionHooks: {
        beforeCompress: () => { calls += 1; },
        afterCompress: () => { calls += 1; },
      },
    });

    await agent.run("first");
    const before = agent.messages;
    controller.abort();
    expect(await agent.compact({ signal: controller.signal })).toBe(false);
    expect(calls).toBe(0);
    expect(agent.messages).toEqual(before);
  });

  it("skips the strategy when beforeCompress aborts the signal", async () => {
    let compressions = 0;
    let afterCalls = 0;
    const controller = new AbortController();
    const agent = new Agent({
      system: prompt,
      client: fauxClient({ turns: [{ text: "one" }] }),
      model: "test",
      contextCompression: {
        shouldCompress: () => false,
        compress: () => { compressions += 1; return summary(); },
      },
      compressionHooks: {
        beforeCompress: () => { controller.abort(); },
        afterCompress: () => { afterCalls += 1; },
      },
    });

    await agent.run("first");
    const before = agent.messages;
    expect(await agent.compact({ signal: controller.signal })).toBe(false);
    expect(compressions).toBe(0);
    expect(afterCalls).toBe(0);
    expect(agent.messages).toEqual(before);
  });

  it("returns false when compression is disabled", async () => {
    const client = fauxClient({ turns: [{ text: "one" }] });
    const agent = new Agent({ system: prompt, client, model: "test" });
    await agent.run("first");
    expect(await agent.compact()).toBe(false);
    expect(agent.messages.map((message) => message.role)).toEqual(["system", "user", "assistant"]);
  });

  it("compresses a restored conversation that never ran", async () => {
    const seen: CompressionContext[] = [];
    const agent = new Agent({
      system: prompt, client: fauxClient({ turns: [{ text: "unused" }] }), model: "test",
      contextCompression: {
        shouldCompress: () => false,
        compress: (context) => { seen.push(context); return summary(); },
      },
    });
    agent.replaceMessages(prompt, [user("earlier"), assistant("reply")]);

    expect(await agent.compact()).toBe(true);
    expect(seen[0]?.usage).toBeUndefined();
    expect(agent.messages).toHaveLength(1);
  });

  it("reports the usage of the latest request", async () => {
    const client = fauxClient({ turns: [
      { text: "one", usage: usage(120) },
      { text: "two", usage: usage(340) },
    ] });
    const seen: CompressionContext[] = [];
    const agent = new Agent({
      system: prompt, client, model: "test",
      contextCompression: {
        shouldCompress: () => false,
        compress: (context) => { seen.push(context); return summary(); },
      },
    });

    await agent.run("first");
    await agent.run("second");
    await agent.compact();

    expect(seen[0]?.usage?.inputTokens).toBe(340);
  });

  it("never sees a turn index", async () => {
    const seen: (CompressionContext & { turn?: unknown })[] = [];
    const agent = new Agent({
      system: prompt,
      client: fauxClient({ turns: [{ text: "one" }] }),
      model: "test",
      contextCompression: {
        shouldCompress: () => false,
        compress: (context) => { seen.push(context); return summary(); },
      },
    });

    await agent.run("first");
    await agent.compact();

    expect(seen).toHaveLength(1);
    expect(seen[0] && "turn" in seen[0]).toBe(false);
  });

  it("keeps history when the replacement would leave the transcript unusable", async () => {
    const client = fauxClient({ turns: [{ text: "one" }] });
    const agent = new Agent({
      system: prompt, client, model: "test",
      contextCompression: {
        shouldCompress: () => false,
        compress: () => [{ role: "toolResult", toolCallId: "orphan", toolName: "read", content: [], isError: false }],
      },
    });

    await agent.run("first");
    const before = agent.messages;
    await expect(agent.compact()).rejects.toThrow("tool result for an unknown call");
    expect(agent.messages).toEqual(before);
  });

  it("keeps history when the signal is already aborted", async () => {
    const client = fauxClient({ turns: [{ text: "one" }] });
    let compressions = 0;
    const agent = new Agent({
      system: prompt, client, model: "test",
      contextCompression: {
        shouldCompress: () => false,
        compress: () => { compressions += 1; return summary(); },
      },
    });

    await agent.run("first");
    const before = agent.messages;
    const controller = new AbortController();
    controller.abort();
    expect(await agent.compact({ signal: controller.signal })).toBe(false);
    expect(compressions).toBe(0);
    expect(agent.messages).toEqual(before);
  });

  it("discards a replacement produced after the signal aborted", async () => {
    const client = fauxClient({ turns: [{ text: "one" }] });
    const controller = new AbortController();
    const agent = new Agent({
      system: prompt, client, model: "test",
      contextCompression: {
        shouldCompress: () => false,
        compress: async () => { controller.abort(); return summary(); },
      },
    });

    await agent.run("first");
    const before = agent.messages;
    expect(await agent.compact({ signal: controller.signal })).toBe(false);
    expect(agent.messages).toEqual(before);
  });

  it("returns false instead of waiting while a run is in flight", async () => {
    const client = fauxClient({ turns: [{ text: "one", delayMs: 30 }] });
    const agent = new Agent({
      system: prompt, client, model: "test",
      contextCompression: { shouldCompress: () => false, compress: () => summary() },
    });

    const running = agent.run("first");
    const before = agent.messages;
    expect(await agent.compact()).toBe(false);
    expect(agent.messages).toEqual(before);
    await running;
  });

  it("blocks a run until it finishes", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const agent = new Agent({
      system: prompt,
      client: fauxClient({ turns: [{ text: "one" }] }),
      model: "test",
      contextCompression: {
        shouldCompress: () => false,
        compress: async ({ messages }) => { await gate; return [messages[0]!, ...summary()]; },
      },
    });
    agent.replaceMessages(prompt, [user("a"), assistant("b")]);

    const compacting = agent.compact();
    await Promise.resolve();
    await expect(agent.run("second")).rejects.toThrow("already running");
    release?.();
    expect(await compacting).toBe(true);
  });

  it("releases the lock when the strategy throws", async () => {
    const agent = new Agent({
      system: prompt,
      client: fauxClient({ turns: [{ text: "one" }] }),
      model: "test",
      contextCompression: {
        shouldCompress: () => false,
        compress: () => { throw new Error("boom"); },
      },
    });
    agent.replaceMessages(prompt, [user("a")]);

    await expect(agent.compact()).rejects.toThrow("boom");
    await expect(agent.run("second")).resolves.toMatchObject({ stopReason: "completed" });
  });

  it("writes the compressed transcript to the history file", async () => {
    const { mkdtemp, readFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const directory = await mkdtemp(join(tmpdir(), "agent-framework-compact-"));
    try {
      const file = join(directory, "history.json");
      const agent = new Agent({
        system: prompt,
        client: fauxClient({ turns: [{ text: "one" }, { text: "two" }] }),
        model: "test",
        historyFile: file,
        contextCompression: {
          shouldCompress: () => false,
          compress: ({ messages }) => [messages[0]!, ...summary()],
        },
      });

      await agent.run("first");
      expect(JSON.parse(await readFile(file, "utf8"))).toMatchObject([
        { role: "user" }, { role: "assistant" },
      ]);

      expect(await agent.compact()).toBe(true);
      expect(JSON.parse(await readFile(file, "utf8"))).toEqual(summary());
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps history unchanged when saving the compacted transcript fails", async () => {
    const { mkdir, mkdtemp, rm, unlink } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const directory = await mkdtemp(join(tmpdir(), "agent-framework-compact-"));
    try {
      const file = join(directory, "history.json");
      const agent = new Agent({
        system: prompt,
        client: fauxClient({ turns: [{ text: "one" }] }),
        model: "test",
        historyFile: file,
        contextCompression: {
          shouldCompress: () => false,
          compress: ({ messages }) => [messages[0]!, ...summary()],
        },
      });

      await agent.run("first");
      const before = agent.messages;
      await unlink(file);
      await mkdir(file);

      await expect(agent.compact()).rejects.toThrow("Could not write history file");
      expect(agent.messages).toEqual(before);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
