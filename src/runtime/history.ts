import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Message } from "../core/messages.js";

/** Read a framework transcript; a missing file starts an empty conversation. */
export function loadHistory(path: string): Message[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  const messages: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
  if (!Array.isArray(messages) || !messages.every(message =>
    typeof message === "object" && message !== null && Array.isArray(message.content) &&
    (message.role === "user" || (message.role === "toolResult" &&
      typeof message.toolCallId === "string" && typeof message.toolName === "string") ||
      (message.role === "assistant" && Array.isArray(message.toolCalls))))) {
    throw new Error("History must be a JSON array of non-system framework messages.");
  }
  return (messages as Message[]).map(message => {
    const { role, content } = message;
    if (role === "assistant") return { role, content, toolCalls: message.toolCalls,
      stopReason: message.toolCalls.length > 0 ? "toolUse" : "stop" };
    if (role === "toolResult") return { role, content, toolCallId: message.toolCallId,
      toolName: message.toolName, isError: message.isError === true };
    return { role: "user", content };
  });
}

/** Save the current conversation context, excluding system prompts. */
export async function saveHistory(path: string, messages: readonly Message[]): Promise<void> {
  await writeAtomic(path, serializeHistory(messages));
}

/** Synchronous counterpart for state-changing methods that return before a turn commits. */
export function saveHistorySync(path: string, messages: readonly Message[]): void {
  writeAtomicSync(path, serializeHistory(messages));
}

function serializeHistory(messages: readonly Message[]): string {
  const history = messages.filter(message => message.role !== "system").map(message => {
    const { role, content } = message;
    if (role === "assistant") return { role, content, toolCalls: message.toolCalls };
    if (role === "toolResult") return {
      role,
      content,
      toolCallId: message.toolCallId,
      toolName: message.toolName,
      isError: message.isError === true,
    };
    return { role, content };
  });
  return JSON.stringify(history, null, 2) + "\n";
}

function tempPath(path: string): string {
  return join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
}

function writeError(path: string, error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(`Could not write history file "${path}": ${detail}`, { cause: error });
}

// Write a sibling temporary file and rename it into place, so a failed write
// cannot leave the previous history truncated.
async function writeAtomic(path: string, text: string): Promise<void> {
  const temp = tempPath(path);
  try {
    await writeFile(temp, text, "utf8");
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw writeError(path, error);
  }
}

function writeAtomicSync(path: string, text: string): void {
  const temp = tempPath(path);
  try {
    writeFileSync(temp, text, "utf8");
    renameSync(temp, path);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // The temporary file may never have been created.
    }
    throw writeError(path, error);
  }
}
