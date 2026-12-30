import { describe, expect, it } from "vitest";

import { defineTool, jsonResult } from "../../src/index.js";
import { fauxClient } from "../../src/faux.js";
import { Node, type NodeOutputTool } from "../../src/workflow/node.js";

interface GuessOutput {
  guess: number;
  outcome: string;
}

function guessTool(maximum: number, target: number) {
  return defineTool<{ guess: number }>({
    name: "guess_number",
    description: "Submit one integer guess.",
    parameters: {
      type: "object",
      properties: { guess: { type: "integer", maximum } },
      required: ["guess"],
      additionalProperties: false,
    },
    execute: ({ guess }) => {
      const outcome = guess === target ? "correct" : guess < target ? "too low" : "too high";
      return jsonResult({ guess, outcome });
    },
  });
}

function makeNode(client: ReturnType<typeof fauxClient>) {
  return new Node<GuessOutput>({
    client,
    model: "test-model",
    outputTool: () => guessTool(100, 50),
  });
}

const prompt = "The hidden number is between 1 and 100, inclusive.";

describe("Node", () => {
  it("sends the shared system prompt and caller's prompt in one turn", async () => {
    const client = fauxClient({
      turns: [
        { toolCalls: [{ id: "c1", name: "guess_number", args: { guess: 50 } }] },
        { text: "second turn" },
      ],
    });

    const output = await makeNode(client).run(prompt);

    expect(output).toEqual({ guess: 50, outcome: "correct" });
    expect(client.requests).toHaveLength(1);

    const request = client.requests[0];
    expect(request?.model).toBe("test-model");
    expect(request?.messages).toEqual([
      {
        role: "system",
        content: [{ type: "text", text: "Complete the task described in the user message." }],
      },
      {
        role: "user",
        content: [{ type: "text", text: prompt }],
      },
    ]);
    expect(request?.tools[0]?.parameters).toMatchObject({
      properties: { guess: { type: "integer", maximum: 100 } },
    });
  });

  it("uses a custom system prompt", async () => {
    const client = fauxClient({ turns: [{ text: "ok" }] });
    const node = new Node<string>({
      client,
      model: "test-model",
      system: "You are a concise summarizer.",
    });

    await expect(node.run(prompt)).resolves.toBe("ok");
    expect(client.requests[0]?.messages[0]).toEqual({
      role: "system",
      content: [{ type: "text", text: "You are a concise summarizer." }],
    });
  });

  it("throws the run error", async () => {
    const client = fauxClient({
      turns: [{ error: { kind: "provider", message: "model unavailable" } }],
    });

    await expect(makeNode(client).run(prompt)).rejects.toThrow("model unavailable");
  });

  it("throws when the model calls no tool", async () => {
    const client = fauxClient({ turns: [{ text: "no guess" }] });

    await expect(makeNode(client).run(prompt)).rejects.toThrow(      'The node finished without calling its output tool "guess_number".',    );
  });

  it("throws when the model calls more than one tool", async () => {
    const client = fauxClient({
      turns: [
        {
          toolCalls: [
            { id: "c1", name: "guess_number", args: { guess: 50 } },
            { id: "c2", name: "guess_number", args: { guess: 51 } },
          ],
        },
      ],
    });

    await expect(makeNode(client).run(prompt)).rejects.toThrow(
      "Expected exactly one output tool call, received 2.",
    );
  });

  it("throws the tool's own error text", async () => {
    const client = fauxClient({
      turns: [{ toolCalls: [{ id: "c1", name: "guess_number", args: { guess: "x" } }] }],
    });

    await expect(makeNode(client).run(prompt)).rejects.toThrow(
      /arguments for tool "guess_number" are invalid/,
    );
  });
});

describe("Node output tools", () => {
  it("passes the prompt to the output tool callback and returns the value of a single field", async () => {
    const client = fauxClient({
      turns: [{ toolCalls: [{ id: "c1", name: "guess_number", args: { guess: 50 } }] }],
    });
    const node = new Node<number>({
      client,
      model: "test-model",
      outputTool: (text) => {
        expect(text).toBe(prompt);
        return {
          name: "guess_number",
          description: "Submit one integer guess.",
          parameters: { guess: { type: "integer", minimum: 1, maximum: 100 } },
        };
      },
    });

    await expect(node.run(prompt)).resolves.toBe(50);
    expect(client.requests[0]?.tools[0]?.parameters).toEqual({
      type: "object",
      properties: { guess: { type: "integer", minimum: 1, maximum: 100 } },
      required: ["guess"],
      additionalProperties: false,
    });
  });

  it("returns an object for a static tool with multiple output fields", async () => {
    const answer = { minimum: 1, maximum: 100 };
    const client = fauxClient({
      turns: [{ toolCalls: [{ id: "c1", name: "submit_range", args: answer }] }],
    });
    const node = new Node<typeof answer>({
      client,
      model: "test-model",
      outputTool: {
        name: "submit_range",
        description: "Submit the bounds of the range.",
        parameters: { minimum: { type: "integer" }, maximum: { type: "integer" } },
      },
    });

    await expect(node.run("Use the range from 1 to 100.")).resolves.toEqual(answer);
  });

  it.each([
    [{}, /guess.*is required/],
    [{ guess: 101 }, /guess.*must be <= 100/],
    [{ guess: 50, constructor: "extra" }, /constructor.*not an expected parameter/],
  ])("rejects invalid output arguments %j", async (args, error) => {
    const client = fauxClient({
      turns: [{ toolCalls: [{ id: "c1", name: "guess_number", args }] }],
    });
    const node = new Node<number>({
      client,
      model: "test-model",
      outputTool: {
        name: "guess_number",
        description: "Submit one integer guess.",
        parameters: { guess: { type: "integer", minimum: 1, maximum: 100 } },
      },
    });

    await expect(node.run(prompt)).rejects.toThrow(error);
  });
});

describe("Node without an output tool", () => {
  it("returns the final assistant text and sends no tools", async () => {
    const client = fauxClient({ turns: [{ text: "plain text reply" }] });
    const node = new Node<string>({ client, model: "test-model" });

    await expect(node.run(prompt)).resolves.toBe("plain text reply");
    expect(client.requests).toHaveLength(1);
    expect(client.requests[0]?.tools).toEqual([]);
  });

  it("returns only text blocks, not thinking blocks", async () => {
    const client = fauxClient({ turns: [{ thinking: "hidden reasoning", text: "visible answer" }] });
    const node = new Node<string>({ client, model: "test-model" });

    await expect(node.run(prompt)).resolves.toBe("visible answer");
  });

  it("throws the run error in text mode", async () => {
    const client = fauxClient({ turns: [{ error: { kind: "provider", message: "model unavailable" } }] });
    const node = new Node<string>({ client, model: "test-model" });

    await expect(node.run(prompt)).rejects.toThrow("model unavailable");
  });
});

function lookupTool() {
  return defineTool<{ value: number }>({
    name: "lookup",
    description: "Look up a number.",
    parameters: {
      type: "object",
      properties: { value: { type: "integer" } },
      required: ["value"],
      additionalProperties: false,
    },
    execute: ({ value }) => jsonResult({ value: value + 1 }),
  });
}

const answerTool: NodeOutputTool = {
  name: "answer",
  description: "Submit the final answer.",
  parameters: { value: { type: "integer" } },
};

describe("Node ordinary tools", () => {
  it("runs ordinary tools across multiple turns before the output tool", async () => {
    const client = fauxClient({
      turns: [
        { toolCalls: [{ id: "c1", name: "lookup", args: { value: 1 } }] },
        { toolCalls: [{ id: "c2", name: "lookup", args: { value: 2 } }] },
        { toolCalls: [{ id: "c3", name: "answer", args: { value: 3 } }] },
        { text: "should not be requested" },
      ],
    });
    const node = new Node<number>({
      client,
      model: "test-model",
      outputTool: answerTool,
      tools: [lookupTool()],
    });

    await expect(node.run(prompt)).resolves.toBe(3);
    expect(client.requests).toHaveLength(3);

    const system = client.requests[0]?.messages[0];
    expect(system?.role).toBe("system");
    const systemText = system?.role === "system"
      ? system.content.map((block) => (block.type === "text" ? block.text : "")).join("")
      : "";
    expect(systemText).toContain("Use the available tools as needed.");
    expect(systemText).toContain("call the answer tool");
  });

  it("uses a custom system prompt verbatim when tools are registered", async () => {
    const client = fauxClient({
      turns: [
        { toolCalls: [{ id: "c1", name: "lookup", args: { value: 1 } }] },
        { toolCalls: [{ id: "c2", name: "answer", args: { value: 2 } }] },
      ],
    });
    const node = new Node<number>({
      client,
      model: "test-model",
      system: "You are a terse assistant.",
      outputTool: answerTool,
      tools: [lookupTool()],
    });

    await expect(node.run(prompt)).resolves.toBe(2);
    expect(client.requests[0]?.messages[0]).toEqual({
      role: "system",
      content: [{ type: "text", text: "You are a terse assistant." }],
    });
  });

  it("registers an ordinary tool after construction", async () => {
    const client = fauxClient({
      turns: [
        { toolCalls: [{ id: "c1", name: "lookup", args: { value: 4 } }] },
        { toolCalls: [{ id: "c2", name: "answer", args: { value: 5 } }] },
      ],
    });
    const node = new Node<number>({
      client,
      model: "test-model",
      outputTool: answerTool,
    });

    expect(node.registerTool(lookupTool())).toBe(node);
    await expect(node.run(prompt)).resolves.toBe(5);
    expect(client.requests[0]?.tools.map((tool) => tool.name)).toEqual(["lookup", "answer"]);
  });

  it("returns final text after ordinary tools when no output tool is configured", async () => {
    const client = fauxClient({
      turns: [
        { toolCalls: [{ id: "c1", name: "lookup", args: { value: 1 } }] },
        { text: "final answer" },
      ],
    });
    const node = new Node<string>({
      client,
      model: "test-model",
      tools: [lookupTool()],
    });

    await expect(node.run(prompt)).resolves.toBe("final answer");
    expect(client.requests).toHaveLength(2);
  });

  it("rejects duplicate ordinary tool names", () => {
    const node = new Node<number>({ client: fauxClient({ turns: [] }), model: "test-model" });
    const lookup = lookupTool();
    node.registerTool(lookup);

    expect(() => node.registerTool(lookup)).toThrow('Duplicate tool name "lookup".');
  });

  it("rejects an ordinary tool with the output tool's name", async () => {
    const client = fauxClient({ turns: [] });
    const duplicate = defineTool<{ value: number }>({
      name: "answer",
      description: "Look up a number.",
      parameters: {
        type: "object",
        properties: { value: { type: "integer" } },
        required: ["value"],
        additionalProperties: false,
      },
      execute: ({ value }) => jsonResult({ value }),
    });
    const node = new Node<number>({
      client,
      model: "test-model",
      outputTool: answerTool,
      tools: [duplicate],
    });

    await expect(node.run(prompt)).rejects.toThrow('Duplicate tool name "answer".');
    expect(client.requests).toHaveLength(0);
  });
});

describe("Node cancellation", () => {
  it("rejects without calling the model when the signal is already aborted", async () => {
    const client = fauxClient({ turns: [{ text: "unused" }] });
    const node = new Node<string>({ client, model: "test-model" });
    const controller = new AbortController();
    controller.abort();

    await expect(node.run(prompt, { signal: controller.signal })).rejects.toThrow(
      "The run was cancelled before the next turn.",
    );
    expect(client.requests).toHaveLength(0);
  });
});
