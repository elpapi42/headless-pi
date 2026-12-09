import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { section, type ToolRegistration } from "@earendil-works/pi-durable";
import { CODEMODE_TOOL_NAME, createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import type { BuiltinExtension } from "./index.js";

/**
 * Upstream's description points at its own `codemode` section, which lists the tools scripts can call. This extension
 * replaces that section with guidance, so these two passages change. When upstream rewrites them, nothing is replaced,
 * and the tests fail.
 */
const LISTING_HINT = ["find tools the `codemode` section does not list.", "find tools and read their declarations."] as const;
const LISTING_PARAGRAPH =
  "\n\nThe `codemode` section of the system prompt lists the tools scripts can call, by namespace, as far as space allows.";

export const GUIDANCE = `## Codemode

Each codemode call is a round trip: the whole conversation is read again before the script runs, and what the script returns stays in your context. Work inside a script costs almost nothing: tool calls, loops, conditions, and calls that run at the same time. Put all the work you can into one script, and come back when the next step needs your own judgment.

### Finding tools

- The system prompt lists tools scripts can call, with their TypeScript declarations. It may not list them all.
- \`ALL_TOOLS\` lists every tool a script can call, as \`{ name, description }\`, \`searchTools(query)\` finds tools by what they do, and \`describeTool(name)\` returns a tool's declaration.
- A lookup is not a script of its own. Put it in the script with the first real work, and call what it finds in the same script.

### What a script can do

- Chain: pass the result of one call to the next.
- Run together: start calls that do not depend on each other with \`Promise.allSettled\`, and keep both the results and the failures.
- Loop: do the same step for every item, or read a list page by page to its end.
- Branch: choose the next call with \`if\`, from what a result says.
- Reduce: filter, count, sort and compare in code. Return only what you need to read, with a count of what you left out.
- Keep: \`store\` what later scripts need.
- Judge text: where a branch or a filter depends on what a text means, ask a classifier with \`models.classify\`.`;

function withoutListing(tool: ToolRegistration): ToolRegistration {
  if (tool.name !== CODEMODE_TOOL_NAME) return tool;
  return { ...tool, description: tool.description.replace(...LISTING_HINT).replace(LISTING_PARAGRAPH, "") };
}

/**
 * Upstream's code mode, with its scripts' `models` (classify, generateImages, the catalog), in a QuickJS worker
 * sandbox. Its section listing tool declarations is replaced by guidance on working in scripts, which the setting
 * `guidance: false` removes; each extension lists its own tools.
 */
export const codemode: BuiltinExtension = {
  name: "codemode",
  create(_workspace, config) {
    const guidance = config.boolean("guidance") ?? true;
    const upstream = createCodemodeExtension({ sandbox: new CodemodeSandbox() });
    return {
      ...upstream,
      tools: upstream.tools?.map(withoutListing),
      sections: guidance ? [section("codemode", () => GUIDANCE)] : [],
    };
  },
};
