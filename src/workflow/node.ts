import type { LLMClient } from "../core/client.js";
import type { JSONSchema } from "../core/schema.js";
import { defineTool, type AnyTool } from "../tools/definition.js";
import { jsonResult } from "../tools/results.js";
import { run } from "../runtime/run.js";

const SYSTEM_PROMPT = "Complete the task described in the user message.";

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
  /**
   * Tool whose validated arguments become the node's output. Omit it to return
   * the model's final reply text instead; in that mode use `Node<string>`.
   */
  outputTool?: NodeOutputTool | ((prompt: string) => AnyTool | NodeOutputTool);
}

/**
 * One bounded model turn. With `outputTool`, `run` returns the tool result's
 * details; without it, `run` returns the final assistant text. Text mode should
 * be typed `Node<string>`.
 */
export class Node<O> {
  readonly #client: LLMClient;
  readonly #model: string;
  readonly #outputTool: ((prompt: string) => AnyTool | NodeOutputTool) | undefined;

  constructor(options: NodeOptions) {
    this.#client = options.client;
    this.#model = options.model;
    const { outputTool } = options;
    this.#outputTool = outputTool === undefined
      ? undefined
      : typeof outputTool === "function"
        ? outputTool
        : () => outputTool;
  }

  async run(prompt: string): Promise<O> {
    const outputTool = this.#outputTool?.(prompt);
    if (this.#outputTool !== undefined && outputTool === undefined) {
      throw new Error("The outputTool callback returned no tool.");
    }

    const result = await run({
      client: this.#client,
      model: this.#model,
      messages: [
        { role: "system", content: [{ type: "text", text: SYSTEM_PROMPT }] },
        { role: "user", content: [{ type: "text", text: prompt }] },
      ],
      tools: outputTool === undefined ? [] : [resolveTool(outputTool)],
      maxTurns: 1,
    });

    if (result.error !== undefined) throw new Error(result.error.message);

    if (this.#outputTool === undefined) {
      const reply = result.messages.at(-1);
      if (reply?.role !== "assistant") {
        throw new Error("The node finished without a final assistant reply.");
      }
      return reply.content.map((block) => (block.type === "text" ? block.text : "")).join("") as O;
    }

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
