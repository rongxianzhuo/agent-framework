import type { LLMClient } from "../core/client.js";
import type { AnyTool } from "../tools/definition.js";
import { run } from "../runtime/run.js";

export interface NodeOptions<I> {
  client: LLMClient;
  model: string;
  system: string;
  prompt: (input: I) => string;
  tool: (input: I) => AnyTool;
}

export class Node<I, O> {
  readonly #client: LLMClient;
  readonly #model: string;
  readonly #system: string;
  readonly #prompt: (input: I) => string;
  readonly #tool: (input: I) => AnyTool;

  constructor(options: NodeOptions<I>) {
    this.#client = options.client;
    this.#model = options.model;
    this.#system = options.system;
    this.#prompt = options.prompt;
    this.#tool = options.tool;
  }

  async run(input: I): Promise<O> {
    const result = await run({
      client: this.#client,
      model: this.#model,
      messages: [
        { role: "system", content: [{ type: "text", text: this.#system }] },
        { role: "user", content: [{ type: "text", text: this.#prompt(input) }] },
      ],
      tools: [this.#tool(input)],
      maxTurns: 1,
    });

    if (result.error !== undefined) throw new Error(result.error.message);

    const toolResults = result.messages.filter((message) => message.role === "toolResult");
    if (toolResults.length !== 1) {
      throw new Error(`Expected one tool call, received ${toolResults.length}.`);
    }

    const toolResult = toolResults[0]!;
    if (toolResult.isError) {
      const first = toolResult.content[0];
      throw new Error(first?.type === "text" ? first.text : `The ${toolResult.toolName} call failed.`);
    }

    return toolResult.details as O;
  }
}
