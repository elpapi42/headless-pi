import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defineExtension, section } from "@earendil-works/pi-durable";
import type { BuiltinExtension } from "./index.js";

/** Headless Pi's documentation for agents, shipped in the SDK package. */
export const DOCS = fileURLToPath(new URL("../../../docs/", import.meta.url));

/**
 * The tagged `harness` section: that the harness is Headless Pi, which the agent can change and operate itself, with
 * the paths of the workspace's `.hpi/` folder and of the documentation that says how. The documentation is read only
 * when it is needed. No settings.
 */
export const harness: BuiltinExtension = {
  name: "harness",
  create(workspace) {
    const text =
      "This harness is Headless Pi, and you can change and operate it yourself. " +
      `Its configuration is in \`${join(workspace, ".hpi")}/\`: its system prompt, skills, extensions and settings. ` +
      "How to change them, how to apply a change with `hpi harness reload`, and how to operate the harness with the " +
      `\`hpi\` CLI are described in \`${join(DOCS, "README.md")}\`. ` +
      "Read it when you are asked about the harness, and before you change or operate it.";
    return defineExtension({ name: "harness", sections: [section("harness", () => text)] });
  },
};
