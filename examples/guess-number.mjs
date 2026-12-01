#!/usr/bin/env node
import { randomInt } from "node:crypto";

import { defineTool, jsonResult } from "agent-framework";
import { openaiClient } from "agent-framework/openai";
import { Node } from "agent-framework/workflow";

function guessTool({ minimum, maximum, target }) {
  return defineTool({
    name: "guess_number",
    description: "Submit one integer guess and check it against the hidden number.",
    parameters: {
      type: "object",
      properties: { guess: { type: "integer", minimum, maximum } },
      required: ["guess"],
      additionalProperties: false,
    },
    execute: ({ guess }) => {
      let outcome = "correct";
      if (guess < target) outcome = "too low";
      if (guess > target) outcome = "too high";
      return jsonResult({ guess, outcome });
    },
  });
}

function makeGuessNode({ client, model }) {
  return new Node({
    client,
    model,
    system: "You are playing a number-guessing game. Call guess_number exactly once with an integer near the middle of the range.",
    prompt: ({ minimum, maximum }) => `The hidden number is between ${minimum} and ${maximum}, inclusive.`,
    tool: guessTool,
  });
}

async function playGuessNumber(node) {
  let minimum = 1;
  let maximum = 100;
  const target = randomInt(minimum, maximum + 1);

  for (let round = 1; ; round += 1) {
    const { guess, outcome } = await node.run({ minimum, maximum, target });
    console.log(`Round ${round} [${minimum}, ${maximum}] → ${guess} (${outcome})`);
    if (outcome === "correct") return;
    if (outcome === "too low") minimum = guess + 1;
    else maximum = guess - 1;
  }
}

if (!process.env.OPENAI_API_KEY) {
  console.error("Set OPENAI_API_KEY before running this example.");
  process.exit(1);
}

try {
  const node = makeGuessNode({
    client: openaiClient({ baseURL: process.env.OPENAI_BASE_URL ?? "https://api.deepseek.com" }),
    model: process.env.OPENAI_MODEL ?? "deepseek-flash",
  });
  await playGuessNumber(node);
} catch (error) {
  console.error(`Guessing game stopped. ${error.message}`);
  process.exitCode = 1;
}
