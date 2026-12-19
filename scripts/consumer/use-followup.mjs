import { Agent } from "agent-framework";
import { suggestFollowups } from "agent-framework/followup";
import { fauxClient } from "agent-framework/faux";

const conversation = [
  { role: "system", content: [{ type: "text", text: "You are a helper." }] },
  { role: "user", content: [{ type: "text", text: "List two colors." }] },
  {
    role: "assistant",
    content: [{ type: "text", text: "Blue and green." }],
    toolCalls: [],
    stopReason: "stop",
  },
];

const statelessClient = fauxClient({ turns: [{ text: "\"Red and yellow.\"" }] });
const stateless = await suggestFollowups({
  client: statelessClient,
  model: "test-model",
  messages: conversation,
});
if (stateless.suggestion !== "Red and yellow.") {
  throw new Error(`the followup subpath returned ${JSON.stringify(stateless.suggestion)}`);
}
const sent = statelessClient.requests[0];
if (sent === undefined || sent.messages.at(-1)?.role !== "user") {
  throw new Error("the followup request did not end with the instruction message");
}

const client = fauxClient({ turns: [{ text: "Hello!" }, { text: "NONE" }] });
const agent = new Agent({
  system: "You are a helper.",
  client,
  model: "test-model",
});
await agent.run("Hi");
const before = JSON.stringify(agent.messages);
const followup = await agent.suggestFollowup();
if (followup.suggestion !== "") {
  throw new Error(`NONE should produce an empty suggestion, got ${JSON.stringify(followup.suggestion)}`);
}
if (JSON.stringify(agent.messages) !== before) {
  throw new Error("suggestFollowup() changed the agent transcript");
}

console.log(`followup subpath ok: ${stateless.suggestion} | agent NONE handled`);
