import { Host, Runtime } from "psychoscript";
import { MAX_ERROR_TEXT_CHARS, MAX_MESSAGE_BYTES } from "../limits";
import { jsonBytes, type EngineLimits, type EngineResult } from "../protocol";

/**
 * The only file that imports psychoscript, so a breaking minor touches one
 * place. A program sees one global, `tools`: a key per declared tool, each an
 * async function that calls `hostCall`.
 */

export interface EngineRun {
  source: string;
  /** The keys of the `tools` global. */
  toolNames: readonly string[];
  limits: EngineLimits;
  /** Throws `Error("<Kind>: <reason>")` when the call fails. */
  hostCall(tool: string, args: Record<string, unknown>): Promise<unknown>;
  signal: AbortSignal;
}

const KIND_PREFIX = /^([A-Z][A-Za-z]{1,40}):/;

/** The kind a failed call's message starts with; a message without one is a tool failure. */
export function errorKind(message: string): string {
  return KIND_PREFIX.exec(message)?.[1] ?? "ToolFailed";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/** The arguments as plain JSON data, checked before they cross to the plugin: a clone of a huge value would block the app. */
function plainArgs(name: string, args: Record<string, unknown>): Record<string, unknown> {
  // The message around the arguments (type, seq, tool name) needs room too.
  if ((jsonBytes(args) ?? Infinity) > MAX_MESSAGE_BYTES - 1_000) throw Host.fail("TooLarge", `TooLarge: the arguments of tools.${name} are too large; send less.`);
  return JSON.parse(JSON.stringify(args)) as Record<string, unknown>;
}

function toolFunction(run: EngineRun, name: string): Host.Fn {
  return Host.fn(
    async (args) => {
      if (args.length > 1 || (args[0] !== undefined && !isPlainObject(args[0]))) {
        throw Host.fail("BadArgs", `BadArgs: tools.${name} takes one object, the same arguments the tool takes.`);
      }
      const callArgs = plainArgs(name, (args[0] as Record<string, unknown> | undefined) ?? {});
      try {
        return await run.hostCall(name, callArgs);
      } catch (error) {
        const message = messageOf(error);
        const kind = errorKind(message);
        throw Host.fail(kind, KIND_PREFIX.test(message) ? message : `${kind}: ${message}`);
      }
    },
    { type: "async" },
  );
}

/**
 * The engine reads every typed array class when it starts. An Obsidian with an
 * installer from before Chrome 135 has no Float16Array, and then no program
 * ran. The stand-in lets the engine start; only a program that uses it fails.
 */
export function standInForFloat16Array(scope: object): void {
  if ("Float16Array" in scope) return;
  class Float16Array {
    static readonly BYTES_PER_ELEMENT = 2;
    constructor() {
      throw new TypeError("Float16Array is not available in this app; use Float32Array.");
    }
  }
  Object.defineProperty(scope, "Float16Array", { value: Float16Array, configurable: true, writable: true });
}

export async function runProgram(run: EngineRun): Promise<EngineResult> {
  const declared = new Set(run.toolNames);
  const runtime = Runtime.make({
    limits: run.limits,
    // A returned promise is awaited; a function in a value is dropped, as JSON.stringify does.
    translate: { functions: "drop", promises: "await" },
    globals: () => ({
      tools: Host.namespace({
        keys: (path) => (path.length === 0 ? [...run.toolNames] : []),
        resolve: (path) =>
          path.length === 1 && declared.has(path[0])
            ? toolFunction(run, path[0])
            : Host.missing(
                `NotDeclared: tools.${path.join(".")} is not in this script's tools list.`,
                [...run.toolNames],
                "NotDeclared",
              ),
      }),
    }),
  });
  try {
    const result = await runtime.execute(run.source, { signal: run.signal });
    if (result.ok) return { ok: true, value: result.value, ...(result.truncated ? { truncated: true } : {}) };
    return { ok: false, kind: result.error.kind, message: result.error.message.slice(0, MAX_ERROR_TEXT_CHARS) };
  } catch (error) {
    if (run.signal.aborted) return { ok: false, kind: "Aborted", message: "The run was stopped." };
    return { ok: false, kind: "Internal", message: messageOf(error).slice(0, MAX_ERROR_TEXT_CHARS) };
  }
}
