import type { LLMClient } from "../core/client.js";
import type { JSONSchema } from "../core/schema.js";
import type { RunHooks } from "../runtime/hooks.js";
import { defineTool, type AnyTool } from "../tools/definition.js";
import { jsonResult } from "../tools/results.js";
import { run } from "../runtime/run.js";

const DEFAULT_SYSTEM_PROMPT = "Complete the task described in the user message.";
const OUTPUT_STOP_REPLY = "The output tool call has been recorded.";

/** A terminal tool whose validated arguments supply the node's output. */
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
   * Complete system prompt. It is sent unchanged. Omit it to use the node's
   * default prompt, which includes guidance for registered tools.
   */
  system?: string;
  /**
   * Tool that supplies the node's output. Calling it ends the node. Omit it to
   * return the model's final reply text instead; in that mode use `Node<string>`.
   */
  outputTool?: NodeOutputTool | ((prompt: string) => AnyTool | NodeOutputTool);
  /**
   * Ordinary tools available to the model. Unlike `outputTool`, they do not
   * supply the node's output, and the node can call them over multiple turns.
   */
  tools?: readonly AnyTool[];
}

/**
 * A workflow node that runs the model with optional ordinary tools and no turn
 * limit. With `outputTool`, the node stops when that tool is called and returns
 * its structured result; without it, the node returns the final assistant text.
 * Text mode should be typed `Node<string>`.
 */
export class Node<O> {
  readonly #client: LLMClient;
  readonly #model: string;
  readonly #system: string | undefined;
  readonly #tools: AnyTool[] = [];
  readonly #outputTool: ((prompt: string) => AnyTool | NodeOutputTool) | undefined;

  constructor(options: NodeOptions) {
    this.#client = options.client;
    this.#model = options.model;
    this.#system = options.system;
    const { outputTool } = options;
    this.#outputTool = outputTool === undefined
      ? undefined
      : typeof outputTool === "function"
        ? outputTool
        : () => outputTool;
    for (const tool of options.tools ?? []) this.registerTool(tool);
  }

  /** Register an ordinary tool after construction. */
  registerTool(tool: AnyTool): this {
    if (this.#tools.some((registered) => registered.name === tool.name)) {
      throw new Error(`Duplicate tool name "${tool.name}".`);
    }
    this.#tools.push(tool);
    return this;
  }

  /**
   * Run the node. Passing `{ signal }` cancels the in-flight model call and
   * running tools; an aborted run rejects with the run's cancellation error.
   */
  async run(prompt: string, options: { signal?: AbortSignal } = {}): Promise<O> {
    const requestedOutput = this.#outputTool?.(prompt);
    if (this.#outputTool !== undefined && requestedOutput === undefined) {
      throw new Error("The outputTool callback returned no tool.");
    }
    const output = requestedOutput === undefined ? undefined : resolveTool(requestedOutput);
    const registeredTools = [...this.#tools];
    const tools = output === undefined ? registeredTools : [...registeredTools, output];

    const names = new Set<string>();
    for (const tool of tools) {
      if (names.has(tool.name)) throw new Error(`Duplicate tool name "${tool.name}".`);
      names.add(tool.name);
    }

    const toolInstruction = registeredTools.length === 0 ? "" : " Use the available tools as needed.";
    const outputInstruction = output === undefined || registeredTools.length === 0
      ? ""
      : ` When you have the final result, call the ${output.name} tool.`;
    const systemPrompt = this.#system ?? `${DEFAULT_SYSTEM_PROMPT}${toolInstruction}${outputInstruction}`;

    let outputDetails: unknown;
    let outputSeen = false;
    let outputFailure: string | undefined;

    const hooks: RunHooks | undefined = output === undefined
      ? undefined
      : {
          onAfterTools: ({ results }) => {
            const outputResults = results.filter((result) => result.toolName === output.name);
            if (outputResults.length === 0) return;
            if (outputResults.length > 1) {
              outputFailure = `Expected exactly one output tool call, received ${outputResults.length}.`;
              return { reply: OUTPUT_STOP_REPLY };
            }
            const result = outputResults[0]!;
            if (result.isError) {
              const first = result.content[0];
              outputFailure = first?.type === "text" ? first.text : `The ${result.toolName} call failed.`;
              return { reply: OUTPUT_STOP_REPLY };
            }
            outputDetails = result.details;
            outputSeen = true;
            return { reply: OUTPUT_STOP_REPLY };
          },
        };

    const result = await run({
      client: this.#client,
      model: this.#model,
      messages: [
        { role: "system", content: [{ type: "text", text: systemPrompt }] },
        { role: "user", content: [{ type: "text", text: prompt }] },
      ],
      tools,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(hooks === undefined ? {} : { hooks }),
    });

    if (result.error !== undefined) throw new Error(result.error.message);

    if (output !== undefined) {
      if (outputFailure !== undefined) throw new Error(outputFailure);
      if (!outputSeen) throw new Error(`The node finished without calling its output tool "${output.name}".`);
      return outputDetails as O;
    }

    const reply = result.messages.at(-1);
    if (reply?.role !== "assistant") {
      throw new Error("The node finished without a final assistant reply.");
    }
    return reply.content.map((block) => (block.type === "text" ? block.text : "")).join("") as O;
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
