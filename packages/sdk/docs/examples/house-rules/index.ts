// A prompt section with its own settings. Copy this folder to <workspace>/.hpi/extensions/house-rules/, write
// .hpi/house-rules.json as { "rules": ["Answer in English.", "..."] }, add "house-rules" to defaultExtensions in
// .hpi/config.json if it has that list, and run `hpi harness reload`.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineExtension, section } from "@earendil-works/pi-durable";

// .hpi/extensions/house-rules/index.ts -> .hpi/house-rules.json
const SETTINGS = fileURLToPath(new URL("../../house-rules.json", import.meta.url));

/** The rules in the settings file. A missing or invalid file gives none. Read once: a reload reads it again. */
function readRules(): string[] {
  try {
    const value = JSON.parse(readFileSync(SETTINGS, "utf8")) as { rules?: unknown };
    return Array.isArray(value.rules) ? value.rules.filter((rule): rule is string => typeof rule === "string") : [];
  } catch {
    return [];
  }
}

const rules = readRules();
// The same text every time, so the section is sent once, not with every request. Undefined leaves it out.
const text = rules.length > 0 ? rules.map((rule) => `- ${rule}`).join("\n") : undefined;

export default defineExtension({
  name: "house-rules",
  sections: [section("house-rules", () => text)],
});
