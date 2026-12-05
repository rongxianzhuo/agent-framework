#!/usr/bin/env node
import { openaiClient } from "agent-framework/openai";
import { Node } from "agent-framework/workflow";

if (!process.env.OPENAI_API_KEY) {
  console.error("Set OPENAI_API_KEY before running this example.");
  process.exit(1);
}

const ticket = process.argv.slice(2).join(" ").trim()
  || "All of our subscription renewals were charged twice this morning.";

try {
  const node = new Node({
    client: openaiClient({ baseURL: process.env.OPENAI_BASE_URL ?? "https://api.deepseek.com" }),
    model: process.env.OPENAI_MODEL ?? "deepseek-flash",
    outputTool: {
      name: "route_ticket",
      description: "Return the support team and handling priority.",
      parameters: {
        team: {
          type: "string",
          enum: ["billing", "technical", "account"],
          description: "Billing handles payments and refunds, technical handles product issues, and account handles login and account access.",
        },
        priority: {
          type: "string",
          enum: ["low", "normal", "high"],
          description: "Use low for general questions, normal for routine support, and high for widespread outages or ongoing financial impact.",
        },
      },
    },
  });

  const routing = await node.run(`Triage this support ticket and choose the best team and priority.\n\n${ticket}`);
  console.log(JSON.stringify(routing, null, 2));
} catch (error) {
  console.error(`Ticket triage failed. ${error.message}`);
  process.exitCode = 1;
}
