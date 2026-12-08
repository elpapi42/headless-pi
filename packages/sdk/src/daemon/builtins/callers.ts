import type { ToolRegistration } from "@earendil-works/pi-durable";

/**
 * A built-in extension's tools with the `callers` from its settings: unchanged when unset, so both the model and other
 * tools can call them.
 */
export function withCallers<Tool extends ToolRegistration>(
  tools: readonly Tool[],
  callers: readonly ("model" | "tools")[] | undefined,
): Tool[] {
  return callers === undefined ? [...tools] : tools.map((tool) => ({ ...tool, callers }));
}
