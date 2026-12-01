import { describe, expect, it } from "vitest";

import { defineTool, jsonResult } from "../../src/index.js";
import { fauxClient } from "../../src/faux.js";
import { Node } from "../../src/workflow/node.js";

interface GuessInput {
  minimum: number;
  maximum: number;
  target: number;
}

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
  return new Node<GuessInput, GuessOutput>({
    client,
    model: "test-model",
    system: "Play the number-guessing game.",
    prompt: ({ minimum, maximum }) =>
      `The hidden number is between ${minimum} and ${maximum}, inclusive.`,
    tool: ({ maximum, target }) => guessTool(maximum, target),
  });
}

const input = { minimum: 1, maximum: 100, target: 50 };

describe("Node", () => {
  it("sends one turn and returns the tool result's details", async () => {
    const client = fauxClient({
      turns: [
        { toolCalls: [{ id: "c1", name: "guess_number", args: { guess: 50 } }] },
        { text: "second turn" },
      ],
    });

    const output = await makeNode(client).run(input);

    expect(output).toEqual({ guess: 50, outcome: "correct" });
    expect(client.requests).toHaveLength(1);

    const request = client.requests[0];
    expect(request?.model).toBe("test-model");
    expect(request?.messages).toEqual([
      { role: "system", content: [{ type: "text", text: "Play the number-guessing game." }] },
      {
        role: "user",
        content: [{ type: "text", text: "The hidden number is between 1 and 100, inclusive." }],
      },
    ]);
    expect(request?.tools[0]?.parameters).toMatchObject({
      properties: { guess: { type: "integer", maximum: 100 } },
    });
  });

  it("throws the run error", async () => {
    const client = fauxClient({
      turns: [{ error: { kind: "provider", message: "model unavailable" } }],
    });

    await expect(makeNode(client).run(input)).rejects.toThrow("model unavailable");
  });

  it("throws when the model calls no tool", async () => {
    const client = fauxClient({ turns: [{ text: "no guess" }] });

    await expect(makeNode(client).run(input)).rejects.toThrow("Expected one tool call, received 0.");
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

    await expect(makeNode(client).run(input)).rejects.toThrow("Expected one tool call, received 2.");
  });

  it("throws the tool's own error text", async () => {
    const client = fauxClient({
      turns: [{ toolCalls: [{ id: "c1", name: "guess_number", args: { guess: "x" } }] }],
    });

    await expect(makeNode(client).run(input)).rejects.toThrow(
      /arguments for tool "guess_number" are invalid/,
    );
  });
});
