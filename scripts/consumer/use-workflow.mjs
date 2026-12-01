import { defineTool, jsonResult } from "agent-framework";
import { fauxClient } from "agent-framework/faux";
import { Node } from "agent-framework/workflow";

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
  system: "Answer once.",
  prompt: (input) => `Question: ${input.question}`,
  tool: () => answer,
});

const output = await node.run({ question: "Is the workflow subpath wired?" });
if (output.value !== "ok") throw new Error("the workflow subpath did not return the tool result details");
console.log(`workflow subpath ok: ${output.value}`);
