import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Agent, executeTool, textResult } from "../../src/index.js";
import {
  createGenerateImageTool,
  type GenerateImageArgs,
  type GenerateImageToolOptions,
  type GeneratedImage,
} from "../../src/tools.js";
import { fauxClient } from "../../src/faux.js";

const prefix = resolve(tmpdir(), "agent-framework-image-tool-");
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j5E8AAAAASUVORK5CYII=",
  "base64",
);
const ctx = { callId: "test", turn: 1 };
let directory: string;

beforeAll(async () => {
  directory = await mkdtemp(prefix);
});

afterAll(async () => {
  if (directory === undefined) return;
  if (!resolve(directory).startsWith(prefix)) throw new Error("Unexpected fixture directory");
  await rm(directory, { recursive: true, force: true });
});

interface CapturedRequest {
  url: string;
  init: RequestInit | undefined;
}

function imageFetch(
  captured: CapturedRequest[],
  response: () => Response = () => new Response(JSON.stringify({
    data: [{ b64_json: png.toString("base64") }],
  }), { status: 200, headers: { "content-type": "application/json" } }),
): typeof fetch {
  return async (input, init) => {
    captured.push({ url: String(input), init });
    return response();
  };
}

function requestBody(captured: CapturedRequest): Record<string, unknown> {
  expect(typeof captured.init?.body).toBe("string");
  return JSON.parse(captured.init!.body as string) as Record<string, unknown>;
}

function outputPath(result: { details?: unknown }): string {
  const details = result.details as { path?: unknown };
  expect(typeof details.path).toBe("string");
  return details.path as string;
}

async function listFiles(): Promise<string[]> {
  return (await readdir(directory)).sort();
}

describe("createGenerateImageTool", () => {
  it("posts the expected request and compresses the returned PNG by default", async () => {
    const captured: CapturedRequest[] = [];
    const controller = new AbortController();
    const tool = createGenerateImageTool({
      apiKey: "test-key",
      fetch: imageFetch(captured),
      rootDir: directory,
    });
    const result = await tool.execute({ prompt: "a red fox" }, { ...ctx, signal: controller.signal });

    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe("https://api.openai.com/v1/images/generations");
    expect(captured[0]!.init?.method).toBe("POST");
    expect(captured[0]!.init?.signal).toBe(controller.signal);
    const headers = new Headers(captured[0]!.init?.headers);
    expect(headers.get("authorization")).toBe("Bearer test-key");
    expect(headers.get("content-type")).toBe("application/json");
    expect(requestBody(captured[0]!)).toEqual({
      model: "gpt-image-2.6-sunburst",
      prompt: "a red fox",
      n: 1,
      size: "1024x1536",
      output_format: "png",
    });

    const fileName = outputPath(result);
    expect(fileName).toMatch(/^[0-9a-f-]+\.png$/);
    expect(fileName.includes(directory)).toBe(false);
    const bytes = await readFile(join(directory, fileName));
    expect(bytes.subarray(0, 8)).toEqual(png.subarray(0, 8));
    expect(bytes[25]).toBe(3);
    expect(result.content[0]).toEqual({
      type: "text",
      text: expect.stringContaining(`at ${fileName} (${bytes.length} bytes, compressed from ${png.length} bytes)`),
    });
    expect(result.details).toMatchObject({
      path: fileName,
      model: "gpt-image-2.6-sunburst",
      size: "1024x1536",
      transparent: false,
      compressed: true,
      originalBytes: png.length,
      bytes: bytes.length,
    });
  });

  it("keeps the API PNG unchanged when compression is disabled", async () => {
    const captured: CapturedRequest[] = [];
    const tool = createGenerateImageTool({
      apiKey: "test-key",
      fetch: imageFetch(captured),
      rootDir: directory,
      compress: false,
    });
    const result = await tool.execute({ prompt: "a fox" }, ctx);
    const fileName = outputPath(result);
    expect(await readFile(join(directory, fileName))).toEqual(png);
    expect(result.content[0]).toEqual({
      type: "text",
      text: `Generated a 1024x1536 PNG image at ${fileName} (${png.length} bytes).`,
    });
    expect(result.details).toMatchObject({ compressed: false, originalBytes: png.length, bytes: png.length });
  });

  it("supports custom endpoint and model settings plus per-call size and transparency", async () => {
    const captured: CapturedRequest[] = [];
    const tool = createGenerateImageTool({
      apiKey: "test-key",
      baseURL: "https://images.example.test/v1///",
      model: "custom-image-model",
      transparent: true,
      fetch: imageFetch(captured),
      rootDir: directory,
    });
    await tool.execute({ prompt: "a logo", transparent: false, size: "512x512" }, ctx);
    expect(captured[0]!.url).toBe("https://images.example.test/v1/images/generations");
    expect(requestBody(captured[0]!)).toEqual({
      model: "custom-image-model",
      prompt: "a logo",
      n: 1,
      size: "512x512",
      output_format: "png",
    });

    await tool.execute({ prompt: "a sticker" }, ctx);
    expect(requestBody(captured[1]!)).toEqual({
      model: "custom-image-model",
      prompt: "a sticker The image has alpha channel and background is transparent.",
      n: 1,
      size: "1024x1536",
      output_format: "png",
      background: "transparent",
    });
  });

  it("lets callers customize the returned tool result", async () => {
    const captured: CapturedRequest[] = [];
    let received: GeneratedImage | undefined;
    const tool = createGenerateImageTool({
      apiKey: "test-key",
      fetch: imageFetch(captured),
      rootDir: directory,
      formatResult: async (image, context) => {
        received = image;
        expect(context).toBe(ctx);
        return textResult(`Saved ${image.path}`, { custom: image.path, byteCount: image.bytes });
      },
    });
    const result = await tool.execute({ prompt: "a custom fox", size: "512x512" }, ctx);
    const fileName = received!.path;
    expect(fileName).toMatch(/^[0-9a-f-]+\.png$/);
    expect(received).toEqual({
      path: fileName,
      prompt: "a custom fox",
      model: "gpt-image-2.6-sunburst",
      size: "512x512",
      transparent: false,
      compressed: true,
      originalBytes: png.length,
      bytes: (await readFile(join(directory, fileName))).length,
    });
    expect(result).toEqual({
      content: [{ type: "text", text: `Saved ${fileName}` }],
      details: { custom: fileName, byteCount: received!.bytes },
    });
    expect(captured).toHaveLength(1);
  });

  it("uses only explicit options and never reads environment variables", async () => {
    const previousKey = process.env["OPENAI_IMAGE_API_KEY"];
    const previousBaseURL = process.env["OPENAI_IMAGE_BASE_URL"];
    const previousOpenAIKey = process.env["OPENAI_API_KEY"];
    process.env["OPENAI_IMAGE_API_KEY"] = "process-key";
    process.env["OPENAI_IMAGE_BASE_URL"] = "https://process.example.test/v1";
    process.env["OPENAI_API_KEY"] = "process-openai-key";
    try {
      const captured: CapturedRequest[] = [];
      const withOptions = createGenerateImageTool({
        rootDir: directory,
        apiKey: "option-key",
        baseURL: "https://option.example.test/v1",
        fetch: imageFetch(captured),
      });
      await withOptions.execute({ prompt: "from options" }, ctx);
      expect(captured[0]!.url).toBe("https://option.example.test/v1/images/generations");
      expect(new Headers(captured[0]!.init?.headers).get("authorization")).toBe("Bearer option-key");

      const defaults = createGenerateImageTool({
        rootDir: directory,
        apiKey: "default-key",
        fetch: imageFetch(captured),
      });
      await defaults.execute({ prompt: "default endpoint" }, ctx);
      expect(captured[1]!.url).toBe("https://api.openai.com/v1/images/generations");
      expect(new Headers(captured[1]!.init?.headers).get("authorization")).toBe("Bearer default-key");

      const noKey = createGenerateImageTool({ rootDir: directory, fetch: imageFetch(captured) });
      await expect(noKey.execute({ prompt: "missing key" }, ctx)).rejects.toThrow("apiKey is required");
      expect(captured).toHaveLength(2);
    } finally {
      for (const [name, previous] of [
        ["OPENAI_IMAGE_API_KEY", previousKey],
        ["OPENAI_IMAGE_BASE_URL", previousBaseURL],
        ["OPENAI_API_KEY", previousOpenAIKey],
      ] as const) {
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
      }
    }
  });

  it("reports API failures and malformed image responses without writing a file", async () => {
    const before = await listFiles();
    const errorTool = createGenerateImageTool({
      apiKey: "test-key",
      fetch: imageFetch([], () => new Response(JSON.stringify({ error: { message: "invalid key" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      })),
      rootDir: directory,
    });
    await expect(errorTool.execute({ prompt: "a fox" }, ctx))
      .rejects.toThrow("HTTP 401: invalid key");

    const emptyTool = createGenerateImageTool({
      apiKey: "test-key",
      fetch: imageFetch([], () => new Response(JSON.stringify({ data: [] }), { status: 200 })),
      rootDir: directory,
    });
    await expect(emptyTool.execute({ prompt: "a fox" }, ctx))
      .rejects.toThrow("did not include image data");

    const badPngTool = createGenerateImageTool({
      apiKey: "test-key",
      fetch: imageFetch([], () => new Response(JSON.stringify({
        data: [{ b64_json: Buffer.from("not a png").toString("base64") }],
      }), { status: 200 })),
      rootDir: directory,
    });
    await expect(badPngTool.execute({ prompt: "a fox" }, ctx))
      .rejects.toThrow("valid PNG");
    expect(await listFiles()).toEqual(before);
  });

  it("checks the output directory before calling the API", async () => {
    const captured: CapturedRequest[] = [];
    const tool = createGenerateImageTool({
      apiKey: "test-key",
      fetch: imageFetch(captured),
      rootDir: join(directory, "missing-root"),
    });
    await expect(tool.execute({ prompt: "x" }, ctx)).rejects.toThrow("Parent directory does not exist");
    expect(captured).toHaveLength(0);
  });

  it("requires an API key and respects pre-aborted cancellation", async () => {
    const captured: CapturedRequest[] = [];
    const noKey = createGenerateImageTool({ apiKey: "", fetch: imageFetch(captured), rootDir: directory });
    await expect(noKey.execute({ prompt: "x" }, ctx)).rejects.toThrow("apiKey is required");

    const controller = new AbortController();
    controller.abort();
    const tool = createGenerateImageTool({ apiKey: "test-key", fetch: imageFetch(captured), rootDir: directory });
    await expect(tool.execute({ prompt: "x" }, { ...ctx, signal: controller.signal }))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(captured).toHaveLength(0);
  });

  it("validates configuration and does not expose path or compression as model arguments", async () => {
    expect(() => createGenerateImageTool({} as GenerateImageToolOptions)).toThrow("rootDir");
    expect(() => createGenerateImageTool({ rootDir: directory, size: "large" })).toThrow("WIDTHxHEIGHT");
    expect(() => createGenerateImageTool({ rootDir: directory, model: " " })).toThrow("model must not be empty");
    expect(() => createGenerateImageTool({ rootDir: directory, baseURL: " " })).toThrow("baseURL must not be empty");

    const captured: CapturedRequest[] = [];
    const tool = createGenerateImageTool({
      name: "draw_picture",
      timeoutMs: 5000,
      apiKey: "test-key",
      fetch: imageFetch(captured),
      rootDir: directory,
    });
    expect([tool.name, tool.timeoutMs]).toEqual(["draw_picture", 5000]);
    expect(Object.keys(tool.parameters.properties!)).toEqual(["prompt", "size", "transparent"]);
    expect(tool.description).toContain("clearly describe the subject and transparent background in the prompt");
    expect(tool.parameters.properties!["prompt"]).toMatchObject({
      description: expect.stringContaining("background should be transparent"),
    });
    expect(tool.parameters.properties!["transparent"]).toMatchObject({
      description: expect.stringContaining("prompt clearly describes the subject and transparent background"),
    });
    for (const extra of [{ path: "x.png" }, { compress: false }]) {
      const outcome = await executeTool(tool, {
        id: "test",
        name: tool.name,
        args: { prompt: "x", ...extra },
      }, ctx);
      expect(outcome.error?.kind).toBe("invalidToolCall");
    }
    expect(captured).toHaveLength(0);
  });

  it("runs as a built-in tool inside an Agent and returns the generated filename", async () => {
    const captured: CapturedRequest[] = [];
    const agent = new Agent({
      client: fauxClient({ turns: [
        { toolCalls: [{ id: "img", name: "generate_image", args: { prompt: "a fox" } satisfies GenerateImageArgs }] },
        { text: "Generated the image." },
      ] }),
      model: "test",
      system: "Generate images when asked.",
      tools: [createGenerateImageTool({
        apiKey: "test-key",
        fetch: imageFetch(captured),
        rootDir: directory,
      })],
    });
    const result = await agent.run("Draw a fox.");
    expect(result.stopReason).toBe("completed");
    expect(captured).toHaveLength(1);
    const toolMessage = result.messages.find(message => message.role === "toolResult");
    expect(toolMessage?.isError).toBe(false);
    const fileName = (toolMessage?.details as { path?: string } | undefined)?.path;
    expect(fileName).toMatch(/^[0-9a-f-]+\.png$/);
    expect(await readFile(join(directory, fileName!))).toBeDefined();
  });
});
