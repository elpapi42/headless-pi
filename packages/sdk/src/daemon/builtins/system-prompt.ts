import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { defineExtension, section } from "@earendil-works/pi-durable";
import type { BuiltinExtension } from "./index.js";

/**
 * The workspace's `.hpi/SYSTEM.md` as the untagged `system` section, read when the harness starts. A file that is
 * missing, empty, or unreadable adds nothing.
 */
export const systemPrompt: BuiltinExtension = {
  name: "system-prompt",
  async create(workspace) {
    const text = await readFile(join(workspace, ".hpi", "SYSTEM.md"), "utf8").catch(() => "");
    const prompt = text.trim() ? text : undefined;
    return defineExtension({
      name: "system-prompt",
      sections: [section("system", () => prompt, { tag: false })],
    });
  },
};
