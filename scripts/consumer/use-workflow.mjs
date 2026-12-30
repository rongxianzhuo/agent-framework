import { defineTool, jsonResult } from "agent-framework";
import { fauxClient } from "agent-framework/faux";
import { DocumentEditorNode, Node } from "agent-framework/workflow";

const answer = defineTool({
  name: "answer",
  description: "Return the answer.",
  parameters: {
    type: "object",
    properties: { value: { type: "string" } },
    required: ["value"],
    additionalProperties: false,
  },
  execute: ({ value }) => jsonResult({ value }),
});

const client = fauxClient({
  turns: [{ toolCalls: [{ id: "c1", name: "answer", args: { value: "ok" } }] }],
});

const node = new Node({
  client,
  model: "test-model",
  outputTool: () => answer,
});

const output = await node.run("Question: Is the workflow subpath wired?");
if (output.value !== "ok") throw new Error("the workflow subpath did not return the tool result details");

const textClient = fauxClient({ turns: [{ text: "plain reply" }] });
const textNode = new Node({ client: textClient, model: "test-model" });
const reply = await textNode.run("Say hello.");
if (reply !== "plain reply") throw new Error("the node without an outputTool did not return the final text");
if (textClient.requests[0]?.tools.length !== 0) throw new Error("the node without an outputTool sent tools");

const editorClient = fauxClient({
  turns: [
    { toolCalls: [{ id: "c2", name: "edit_document", args: { old_string: "draft", new_string: "final" } }] },
    { text: "Done." },
  ],
});
const editor = new DocumentEditorNode({
  client: editorClient,
  model: "test-model",
  document: "draft",
});
const document = await editor.run("Change draft to final.");
if (document !== "final") throw new Error("the document editor node did not return the edited document");
console.log(`workflow subpath ok: ${output.value} | text: ${reply} | document: ${document}`);
