import type { LLMClient } from "../core/client.js";
import type { JSONSchema } from "../core/schema.js";
import { defineTool, type AnyTool } from "../tools/definition.js";
import { jsonResult } from "../tools/results.js";
import { run } from "../runtime/run.js";

/** A tool whose validated arguments supply the node's output. */
export interface NodeOutputTool {
  name: string;
  description: string;
  /** Required output fields. A single field is returned as its value. */
  parameters: Readonly<Record<string, JSONSchema>>;
  execute?: never;
}

export interface NodeOptions {
  client: LLMClient;
  model: string;
  system: string;
  outputTool: NodeOutputTool | ((prompt: string) => AnyTool | NodeOutputTool);
}

export class Node<O> {
  readonly #client: LLMClient;
  readonly #model: string;
  readonly #system: string;
  readonly #outputTool: (prompt: string) => AnyTool | NodeOutputTool;

  constructor(options: NodeOptions) {
    this.#client = options.client;
    this.#model = options.model;
    this.#system = options.system;
    const { outputTool } = options;
    this.#outputTool = typeof outputTool === "function" ? outputTool : () => outputTool;
  }

  async run(prompt: string): Promise<O> {
    const result = await run({
      client: this.#client,
      model: this.#model,
      messages: [
        { role: "system", content: [{ type: "text", text: this.#system }] },
        { role: "user", content: [{ type: "text", text: prompt }] },
      ],
      tools: [resolveTool(this.#outputTool(prompt))],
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

function resolveTool(tool: AnyTool | NodeOutputTool): AnyTool {
  if (tool.execute !== undefined) return tool;

  const { name, description, parameters } = tool;
  const properties = { ...parameters };
  const required = Object.keys(properties);

  return defineTool<Record<string, unknown>>({
    name,
    description,
    parameters: { type: "object", properties, required, additionalProperties: false },
    execute: (args) => jsonResult(required.length === 1 ? args[required[0]!] : args),
  });
}
