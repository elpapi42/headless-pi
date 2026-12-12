import type { Extension } from "@earendil-works/pi-durable";
import type { Config } from "../config.js";
import { codemode } from "./codemode.js";
import { codingTools } from "./coding-tools.js";
import { harness } from "./harness.js";
import { mcp } from "./mcp/index.js";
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
  create(workspace: string, config: Config, host: BuiltinHost): Extension | Promise<Extension>;
  /**
   * Kept as it is when the harness reloads, instead of created again, because its state should outlive a reload (the
   * MCP servers' connections). A change to its settings applies when the harness starts again.
   */
  readonly keep?: true;
}

/** What the harness gives a built-in extension that changes while it runs. */
export interface BuiltinHost {
  /** Installs `extension` in place of this built-in's current one, unless a local extension replaced it. */
  replace(extension: Extension): void;
  /** Runs when the harness closes, or when its startup fails after `create` returned. */
  onClose(close: () => Promise<void>): void;
  /** An object the daemon uses to control the extension, such as the MCP servers of `hpi mcp`. */
  provide(service: unknown): void;
}

export const builtins: readonly BuiltinExtension[] = [
  systemPrompt,
  workspaceAgents,
  skills,
  codingTools,
  codemode,
  mcp,
  harness,
];
