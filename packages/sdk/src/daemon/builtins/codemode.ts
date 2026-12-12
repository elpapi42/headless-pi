import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { createCodemodeExtension } from "@earendil-works/pi-durable/codemode";
import type { BuiltinExtension } from "./index.js";

/**
 * Upstream's code mode as it is: the `codemode` tool and its description, the `codemode` section that names the tools
 * scripts can call and lists their namespaces, `api()` for declarations, and scripts' `models` (classify,
 * generateImages, the catalog), in a QuickJS worker sandbox. Settings: `inlineBudget`, the estimated tokens of tool
 * declarations upstream's section may hold (default 0, as upstream: declarations come from `api()`). How to work in
 * scripts is the workspace's to say, in its own system prompt.
 */
export const codemode: BuiltinExtension = {
  name: "codemode",
  create(_workspace, config) {
    const inlineBudget = config.integer("inlineBudget") ?? 0;
    return createCodemodeExtension({ sandbox: new CodemodeSandbox(), inlineBudget });
  },
};
