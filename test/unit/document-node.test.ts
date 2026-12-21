import { describe, expect, it } from "vitest";

import { fauxClient } from "../../src/faux.js";
import type { Message } from "../../src/index.js";
import { DocumentEditorNode } from "../../src/workflow.js";

function makeNode(client: ReturnType<typeof fauxClient>, document = "Original document.") {
  return new DocumentEditorNode({ client, model: "test-model", document });
}

describe("DocumentEditorNode", () => {
  it("exposes read, write and edit tools and returns the edited document after the final reply", async () => {
    const client = fauxClient({
      turns: [
        { toolCalls: [{ id: "c1", name: "read_document", args: {} }] },
        {
          toolCalls: [{
            id: "c2",
            name: "edit_document",
            args: { old_string: "Original", new_string: "Edited" },
          }],
        },
        { text: "Done editing." },
      ],
    });

    const output = await makeNode(client).run("Replace Original with Edited.");

    expect(output).toBe("Edited document.");
    expect(client.requests).toHaveLength(3);
    expect(client.requests[0]?.tools.map((tool) => tool.name)).toEqual([
      "read_document",
      "write_document",
      "edit_document",
    ]);
    expect(client.requests[0]?.model).toBe("test-model");
    const readResult = client.requests[1]?.messages.find((message) => message.role === "toolResult");
    expect(readResult?.content).toEqual([{ type: "text", text: "Original document." }]);
    expect(client.requests[1]?.messages.at(-1)?.role).toBe("toolResult");
  });

  it("sends configured context messages before the task prompt", async () => {
    const context: Message[] = [
      { role: "system", content: [{ type: "text", text: "Project context." }] },
      { role: "user", content: [{ type: "text", text: "Question." }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "Answer." }],
        toolCalls: [],
        stopReason: "stop",
      },
    ];
    const expected = structuredClone(context);
    const client = fauxClient({ turns: [{ text: "Done." }] });
    const node = new DocumentEditorNode({
      client,
      model: "test-model",
      document: "draft",
      messages: context,
    });
    context.length = 0;

    await node.run("Edit the document.");

    const sent = client.requests[0]?.messages ?? [];
    expect(sent[0]?.role).toBe("system");
    expect(sent.slice(1, -1)).toEqual(expected);
    expect(sent.at(-1)).toEqual({
      role: "user",
      content: [{ type: "text", text: "Edit the document." }],
    });
  });

  it("replaces the whole document with write_document", async () => {
    const client = fauxClient({
      turns: [
        {
          toolCalls: [{
            id: "c1",
            name: "write_document",
            args: { content: "Completely new document." },
          }],
        },
        { text: "Rewritten." },
      ],
    });

    await expect(makeNode(client).run("Rewrite the document.")).resolves.toBe("Completely new document.");
  });

  it("returns an edit failure to the model so it can retry", async () => {
    const client = fauxClient({
      turns: [
        {
          toolCalls: [{
            id: "c1",
            name: "edit_document",
            args: { old_string: "missing", new_string: "unused" },
          }],
        },
        {
          toolCalls: [{
            id: "c2",
            name: "edit_document",
            args: { old_string: "Original", new_string: "Fixed" },
          }],
        },
        { text: "Fixed it." },
      ],
    });

    await expect(makeNode(client).run("Fix the text.")).resolves.toBe("Fixed document.");
    const failedResult = client.requests[1]?.messages.find((message) => message.role === "toolResult");
    expect(failedResult?.isError).toBe(true);
    expect(failedResult?.content).toEqual([
      {
        type: "text",
        text: 'Tool "edit_document" failed: old_string was not found in the document. No changes were made.',
      },
    ]);
  });

  it("allows more than ten tool-calling turns", async () => {
    const turns = Array.from({ length: 12 }, (_, index) => ({
      toolCalls: [{ id: `c${index}`, name: "read_document", args: {} }],
    }));
    const client = fauxClient({ turns: [...turns, { text: "Finished." }] });

    await expect(makeNode(client, "Long task.").run("Do the task.")).resolves.toBe("Long task.");
    expect(client.requests).toHaveLength(13);
  });

  it("starts each run from the constructor's document", async () => {
    const client = fauxClient({
      turns: [
        {
          toolCalls: [{
            id: "c1",
            name: "edit_document",
            args: { old_string: "draft", new_string: "edited" },
          }],
        },
        { text: "Edited." },
        { toolCalls: [{ id: "c2", name: "read_document", args: {} }] },
        { text: "Read." },
      ],
    });
    const node = makeNode(client, "draft");

    await expect(node.run("Edit the document.")).resolves.toBe("edited");
    await expect(node.run("Inspect the document.")).resolves.toBe("draft");
    const secondRead = client.requests[3]?.messages.find((message) => message.role === "toolResult");
    expect(secondRead?.content).toEqual([{ type: "text", text: "draft" }]);
  });

  it("throws the run error and does not return a partial document", async () => {
    const client = fauxClient({
      turns: [{ error: { kind: "provider", message: "model unavailable" } }],
    });

    await expect(makeNode(client).run("Edit.")).rejects.toThrow("model unavailable");
  });

  it("throws when the run is cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const client = fauxClient({ turns: [] });

    await expect(makeNode(client).run("Edit.", { signal: controller.signal })).rejects.toThrow(/cancelled/);
    expect(client.requests).toHaveLength(0);
  });

  it("validates that document is a string", () => {
    expect(
      () => new DocumentEditorNode({
        client: fauxClient({ turns: [] }),
        model: "test-model",
        document: 42 as unknown as string,
      }),
    ).toThrow("requires a document string");
    expect(
      () => new DocumentEditorNode({
        client: fauxClient({ turns: [] }),
        model: "test-model",
        document: "draft",
        messages: "nope" as unknown as Message[],
      }),
    ).toThrow("messages must be an array");
  });
});
