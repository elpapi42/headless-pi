import type { ToolRegistration } from "@earendil-works/pi-durable";
import { commentedType, inlineType } from "./schema-type.js";

/**
 * The tool text of a built-in extension's section: one line per tool the model may call, then one `ts` block declaring
 * each tool programs may call, as scripts call it. Each tool's `callers` decides where it appears. Undefined when no
 * tool appears.
 */
export function toolList(tools: readonly ToolRegistration[]): string | undefined {
  const by = (caller: "model" | "tools") => tools.filter((tool) => tool.callers === undefined || tool.callers.includes(caller));
  const model = by("model").map((tool) => `- ${tool.name}(${inlineType(tool.parameters)}): ${tool.description}`);
  const programs = by("tools").map(
    (tool) =>
      `${comment(tool.description)}\ntools.${tool.name}(args: ${commentedType(tool.parameters)}): Promise<${
        tool.structuredOutputSchema === undefined ? "string" : commentedType(tool.structuredOutputSchema)
      }>`,
  );
  const parts = [
    ...(model.length ? [model.join("\n")] : []),
    ...(programs.length ? ["```ts\n" + programs.join("\n\n") + "\n```"] : []),
  ];
  return parts.length ? parts.join("\n\n") : undefined;
}

function comment(text: string): string {
  return text
    .split("\n")
    .map((line) => `// ${line}`)
    .join("\n");
}
