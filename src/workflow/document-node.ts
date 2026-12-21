import type { LLMClient } from "../core/client.js";
import { copyMessages, type Message } from "../core/messages.js";
import { defineTool, type AnyTool } from "../tools/definition.js";
import { textResult } from "../tools/results.js";
import { run } from "../runtime/run.js";

const SYSTEM_PROMPT = [
  "Edit the document according to the task in the user message.",
  "Use read_document to inspect the current document, write_document to replace it completely, and edit_document to replace exact text.",
  "Read the document before editing it when you need its contents.",
  "When the document is ready, reply with a short confirmation and do not call any tools.",
].join(" ");

export interface DocumentEditorNodeOptions {
  client: LLMClient;
  model: string;
  document: string;
  /** Context messages placed between the node's system prompt and the task prompt. */
  messages?: readonly Message[];
}

/**
 * One agent turn loop dedicated to editing a single in-memory document.
 *
 * Runs until the model replies without calling a tool, then returns the edited
 * document. Each run starts from the constructor's document, so runs do not
 * share intermediate state.
 */
export class DocumentEditorNode {
  readonly #client: LLMClient;
  readonly #model: string;
  readonly #document: string;
  readonly #messages: Message[];

  constructor(options: DocumentEditorNodeOptions) {
    if (typeof options.document !== "string") {
      throw new TypeError(`new DocumentEditorNode() requires a document string; received ${describeValue(options.document)}.`);
    }
    const messages = options.messages ?? [];
    if (!Array.isArray(messages)) {
      throw new TypeError("DocumentEditorNode messages must be an array.");
    }
    this.#client = options.client;
    this.#model = options.model;
    this.#document = options.document;
    this.#messages = copyMessages(messages);
  }

  async run(prompt: string, options: { signal?: AbortSignal } = {}): Promise<string> {
    const draft = { text: this.#document };
    const result = await run({
      client: this.#client,
      model: this.#model,
      messages: [
        { role: "system", content: [{ type: "text", text: SYSTEM_PROMPT }] },
        ...copyMessages(this.#messages),
        { role: "user", content: [{ type: "text", text: prompt }] },
      ],
      tools: createDocumentTools(draft),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });

    if (result.error !== undefined) throw new Error(result.error.message);
    if (result.stopReason !== "completed") {
      throw new Error(`Document editing stopped with reason "${result.stopReason}".`);
    }
    return draft.text;
  }
}

function createDocumentTools(draft: { text: string }): AnyTool[] {
  const readDocument = defineTool<Record<string, never>>({
    name: "read_document",
    description: "Read the current document text.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    execute: () => textResult(draft.text),
  });

  const writeDocument = defineTool<{ content: string }>({
    name: "write_document",
    description: "Replace the entire document with new content. An empty string empties the document.",
    parameters: {
      type: "object",
      properties: {
        content: { type: "string", description: "Complete replacement text for the document." },
      },
      required: ["content"],
      additionalProperties: false,
    },
    execute: ({ content }, ctx) => {
      ctx.signal?.throwIfAborted();
      draft.text = content;
      return textResult(`Wrote ${content.length} characters to the document.`);
    },
  });

  const editDocument = defineTool<{ old_string: string; new_string: string; replace_all?: boolean }>({
    name: "edit_document",
    description:
      "Replace exact literal text in the document. old_string must be nonempty and must match. " +
      "By default it must occur exactly once; multiple matches are an error. " +
      "Set replace_all to true to replace all non-overlapping matches. new_string may be empty to delete text.",
    parameters: {
      type: "object",
      properties: {
        old_string: { type: "string", minLength: 1, description: "Exact, nonempty text to replace, including whitespace and line endings." },
        new_string: { type: "string", description: "Literal replacement text. An empty string deletes the match." },
        replace_all: { type: "boolean", default: false, description: "Replace all non-overlapping matches. When false, multiple matches are an error." },
      },
      required: ["old_string", "new_string"],
      additionalProperties: false,
    },
    execute: ({ old_string, new_string, replace_all = false }, ctx) => {
      if (old_string.length === 0) throw new Error("old_string must not be empty.");
      const first = draft.text.indexOf(old_string);
      if (first === -1) throw new Error("old_string was not found in the document. No changes were made.");
      if (!replace_all && draft.text.indexOf(old_string, first + 1) !== -1) {
        throw new Error("old_string matches multiple locations. Supply more specific text or set replace_all to true. No changes were made.");
      }
      const parts = replace_all ? draft.text.split(old_string) : undefined;
      const count = parts === undefined ? 1 : parts.length - 1;
      const updated = parts === undefined
        ? draft.text.slice(0, first) + new_string + draft.text.slice(first + old_string.length)
        : parts.join(new_string);
      ctx.signal?.throwIfAborted();
      draft.text = updated;
      return textResult(`Replaced ${count} occurrence${count === 1 ? "" : "s"} in the document.`);
    },
  });

  return [readDocument, writeDocument, editDocument];
}

function describeValue(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  return typeof value;
}
