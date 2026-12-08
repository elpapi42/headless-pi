import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { defineExtension, section } from "@earendil-works/pi-durable";
import type { BuiltinExtension } from "./index.js";

/**
 * The workspace's `AGENTS.md`, at its root, as the tagged `agents` section, read when the harness starts. A file that
 * is missing, empty, or unreadable adds nothing.
 */
export const workspaceAgents: BuiltinExtension = {
  name: "workspace-agents",
  async create(workspace) {
    const text = await readFile(join(workspace, "AGENTS.md"), "utf8").catch(() => "");
    const instructions = text.trim() ? text : undefined;
    return defineExtension({
      name: "workspace-agents",
      sections: [section("agents", () => instructions)],
    });
  },
};
