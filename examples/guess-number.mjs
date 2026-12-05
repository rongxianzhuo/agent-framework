#!/usr/bin/env node
import { randomInt } from "node:crypto";

import { openaiClient } from "agent-framework/openai";
import { Node } from "agent-framework/workflow";

if (!process.env.OPENAI_API_KEY) {
  console.error("Set OPENAI_API_KEY before running this example.");
  process.exit(1);
}

try {
  const node = new Node({
    client: openaiClient({ baseURL: process.env.OPENAI_BASE_URL ?? "https://api.deepseek.com" }),
    model: process.env.OPENAI_MODEL ?? "deepseek-flash",
    system: "You are playing a number-guessing game. Call guess_number exactly once with an integer near the middle of the range.",
    outputTool: {
      name: "guess_number",
      description: "Submit one integer guess within the current range.",
      parameters: { guess: { type: "integer" } },
    },
  });

  let minimum = 1;
  let maximum = 100;
  const target = randomInt(minimum, maximum + 1);

  for (let round = 1; ; round += 1) {
    const guess = await node.run(`The hidden number is between ${minimum} and ${maximum}, inclusive.`);
    let outcome = "correct";
    if (guess < target) outcome = "too low";
    if (guess > target) outcome = "too high";
    console.log(`Round ${round} [${minimum}, ${maximum}] → ${guess} (${outcome})`);
    if (outcome === "correct") break;
    if (outcome === "too low") minimum = Math.max(minimum, guess + 1);
    else maximum = Math.min(maximum, guess - 1);
  }
} catch (error) {
  console.error(`Guessing game stopped. ${error.message}`);
  process.exitCode = 1;
}
