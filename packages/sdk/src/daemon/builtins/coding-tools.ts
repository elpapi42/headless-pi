import { defineExtension, hook, section, ToolTask } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import type { ToolExecutionResult, ToolHookCall, ToolRegistration } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import { withCallers } from "./callers.js";
import type { BuiltinExtension } from "./index.js";
import { toolList } from "./tool-list.js";

/** The most bytes of a file `read` gives a script whole, unless `maxScriptRead` says otherwise. */
export const DEFAULT_MAX_SCRIPT_READ = 1024 * 1024;
/** The bytes upstream `read` returns at most in one call; `maxScriptRead` is at least this. */
const PAGE_BYTES = 50 * 1024;

type Truncation = {
  truncated?: boolean;
  totalBytes?: number;
  outputLines?: number;
  firstLineExceedsLimit?: boolean;
};
type ReadArgs = { path: string; offset?: number; limit?: number };

/** One image processor for the daemon: a worker thread that exits when idle. */
let images: Promise<ImageProcessor> | undefined;

/**
 * Pi Durable's coding tools (`read`, `write`, `edit`, `bash`, and whatever upstream adds), with images prepared by
 * pi-images, and `read` changed for scripts only: a read of a whole text file gives a program calling the tool the
 * whole file, up to `maxScriptRead` bytes, while the model still gets upstream's page. Past the limit, a script's call
 * fails instead of returning part of the file. Scripts read the tools' declarations with `api()`; `describeTools: true`
 * adds them as the tagged `coding-tools` section. Settings: `callers`, `maxScriptRead`, `describeTools` (default false).
 */
export const codingTools: BuiltinExtension = {
  name: "coding-tools",
  async create(_workspace, config) {
    const callers = config.callers("callers");
    const limit = config.integer("maxScriptRead", PAGE_BYTES) ?? DEFAULT_MAX_SCRIPT_READ;
    const describeTools = config.boolean("describeTools") ?? false;
    images ??= createNodePiImages();
    const upstream = createCodingTools({ images: await images });
    const tools = (upstream.tools ?? []).map((tool) =>
      tool.name === "read" ? wholeForScripts(tool as ToolRegistration, limit) : tool,
    );
    const registered = withCallers(tools as ToolRegistration[], callers);
    const text = describeTools ? toolList(registered) : undefined;
    return defineExtension({
      name: "coding-tools",
      tools: registered,
      sections: text === undefined ? [] : [section("coding-tools", () => text)],
      hooks: [hook(ToolTask, { afterTool: (call, result) => refuseTooLarge(call, result, limit) })],
    });
  },
};

/** `read` whose typed value, for programs, is the whole text file when upstream cut it and it fits in `limit`. */
function wholeForScripts(read: ToolRegistration, limit: number): ToolRegistration {
  return {
    ...read,
    description: `${read.description} Scripts receive the whole file, up to ${size(limit)}.`,
    async execute(args, api, context) {
      const first = (await read.execute(args, api, context)) as ToolExecutionResult;
      const { path, offset, limit: lines } = args as ReadArgs;
      const cut = cutOf(first);
      if (offset !== undefined || lines !== undefined || typeof first.structuredOutput !== "string") return first;
      if (!cut?.truncated) return first;
      // Marked for refuseTooLarge, which turns a script's call into an error; the model still gets the page.
      const partial = { ...first, details: { ...(first.details as object), wholeForScripts: false } } as ToolExecutionResult;
      if ((cut.totalBytes ?? 0) > limit) return partial;
      // Later pages through upstream read: whole lines, without the last line break, and then the rest of the file.
      // Upstream cannot return a line longer than a page; such a file is read whole from the environment instead.
      const whole = async () => {
        const text = api.env && (await readWhole(api.env, path, context));
        return text === undefined ? partial : { ...first, structuredOutput: text };
      };
      if (cut.firstLineExceedsLimit) return whole();
      const parts = [first.structuredOutput];
      let line = 1 + (cut.outputLines ?? 0);
      for (;;) {
        const next = (await read.execute({ path, offset: line }, api, context)) as ToolExecutionResult;
        const more = cutOf(next);
        if (more?.firstLineExceedsLimit) return whole();
        if (next.isError || typeof next.structuredOutput !== "string") return partial;
        parts.push(next.structuredOutput);
        if (!more?.truncated) break;
        line += more.outputLines ?? 0;
      }
      return { ...first, structuredOutput: parts.join("\n") };
    },
  };
}

/**
 * For a script's whole-file `read` that `wholeForScripts` marked as not whole: an error naming the file's size, so the
 * script never takes a part of the file for all of it. The model's own calls keep upstream's page.
 */
function refuseTooLarge(call: ToolHookCall, result: ToolExecutionResult, limit: number): ToolExecutionResult | undefined {
  if (call.name !== "read" || call.parent === undefined || result.isError) return;
  if ((result.details as { wholeForScripts?: boolean } | undefined)?.wholeForScripts !== false) return;
  const path = (call.arguments as Partial<ReadArgs>).path;
  const total = cutOf(result)?.totalBytes ?? 0;
  const message =
    total > limit
      ? `${path} is ${size(total)}, more than the ${size(limit)} read gives a script at once. Read it in parts with offset and limit.`
      : `${path} changed or could not be read whole. Read it in parts with offset and limit.`;
  return {
    output: [{ type: "text", text: message }],
    isError: true,
    diagnostics: [{ severity: "error", code: "file_too_large", message }],
  };
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * The file's text, resolved like upstream `read` resolves a path (its resolver is not exported): Unicode spaces as
 * spaces, a leading `@` dropped, then the first of its name variants that exists. A leading BOM is dropped, as
 * upstream's decoder drops it. Undefined when the file cannot be read.
 */
async function readWhole(env: ExecutionEnv, path: string, context: Context): Promise<string | undefined> {
  const normalized = path.replace(UNICODE_SPACES, " ");
  const absolute = await env.absolutePath(normalized.startsWith("@") ? normalized.slice(1) : normalized, context);
  if (!absolute.ok) return;
  const resolved = absolute.value;
  const variants = new Set([
    resolved,
    resolved.replace(/ (AM|PM)\./gi, "\u202F$1."),
    resolved.normalize("NFD"),
    resolved.replace(/'/g, "\u2019"),
    resolved.normalize("NFD").replace(/'/g, "\u2019"),
  ]);
  for (const variant of variants) {
    const exists = await env.exists(variant, context);
    if (!exists.ok || !exists.value) continue;
    const text = await env.readTextFile(variant, context);
    return text.ok ? text.value.replace(/^\uFEFF/, "") : undefined;
  }
  return;
}

function cutOf(result: ToolExecutionResult): Truncation | undefined {
  return (result.details as { truncation?: Truncation } | undefined)?.truncation;
}

function size(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Number((bytes / (1024 * 1024)).toFixed(1))} MB`;
  return `${Math.ceil(bytes / 1024)} KB`;
}
