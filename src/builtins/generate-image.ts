import { randomUUID } from "node:crypto";
import { rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { defineTool, type ToolDefinition } from "../tools/definition.js";
import { textResult } from "../tools/results.js";
import { createPathResolver, hideResolvedPath, type ResolvedPath } from "./paths.js";
import { compressPng } from "./png-compress.js";
import type { GenerateImageArgs, GenerateImageToolOptions, GeneratedImage } from "./options.js";

const DEFAULT_BASE_URL = "https://api.openai.com/v1";
const DEFAULT_MODEL = "gpt-image-2.6-sunburst";
const DEFAULT_SIZE = "1024x1536";
const TRANSPARENT_PROMPT = "The image has alpha channel and background is transparent.";
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

/** Create an opt-in tool that generates a PNG into its configured rootDir. */
export function createGenerateImageTool(
  options: GenerateImageToolOptions,
): ToolDefinition<GenerateImageArgs> {
  if (options.rootDir === undefined) throw new Error("rootDir is required for generate_image.");
  const toPath = createPathResolver(options.rootDir);
  const baseURL = configured(options.baseURL, DEFAULT_BASE_URL, "baseURL").replace(/\/+$/, "");
  if (baseURL === "") throw new Error("baseURL must include a host.");
  const model = configured(options.model, DEFAULT_MODEL, "model");
  const defaultSize = validateSize(options.size ?? DEFAULT_SIZE);
  const defaultTransparent = options.transparent ?? false;
  const compress = options.compress !== false;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const endpoint = `${baseURL}/images/generations`;
  const apiKey = options.apiKey?.trim() ?? "";

  return defineTool<GenerateImageArgs>({
    name: options.name ?? "generate_image",
    description: `Generate a PNG image from a text prompt with the OpenAI Images API and save it under an automatically generated filename in the configured directory. When the user wants a transparent background, set transparent and clearly describe the subject and transparent background in the prompt.`,
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", minLength: 1, description: "Text description of the image to generate. For a transparent background, clearly describe the subject and that the background should be transparent." },
        size: {
          type: "string",
          pattern: "^[1-9]\\d*x[1-9]\\d*$",
          description: `Image size as WIDTHxHEIGHT, such as ${defaultSize}. Defaults to ${defaultSize}.`,
        },
        transparent: {
          type: "boolean",
          description: `Request a transparent background. Defaults to ${defaultTransparent}. When true, make sure the prompt clearly describes the subject and transparent background.`,
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    execute: async ({ prompt, size: sizeArgument, transparent: transparentArgument }, ctx) => {
      if (prompt.trim() === "") throw new Error("prompt must not be empty.");
      if (apiKey === "") {
        throw new Error("apiKey is required for generate_image.");
      }
      const size = validateSize(sizeArgument ?? defaultSize);
      const transparent = transparentArgument ?? defaultTransparent;
      const fileName = `${randomUUID()}.png`;
      const target = await toPath(fileName);
      await requireParentDirectory(target);
      ctx.signal?.throwIfAborted();

      const raw = await requestImage({
        endpoint,
        apiKey,
        model,
        prompt,
        size,
        transparent,
        fetchImpl,
        signal: ctx.signal,
      });
      const output = compress ? compressPng(raw) : raw;
      await writeAtomically(target, output, ctx.signal);
      const image: GeneratedImage = {
        path: fileName,
        prompt,
        model,
        size,
        transparent,
        compressed: compress,
        originalBytes: raw.length,
        bytes: output.length,
      };
      return options.formatResult === undefined ? imageResult(image) : options.formatResult(image, ctx);
    },
  });
}

function imageResult(image: GeneratedImage) {
  const compression = image.compressed ? `, compressed from ${image.originalBytes} bytes` : "";
  return textResult(
    `Generated a ${image.size} PNG image at ${image.path} (${image.bytes} bytes${compression}).`,
    {
      path: image.path,
      model: image.model,
      size: image.size,
      transparent: image.transparent,
      compressed: image.compressed,
      originalBytes: image.originalBytes,
      bytes: image.bytes,
    },
  );
}

interface ImageRequest {
  endpoint: string;
  apiKey: string;
  model: string;
  prompt: string;
  size: string;
  transparent: boolean;
  fetchImpl: typeof fetch;
  signal: AbortSignal | undefined;
}

async function requestImage(request: ImageRequest): Promise<Buffer> {
  const prompt = request.transparent
    ? `${request.prompt}${/\s$/.test(request.prompt) ? "" : " "}${TRANSPARENT_PROMPT}`
    : request.prompt;
  const body = {
    model: request.model,
    prompt,
    n: 1,
    size: request.size,
    output_format: "png",
    ...(request.transparent ? { background: "transparent" } : {}),
  };
  const init: RequestInit = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${request.apiKey}`,
    },
    body: JSON.stringify(body),
  };
  if (request.signal !== undefined) init.signal = request.signal;

  let response: Response;
  try {
    response = await request.fetchImpl(request.endpoint, init);
  } catch (error) {
    if (request.signal?.aborted) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`OpenAI image request failed: ${detail}`);
  }

  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    if (request.signal?.aborted) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Could not read the OpenAI image response: ${detail}`);
  }
  let payload: unknown;
  if (text.trim() !== "") {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = undefined;
    }
  }

  if (!response.ok) {
    const detail = apiErrorMessage(payload)
      ?? (text.trim().slice(0, 600) || response.statusText);
    throw new Error(`OpenAI image generation failed with HTTP ${response.status}: ${detail || "no response body"}`);
  }
  if (payload === undefined) throw new Error("OpenAI image generation returned an invalid JSON response.");

  const encoded = imageBase64(payload);
  if (encoded === undefined || encoded.trim() === "") {
    throw new Error("OpenAI image generation response did not include image data.");
  }
  const image = Buffer.from(encoded, "base64");
  if (!hasPngHeader(image)) throw new Error("OpenAI image generation did not return a valid PNG image.");
  return image;
}

function imageBase64(payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return undefined;
  const first: unknown = data[0];
  if (typeof first !== "object" || first === null) return undefined;
  const encoded = (first as { b64_json?: unknown }).b64_json;
  return typeof encoded === "string" ? encoded : undefined;
}

function apiErrorMessage(payload: unknown): string | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const error = (payload as { error?: unknown }).error;
  if (typeof error === "string" && error.trim() !== "") return error.trim();
  if (typeof error === "object" && error !== null) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message.trim() !== "") return message.trim();
  }
  return undefined;
}

function hasPngHeader(image: Buffer): boolean {
  return image.length >= 33
    && image.subarray(0, 8).equals(PNG_SIGNATURE)
    && image.readUInt32BE(8) === 13
    && image.toString("ascii", 12, 16) === "IHDR";
}

async function requireParentDirectory(target: ResolvedPath): Promise<void> {
  const parent = dirname(target.absolute);
  const parentDisplay = dirname(target.display);
  const parentPath: ResolvedPath = {
    absolute: parent,
    display: parentDisplay,
    ...(target.root === undefined ? {} : { root: target.root }),
  };
  try {
    const info = await stat(parent);
    if (!info.isDirectory()) throw new Error(`Parent path is not a directory: ${parentDisplay}`);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new Error(`Parent directory does not exist for ${target.display}.`);
    }
    throw hideResolvedPath(error, parentPath);
  }
}

async function writeAtomically(target: ResolvedPath, bytes: Buffer, signal: AbortSignal | undefined): Promise<void> {
  const temporary = `${target.absolute}.${randomUUID()}.tmp`;
  const temporaryPath: ResolvedPath = {
    absolute: temporary,
    display: target.display,
    ...(target.root === undefined ? {} : { root: target.root }),
  };
  try {
    await writeFile(temporary, bytes, {
      flag: "wx",
      ...(signal === undefined ? {} : { signal }),
    });
    signal?.throwIfAborted();
    await rename(temporary, target.absolute);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw hideResolvedPath(hideResolvedPath(error, temporaryPath), target);
  }
}

function validateSize(size: string): string {
  const value = size.trim();
  if (!/^[1-9]\d*x[1-9]\d*$/.test(value)) {
    throw new Error("size must use WIDTHxHEIGHT format, such as 1024x1536.");
  }
  return value;
}

function configured(value: string | undefined, fallback: string, field: string): string {
  if (value === undefined) return fallback;
  const trimmed = value.trim();
  if (trimmed === "") throw new Error(`${field} must not be empty.`);
  return trimmed;
}
