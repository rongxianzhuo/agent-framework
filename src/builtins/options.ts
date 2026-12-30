import type { ToolResult } from "../core/messages.js";
import type { CodeSandbox } from "../sandbox/types.js";
import type { ToolContext } from "../tools/definition.js";

/** Name and timeout options shared by built-in tools. */
export interface ReadToolOptions {
  /** Override the tool's default name. */
  name?: string;
  /** Optional per-call timeout; cancellation uses the existing tool executor. */
  timeoutMs?: number;
  /**
   * When set, `path` is resolved against this directory and must stay inside it.
   * Omit it to keep requiring absolute paths.
   */
  rootDir?: string;
}

/** Text-reader configuration, controlled by the developer rather than the model. */
export interface ReadFileToolOptions extends ReadToolOptions {
  /** Maximum file size in bytes. Omit for no limit; zero allows only empty files. */
  maxBytes?: number;
}

/** Writer factories accept the same optional name, timeout and rootDir settings. */
export type WriteFileToolOptions = ReadToolOptions;

/** Editor factories accept the same optional name, timeout and rootDir settings. */
export type EditFileToolOptions = ReadToolOptions;

/** Literal text replacement in an existing UTF-8 file. */
export interface EditFileArgs {
  file_path: string;
  old_string: string;
  new_string: string;
  /** Replace all non-overlapping occurrences; defaults to false. */
  replace_all?: boolean;
}

/** UTF-8 text to create or overwrite at a path. */
export interface WriteFileArgs {
  path: string;
  content: string;
}

/** Both readers take a file path, absolute or relative to the configured rootDir. */
export interface ReadPathArgs {
  path: string;
}

/** A directory whose immediate entries should be listed. */
export interface ListDirectoryArgs {
  path: string;
}

/** Directory-listing configuration, including how much of a long listing to show. */
export interface ListDirectoryToolOptions extends ReadToolOptions {
  /** Maximum entries to return. Omit for no limit; zero lists nothing but the count. */
  maxEntries?: number;
}

/** Read all text, or skip zero-based lines and return at most limit lines. */
export type ReadFileArgs = ReadPathArgs & (
  | { offset?: never; limit?: never }
  | { offset: number; limit: number }
);

/** OpenAI image-generation configuration for the built-in image tool. */
export interface GenerateImageToolOptions extends Omit<ReadToolOptions, "rootDir"> {
  /** Absolute directory where generated PNGs are saved. Required because the model does not choose a path. */
  rootDir: string;
  /**
   * API key supplied by the caller. Environment variables and dotenv files are
   * never read; generation fails when this is missing or blank.
   */
  apiKey?: string;
  /** Base URL up to and including the version segment. Defaults to https://api.openai.com/v1. */
  baseURL?: string;
  /** Image model name. Defaults to gpt-image-2.6-sunburst. */
  model?: string;
  /** Default WIDTHxHEIGHT image size. Defaults to 1024x1536. */
  size?: string;
  /** Ask for a transparent background by default. Defaults to false. */
  transparent?: boolean;
  /**
   * Re-encode the generated PNG as an indexed-color PNG. Defaults to true.
   * Set false to save the API image byte-for-byte.
   */
  compress?: boolean;
  /** Injected for tests or custom transports. Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /**
   * Customize the ToolResult returned after a successful generation. Receives
   * the saved image metadata and context; errors thrown here become tool errors.
   */
  formatResult?: (image: GeneratedImage, ctx: ToolContext) => ToolResult | Promise<ToolResult>;
}

/** Metadata for a saved image, passed to GenerateImageToolOptions.formatResult. */
export interface GeneratedImage {
  /** Filename inside rootDir, without the directory prefix. */
  path: string;
  prompt: string;
  model: string;
  size: string;
  transparent: boolean;
  compressed: boolean;
  originalBytes: number;
  bytes: number;
}

/** One image to generate; it is saved under an automatically generated filename. */
export interface GenerateImageArgs {
  prompt: string;
  /** WIDTHxHEIGHT override for this call; omitted uses the configured default. */
  size?: string;
  /** Transparent-background override for this call; omitted uses the configured default. */
  transparent?: boolean;
}

/** The run_code tool's configuration, controlled by the developer rather than the model. */
export interface RunCodeToolOptions {
  /** Override the tool's default name. */
  name?: string;
  /** Engine that runs each script. Required: the tool never chooses ambient execution. */
  sandbox: CodeSandbox;
  /** Wall-clock limit for one execution. Defaults to 10000 ms. */
  timeoutMs?: number;
  /** Heap limit for the sandbox, in MiB. Defaults to 128. */
  memoryLimitMb?: number;
  /** Maximum script length in characters. Defaults to 100000. */
  maxCodeChars?: number;
  /** Maximum characters of stdout, and separately of stderr. Defaults to 32000. */
  maxOutputChars?: number;
  /** Maximum characters of the JSON-encoded return value. Defaults to 32000. */
  maxResultChars?: number;
}

/** One JavaScript function body to run in the sandbox. */
export interface RunCodeArgs {
  code: string;
}
