import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { section } from "@earendil-works/pi-durable";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import type { BuiltinExtension } from "./index.js";

/** The `codemode-guidance` section: how to work in scripts, after upstream's `codemode` section of tools. */
export const GUIDANCE = `## Working in scripts

Each codemode call is a round trip: the whole conversation is read again before the script runs, and what the script returns stays in your context. Work inside a script costs almost nothing: tool calls, loops, conditions, and calls that run at the same time. Put all the work you can into one script, and come back when the next step needs your own judgment.

### Finding tools

- Before you call a tool for the first time, read its API with \`api()\`: a namespace, tools by name, or \`{ query: "what you want to do" }\`. Ask for everything you need in one call.
- Call a tool as \`tools.<name>(args)\`, with the name exactly as \`api()\` shows it.
- A lookup is not a script of its own. Put it in a script with the work you can already do, and return its answer with the results.

### What a script can do

- Chain: pass the result of one call to the next.
- Run together: start calls that do not depend on each other with \`Promise.allSettled\`, and keep both the results and the failures.
- Loop: do the same step for every item, or read a list page by page to its end.
- Branch: choose the next call with \`if\`, from what a result says.
- Reduce: filter, count, sort and compare in code. Return only what you need to read, with a count of what you left out.
- Keep: \`store\` what later scripts need.
- Judge text: where a branch or a filter depends on what a text means, ask a classifier with \`models.classify\`.`;

/**
 * Upstream's code mode as it is: the `codemode` tool and its description, the `codemode` section that names the tools
 * scripts can call and lists their namespaces, `api()` for declarations, and scripts' `models` (classify,
 * generateImages, the catalog), in a QuickJS worker sandbox. Settings: `inlineBudget`, the estimated tokens of tool
 * declarations upstream's section may hold (default 0, as upstream: declarations come from `api()`), and `guidance`
 * (default true), the `codemode-guidance` section on working in scripts.
 */
export const codemode: BuiltinExtension = {
  name: "codemode",
  create(_workspace, config) {
    const guidance = config.boolean("guidance") ?? true;
    const inlineBudget = config.integer("inlineBudget") ?? 0;
    const upstream = createCodemodeExtension({ sandbox: new CodemodeSandbox(), inlineBudget });
    return {
      ...upstream,
      sections: [...(upstream.sections ?? []), ...(guidance ? [section("codemode-guidance", () => GUIDANCE)] : [])],
    };
  },
};
