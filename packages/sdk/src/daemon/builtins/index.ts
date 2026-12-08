import type { Extension } from "@earendil-works/pi-durable";
import type { Config } from "../config.js";
import { codemode } from "./codemode.js";
import { codingTools } from "./coding-tools.js";
import { skills } from "./skills.js";
import { systemPrompt } from "./system-prompt.js";
import { workspaceAgents } from "./workspace-agents.js";

/**
 * An extension that ships with Headless Pi. Built-in extensions are installed before the workspace's local
 * extensions, in the order of `builtins`; a local extension with the same name replaces one in place.
 */
export interface BuiltinExtension {
  /** The registered name, also its key in config.json and its name in extension selections. */
  readonly name: string;
  /**
   * Builds the extension when a harness starts. `config` is the extension's own section of config.json; it reads
   * only the fields it knows. Missing optional workspace files are not errors.
   */
  create(workspace: string, config: Config): Extension | Promise<Extension>;
}

export const builtins: readonly BuiltinExtension[] = [systemPrompt, workspaceAgents, skills, codingTools, codemode];
