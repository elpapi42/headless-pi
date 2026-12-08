import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import {
  type AuthProvider,
  type CallToolResult,
  type LlmContent,
  McpClient,
  type McpFetch,
  McpHttpError,
  McpSessionExpiredError,
  StdioTransport,
  StreamableHttpTransport,
  type Tool,
} from "@earendil-works/pi-mcp";
import { createMcpAuthProvider, McpOAuthAuthorizationRequiredError, type OAuthChallenge } from "@earendil-works/pi-mcp/oauth";
import { clientCredentialsAuth, hasStaticAuth, headersCommandFetch, McpAuthError, oauthSettings } from "./auth.js";
import type { ServerConfig } from "./config.js";
import { CLIENT_NAME, clientMetadataDocuments } from "./documents.js";
import { oauthStore } from "./store.js";

const VERSION: string = createRequire(import.meta.url)("../../../../package.json").version;

/** Where a server stands, as `hpi mcp list` and the prompt section show it. */
export type ServerStatus = "connecting" | "connected" | "needs-login" | "needs-key" | "failed" | "disabled";

/** Why a connection or a call failed, in words that never carry a credential. */
export class McpServerError extends Error {
  constructor(
    readonly status: Exclude<ServerStatus, "connecting" | "connected" | "disabled">,
    message: string,
  ) {
    super(message);
  }
}

/** The error of a failed connection or call, classified for the server's status. */
export function serverError(server: ServerConfig, error: unknown): McpServerError {
  const name = server.name;
  if (error instanceof McpServerError) return error;
  if (error instanceof McpAuthError) {
    const status = error.code === "needs_login" ? "needs-login" : error.code === "needs_key" ? "needs-key" : "failed";
    return new McpServerError(status, `Server ${name}: ${error.message}`);
  }
  if (error instanceof McpOAuthAuthorizationRequiredError)
    return new McpServerError("needs-login", `Server ${name} needs sign-in: run \`hpi mcp login ${name}\`.`);
  if (error instanceof McpHttpError && [401, 403].includes(error.status)) {
    if (server.kind === "http" && hasStaticAuth(server.headers))
      return new McpServerError("needs-key", `Server ${name} rejected its credentials (HTTP ${error.status}). Check its headers in .hpi/mcp.json.`);
    return new McpServerError("failed", `Server ${name} refused the request (HTTP ${error.status}).`);
  }
  const status = error instanceof McpHttpError ? ` (HTTP ${error.status})` : "";
  const reason = error instanceof Error && !(error instanceof McpHttpError) ? `: ${(error.message.split("\n")[0] ?? "").slice(0, 300)}` : "";
  return new McpServerError("failed", `Server ${name} failed${status}${reason}`);
}

/** One MCP server: a client that connects when first needed and again after the connection drops. */
export class Connection {
  private client?: McpClient;
  private connecting?: Promise<McpClient>;
  private auth?: AuthProvider & { settled?(): Promise<void> };
  private closed = false;
  /** The last `WWW-Authenticate` challenge, for sign-in. */
  challenge?: OAuthChallenge;
  /** Called when the server says its tools changed. */
  onToolsChanged?: () => void;

  constructor(
    readonly workspace: string,
    readonly server: ServerConfig,
    private readonly fetchImpl?: McpFetch,
  ) {}

  get info() {
    return this.client?.serverInfo;
  }

  get instructions() {
    return this.client?.instructions;
  }

  async get(): Promise<McpClient> {
    if (this.closed) throw new McpServerError("failed", `Server ${this.server.name} is closed.`);
    if (this.client?.connectionState === "connected") return this.client;
    this.connecting ??= this.open().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private transport() {
    const { server, workspace } = this;
    if (server.kind === "stdio")
      return new StdioTransport({ command: server.command, args: server.args, env: server.env, cwd: server.cwd, stderr: "pipe" });
    let fetchImpl = this.fetchImpl;
    if (server.headersCommand) {
      fetchImpl = headersCommandFetch(server.headersCommand, workspace, fetchImpl ?? fetch);
    } else if (server.oauth?.grantType === "client_credentials") {
      this.auth = clientCredentialsAuth(workspace, server);
    } else if (!hasStaticAuth(server.headers)) {
      // Without credentials of its own, a server gets OAuth tokens once someone signed in; until then requests go
      // without a token, and a 401 reports that the server needs sign-in.
      this.auth = createMcpAuthProvider({
        serverUrl: server.url,
        store: oauthStore(workspace, server.name, { rawUrl: server.rawUrl, url: server.url, clientId: server.oauth?.clientId }),
        settings: () => oauthSettings(server.oauth),
        clientName: CLIENT_NAME,
        clientMetadataDocuments,
        onChallenge: (challenge) => {
          this.challenge = challenge;
        },
      });
    }
    return new StreamableHttpTransport({
      url: server.url,
      headers: server.headers,
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
      ...(this.auth ? { authProvider: this.auth } : {}),
    });
  }

  private async open(): Promise<McpClient> {
    const client = new McpClient({
      name: "headless-pi",
      title: CLIENT_NAME,
      version: VERSION,
      requestTimeoutMs: this.server.timeoutMs,
      connectTimeoutMs: this.server.timeoutMs,
      roots: [{ uri: pathToFileURL(this.workspace).href, name: "workspace" }],
    });
    this.client = client;
    client.onError(() => {}); // Server stderr and transport bodies can hold credentials.
    client.onClose(() => {
      if (this.client === client) this.client = undefined;
    });
    client.onNotification("notifications/tools/list_changed", () => this.onToolsChanged?.());
    try {
      await client.connect(this.transport());
      if (this.closed) throw new McpServerError("failed", `Server ${this.server.name} closed while connecting.`);
      return client;
    } catch (error) {
      if (this.client === client) this.client = undefined;
      await client.close().catch(() => {});
      throw error;
    }
  }

  /**
   * Runs a request on the current client. When the server forgot the session (HTTP 404 to a request with its session
   * ID), MCP requires a new one: the stale client is dropped, a new one initializes, and the request is sent once more.
   * The server refused the first request before running it, so sending it again repeats no effect.
   */
  private async withSession<T>(signal: AbortSignal | undefined, request: (client: McpClient) => Promise<T>): Promise<T> {
    const client = await this.get();
    signal?.throwIfAborted();
    try {
      return await request(client);
    } catch (error) {
      if (!(error instanceof McpSessionExpiredError) || this.closed) throw error;
      if (this.client === client) this.client = undefined;
      await client.close().catch(() => {});
      const fresh = await this.get();
      signal?.throwIfAborted();
      return request(fresh);
    }
  }

  tools(signal?: AbortSignal): Promise<Tool[]> {
    return this.withSession(signal, (client) => client.listTools({ signal }));
  }

  /** Never retried once sent: a lost reply does not prove the call had no effect (see `withSession` for the exception). */
  call(name: string, args: Record<string, unknown>, signal: AbortSignal | undefined, progress?: (text: string) => void): Promise<CallToolResult> {
    return this.withSession(signal, (client) =>
      client.callTool(name, args, {
        signal,
        onProgress: (update) =>
          progress?.(`${update.message ?? `Progress: ${update.progress}${update.total === undefined ? "" : `/${update.total}`}`}\n`),
      }),
    );
  }

  async close(): Promise<void> {
    this.closed = true;
    const client = this.client;
    this.client = undefined;
    await client?.close().catch(() => {});
    await this.connecting?.catch(() => {});
    await this.auth?.settled?.();
  }
}

/**
 * The most text one MCP result keeps. A script gets the result as its value, so the limit is far above what a model
 * should read: codemode limits what a script returns to the model. Longer text keeps its start and end around a marker.
 */
export const MAX_RESULT_BYTES = 1024 * 1024;

export function limitContent(content: LlmContent[], maxBytes = MAX_RESULT_BYTES): LlmContent[] {
  const text = content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return content;
  // Continuation bytes (10xxxxxx) do not start a character.
  const starts = (index: number) => index >= bytes.length || ((bytes[index] ?? 0) & 0xc0) !== 0x80;
  let headEnd = Math.floor(maxBytes / 2);
  while (headEnd > 0 && !starts(headEnd)) headEnd--;
  let tailStart = bytes.length - (maxBytes - Math.floor(maxBytes / 2));
  while (tailStart < bytes.length && !starts(tailStart)) tailStart++;
  const removed = Array.from(bytes.subarray(headEnd, tailStart).toString("utf8")).length;
  const lines = text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
  const kept = `${bytes.subarray(0, headEnd).toString("utf8")}…${removed} chars truncated…${bytes.subarray(tailStart).toString("utf8")}`;
  return [
    {
      type: "text",
      text: `Warning: truncated output (original size: ${bytes.length} bytes, limit: ${maxBytes} bytes)\nTotal output lines: ${lines}\n\n${kept}`,
    },
    ...content.filter((block) => block.type === "image"),
  ];
}
