import type { BuiltinExtension } from "../index.js";
import { McpHost } from "./host.js";

/**
 * MCP servers from the workspace's `.hpi/mcp.json`: stdio and streamable HTTP, with static headers, a headers command,
 * OAuth tokens (browser sign-in or device code through `hpi mcp login`), or client credentials. Each server's tools are
 * `mcp__<server>__<tool>`; the `mcp` section lists the servers. Setting: `callers` (default `["tools"]`: scripts only), applied when the harness starts.
 */
export const mcp: BuiltinExtension = {
  name: "mcp",
  // Its servers stay connected across a reload; `hpi mcp` changes them while the harness runs.
  keep: true,
  async create(workspace, config, host) {
    const callers = config.callers("callers") ?? ["tools"];
    const servers = new McpHost(workspace, callers, (extension) => host.replace(extension));
    host.onClose(() => servers.close());
    host.provide(servers);
    await servers.start();
    return servers.extension();
  },
};
