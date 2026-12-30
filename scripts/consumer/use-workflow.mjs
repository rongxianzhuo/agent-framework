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
const textNode = new Node({
  client: textClient,
  model: "test-model",
  system: "You are a plain-text assistant.",
});
const reply = await textNode.run("Say hello.");
if (reply !== "plain reply") throw new Error("the node without an outputTool did not return the final text");
if (textClient.requests[0]?.tools.length !== 0) throw new Error("the node without an outputTool sent tools");
const textSystem = textClient.requests[0]?.messages[0];
if (textSystem?.role !== "system" || textSystem.content[0]?.text !== "You are a plain-text assistant.") {
  throw new Error("the node did not use its custom system prompt");
}

const abortClient = fauxClient({ turns: [{ text: "should not run" }] });
const abortNode = new Node({ client: abortClient, model: "test-model" });
const abortController = new AbortController();
abortController.abort();
let aborted = false;
try {
  await abortNode.run("Should not run.", { signal: abortController.signal });
} catch {
  aborted = true;
}
if (!aborted) throw new Error("the node did not reject after the signal was aborted");
if (abortClient.requests.length !== 0) throw new Error("the node called the model after the signal was aborted");

const lookup = defineTool({
  name: "lookup",
  description: "Look up a value.",
  parameters: {
    type: "object",
    properties: { value: { type: "string" } },
    required: ["value"],
    additionalProperties: false,
  },
  execute: ({ value }) => jsonResult({ value }),
});

const multiClient = fauxClient({
  turns: [
    { toolCalls: [{ id: "m1", name: "lookup", args: { value: "one" } }] },
    { toolCalls: [{ id: "m2", name: "lookup", args: { value: "two" } }] },
    { toolCalls: [{ id: "m3", name: "finish", args: { value: "done" } }] },
    { text: "should not be requested" },
  ],
});
const multiNode = new Node({
  client: multiClient,
  model: "test-model",
  outputTool: {
    name: "finish",
    description: "Submit the final value.",
    parameters: { value: { type: "string" } },
  },
});
multiNode.registerTool(lookup);
const multiOutput = await multiNode.run("Use the tools and finish.");
if (multiOutput !== "done") throw new Error("the node did not return the output of its terminal tool");
if (multiClient.requests.length !== 3) throw new Error("the node did not stop after its output tool was called");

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
console.log(`workflow subpath ok: ${output.value} | text: ${reply} | tool: ${multiOutput} | aborted: ${aborted} | document: ${document}`);
