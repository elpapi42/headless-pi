import type { McpFetch } from "@earendil-works/pi-mcp";
import { parseWwwAuthenticate, type OAuthChallenge } from "@earendil-works/pi-mcp/oauth";
import { HpiError } from "../../../protocol.js";
import type { McpServerInfo } from "../../../types.js";
import { hasStaticAuth, McpAuthError } from "./auth.js";
import { readMcpFile, resolveServer, type ServerConfig, updateMcpFile } from "./config.js";
import { Connection, serverError, type ServerStatus } from "./connection.js";
import type { McpHost } from "./host.js";
import { browserSignIn, deviceSignIn, discover, type HttpServer, type SignInUi } from "./signin.js";
import { writeState } from "./store.js";

/** One configured server, as `hpi mcp` reports it. Never holds a credential. */
export type McpServerReport = McpServerInfo;

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function authOf(entry: Record<string, unknown>): McpServerReport["auth"] {
  if (typeof entry.command === "string") return "none";
  if (typeof entry.headersCommand === "string") return "headers-command";
  if (record(entry.oauth) && entry.oauth.grantType === "client_credentials") return "client-credentials";
  if (record(entry.headers) && hasStaticAuth(entry.headers as Record<string, string>)) return "headers";
  return "oauth";
}

function report(workspace: string, name: string, entry: Record<string, unknown>, hosts: readonly McpHost[]): McpServerReport {
  let config: ServerConfig | undefined;
  let invalid: string | undefined;
  try {
    config = resolveServer(workspace, name, entry);
  } catch (error) {
    invalid = error instanceof Error ? error.message : String(error);
  }
  const state = record(entry.oauth) && record(entry.oauth.state) ? entry.oauth.state : undefined;
  const live = hosts.map((host) => host.list().find((server) => server.name === name)).find((server) => server !== undefined);
  const target = typeof entry.url === "string" ? entry.url : [entry.command, ...(Array.isArray(entry.args) ? entry.args : [])].join(" ");
  return {
    name,
    kind: config?.kind ?? (typeof entry.url === "string" ? "http" : typeof entry.command === "string" ? "stdio" : "unknown"),
    target,
    enabled: entry.enabled !== false,
    auth: authOf(entry),
    signedIn: !!state && (record(state.tokens) || record(state.clientCredentials)),
    ...(typeof entry.description === "string" && entry.description.trim() ? { description: entry.description.trim() } : {}),
    ...(invalid ? { status: "failed" as const, error: invalid } : {}),
    ...(live && !invalid
      ? { status: live.status, ...(live.error ? { error: live.error } : {}), ...(live.title ? { title: live.title } : {}), tools: live.tools }
      : {}),
  };
}

/** The servers of a workspace, with their status in its running harness, if one runs. */
export async function listServers(workspace: string, hosts: readonly McpHost[]): Promise<McpServerReport[]> {
  const { mcpServers } = await readMcpFile(workspace);
  return Object.keys(mcpServers)
    .sort()
    .map((name) => report(workspace, name, mcpServers[name]!, hosts));
}

async function entryOf(workspace: string, name: string): Promise<Record<string, unknown>> {
  const entry = (await readMcpFile(workspace)).mcpServers[name];
  if (!entry) throw new HpiError("mcp_server_not_found", `No MCP server named ${name} in ${workspace}/.hpi/mcp.json`);
  return entry;
}

/** Connects once, outside any harness, to report whether the server works. */
async function test(workspace: string, config: ServerConfig, fetchImpl?: McpFetch): Promise<Pick<McpServerReport, "status" | "error" | "title" | "tools">> {
  if (!config.enabled) return { status: "disabled" };
  const connection = new Connection(workspace, config, fetchImpl);
  try {
    const tools = await connection.tools();
    const info = connection.info;
    return { status: "connected", tools: tools.length, ...(info?.title || info?.name ? { title: info.title || info.name } : {}) };
  } catch (error) {
    const reason = serverError(config, error);
    return { status: reason.status, error: reason.message };
  } finally {
    await connection.close();
  }
}

type Probe =
  | { kind: "open"; signIn: boolean }
  | { kind: "oauth"; challenge: OAuthChallenge }
  | { kind: "key" }
  | { kind: "failed"; error: string };

const AUTH_WORDS = /unauthori[sz]ed|authenticat|api[ _-]?key|access token|bearer|credential|forbidden|not authorized/i;

/**
 * What an HTTP server without credentials asks for. It gets an `initialize` request without a token: a 401 (or 403, or
 * a JSON-RPC error that speaks of authentication) with OAuth metadata means sign-in, without any means a key; an answer
 * means it works as it is, and also offers sign-in when it publishes OAuth metadata.
 */
export async function probe(server: HttpServer, signal: AbortSignal, fetchImpl: McpFetch = fetch): Promise<Probe> {
  let status: number;
  let challenge: OAuthChallenge = {};
  let body = "";
  // Up to two attempts: a request that got no answer at all, such as one sent on a pooled connection the server had
  // already closed, is safe to send again, since no session exists yet.
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetchImpl(server.url, {
        method: "POST",
        headers: { ...server.headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "initialize",
          params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "headless-pi", version: "1" } },
        }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      });
      status = response.status;
      challenge = parseWwwAuthenticate(response.headers.get("www-authenticate"));
      body = (await response.text()).slice(0, 65536);
      const session = response.headers.get("mcp-session-id");
      if (session)
        void fetchImpl(server.url, { method: "DELETE", headers: { ...server.headers, "mcp-session-id": session }, signal: AbortSignal.timeout(5000) })
          .then((r) => r.body?.cancel())
          .catch(() => {});
      break;
    } catch (error) {
      if (signal.aborted) throw error;
      if (attempt < 2 && error instanceof TypeError) continue;
      return { kind: "failed", error: `Server ${server.name} did not answer: ${networkError(error)}` };
    }
  }
  const rpcError = /"error"\s*:/.test(body) && !/"result"\s*:/.test(body) && AUTH_WORDS.test(body);
  const refused = status === 401 || status === 403 || (status >= 200 && status < 300 && rpcError);
  if (!refused && (status < 200 || status >= 300)) return { kind: "failed", error: `Server ${server.name} answered HTTP ${status}.` };
  let oauth = false;
  try {
    await discover(server, challenge, signal, fetchImpl);
    oauth = true;
  } catch (error) {
    if (signal.aborted) throw error;
  }
  if (!refused) return { kind: "open", signIn: oauth };
  return oauth ? { kind: "oauth", challenge } : { kind: "key" };
}

/** `fetch failed` and the cause that says why, such as `ECONNREFUSED` or `ENOTFOUND`. */
function networkError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause as { code?: unknown; message?: unknown } | undefined;
  const detail = typeof cause?.code === "string" ? cause.code : typeof cause?.message === "string" ? cause.message : undefined;
  return detail ? `${error.message} (${detail})` : error.message;
}

/** Asks for the key a server wants, as a header, and saves it in the entry. */
async function askForKey(workspace: string, server: HttpServer, ui: SignInUi): Promise<HttpServer> {
  ui.notify({ type: "info", message: `Server ${server.name} needs a key and does not offer sign-in.` });
  const header = (await ui.prompt({ type: "text", message: "Header that carries the key (empty: Authorization)", placeholder: "Authorization" })).trim() || "Authorization";
  new Headers({ [header]: "x" });
  let scheme = "";
  if (header.toLowerCase() === "authorization") {
    scheme = await ui.prompt({
      type: "select",
      message: "Scheme",
      options: [
        { id: "Bearer ", label: "Bearer <key>" },
        { id: "Basic ", label: "Basic <key>" },
        { id: "", label: "The key as it is" },
      ],
    });
  }
  const key = (await ui.prompt({ type: "secret", message: `Key for ${server.name}` })).trim();
  if (!key) throw new McpAuthError("needs_key", `Server ${server.name} needs a key.`);
  const headers = { ...server.headers, [header]: `${scheme}${key}` };
  await updateMcpFile(workspace, (file) => {
    const entry = file.mcpServers[server.name];
    if (!entry) throw new McpAuthError("needs_key", `Server ${server.name} was removed.`);
    entry.headers = { ...(record(entry.headers) ? entry.headers : {}), [header]: `${scheme}${key}` };
  });
  return { ...server, headers };
}

/** Client credentials need a secret; asks for it when the entry has none, and saves it. */
async function askForSecret(workspace: string, server: HttpServer, ui: SignInUi): Promise<HttpServer> {
  if (server.oauth?.clientSecret) return server;
  const secret = (await ui.prompt({ type: "secret", message: `Client secret for ${server.name}` })).trim();
  if (!secret) throw new McpAuthError("needs_key", "Client credentials need a client secret.");
  await updateMcpFile(workspace, (file) => {
    const entry = file.mcpServers[server.name];
    if (entry && record(entry.oauth)) entry.oauth = { ...entry.oauth, clientSecret: secret };
  });
  return { ...server, oauth: { ...server.oauth, clientSecret: secret } };
}

export interface AddOptions {
  /** Probe the server and sign in or ask for a key as it needs. Default true. */
  login?: boolean;
  device?: boolean;
  fetch?: McpFetch;
}

/**
 * Adds a server: saves the entry first, so a failed sign-in leaves it there to log in later, then sets up what it needs
 * (sign-in, a key, a client secret), tests the connection, and reloads the workspace's running harnesses.
 */
export async function addServer(
  workspace: string,
  name: string,
  entry: unknown,
  ui: SignInUi,
  hosts: readonly McpHost[],
  options: AddOptions = {},
): Promise<McpServerReport> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name))
    throw new HpiError("invalid_request", "An MCP server name has 1 to 64 letters, digits, '-' and '_'.");
  if (!record(entry)) throw new HpiError("invalid_request", "An MCP server entry must be an object.");
  let config = resolveServer(workspace, name, entry);
  await updateMcpFile(workspace, (file) => {
    if (file.mcpServers[name]) throw new HpiError("mcp_server_exists", `An MCP server named ${name} already exists. Remove it first.`);
    file.mcpServers[name] = entry;
  });
  let failure: string | undefined;
  try {
    if (options.login !== false && config.kind === "http" && config.enabled) await setUp(workspace, config, ui, options);
  } catch (error) {
    if (ui.signal.aborted) throw new HpiError("auth_cancelled", "Sign-in cancelled. The server is saved: run `hpi mcp login " + name + "` later.");
    failure = serverError(config, error).message;
  }
  // Set-up may have added a key, a client, or a secret to the entry.
  config = resolveServer(workspace, name, await entryOf(workspace, name));
  const result = await test(workspace, config, options.fetch);
  await Promise.allSettled(hosts.map((host) => host.reload()));
  const saved = report(workspace, name, await entryOf(workspace, name), []);
  return { ...saved, ...result, ...(failure && result.status !== "connected" ? { error: failure } : {}) };
}

async function setUp(workspace: string, server: HttpServer, ui: SignInUi, options: AddOptions): Promise<unknown> {
  if (server.headersCommand || hasStaticAuth(server.headers)) return;
  if (server.oauth?.grantType === "client_credentials") return askForSecret(workspace, server, ui);
  const found = await probe(server, ui.signal, options.fetch);
  switch (found.kind) {
    case "failed":
      throw new McpAuthError("auth_failed", found.error);
    case "key":
      return askForKey(workspace, server, ui);
    case "open": {
      if (!found.signIn) return;
      const choice = await ui.prompt({
        type: "select",
        message: `${server.name} works without signing in, and also offers sign-in`,
        options: [
          { id: "skip", label: "Use it without signing in" },
          { id: "sign-in", label: "Sign in" },
        ],
      });
      if (choice !== "sign-in") return;
      return signIn(workspace, server, ui, options.device);
    }
    case "oauth":
      return signIn(workspace, server, ui, options.device, found.challenge);
  }
}

function signIn(workspace: string, server: HttpServer, ui: SignInUi, device?: boolean, challenge?: OAuthChallenge): Promise<void> {
  return device ? deviceSignIn(workspace, server, ui, challenge) : browserSignIn(workspace, server, ui, challenge);
}

/**
 * Signs in to a server again: OAuth in a browser or with a device code, or new client credentials tokens. Servers with
 * a key in their headers or a headers command have nothing to sign in to.
 */
export async function loginServer(
  workspace: string,
  name: string,
  ui: SignInUi,
  hosts: readonly McpHost[],
  options: { device?: boolean; fetch?: McpFetch } = {},
): Promise<McpServerReport> {
  const config = resolveServer(workspace, name, await entryOf(workspace, name));
  if (config.kind !== "http") throw new HpiError("mcp_no_login", `Server ${name} is a local command; it has nothing to sign in to.`);
  if (config.headersCommand || hasStaticAuth(config.headers))
    throw new HpiError("mcp_no_login", `Server ${name} authenticates with its headers. Edit them in .hpi/mcp.json, or remove the server and add it again.`);
  try {
    if (config.oauth?.grantType === "client_credentials") {
      await writeState(workspace, name, config.rawUrl, undefined);
    } else {
      const challenge = hosts.map((host) => host.connection(name)?.challenge).find((value) => value !== undefined);
      await signIn(workspace, config, ui, options.device, challenge);
    }
  } catch (error) {
    if (ui.signal.aborted) throw new HpiError("auth_cancelled", "Sign-in cancelled");
    if (error instanceof HpiError) throw error;
    throw new HpiError("auth_failed", serverError(config, error).message);
  }
  return reconnect(workspace, name, hosts, options.fetch);
}

async function reconnect(workspace: string, name: string, hosts: readonly McpHost[], fetchImpl?: McpFetch): Promise<McpServerReport> {
  const entry = await entryOf(workspace, name);
  await Promise.allSettled(hosts.map((host) => host.reconnect(name)));
  const saved = report(workspace, name, entry, hosts);
  if (saved.status !== undefined || hosts.length) return saved;
  return { ...saved, ...(await test(workspace, resolveServer(workspace, name, entry), fetchImpl)) };
}

/** Forgets a server's tokens (and its OAuth client, so the next sign-in starts fresh). The provider is not told. */
export async function logoutServer(workspace: string, name: string, hosts: readonly McpHost[]): Promise<McpServerReport> {
  const entry = await entryOf(workspace, name);
  if (typeof entry.url === "string") await writeState(workspace, name, entry.url, undefined);
  await Promise.allSettled(hosts.map((host) => host.reconnect(name)));
  return report(workspace, name, await entryOf(workspace, name), hosts);
}

/** Sets a server's one-line `description`, or removes it when `description` is empty; running harnesses reload it. */
export async function describeServer(workspace: string, name: string, description: string, hosts: readonly McpHost[]): Promise<McpServerReport> {
  const text = description.replace(/\s+/g, " ").trim();
  await updateMcpFile(workspace, (file) => {
    const entry = file.mcpServers[name];
    if (!entry) throw new HpiError("mcp_server_not_found", `No MCP server named ${name} in ${workspace}/.hpi/mcp.json`);
    if (text) entry.description = text;
    else delete entry.description;
  });
  await Promise.allSettled(hosts.map((host) => host.reload()));
  return report(workspace, name, await entryOf(workspace, name), hosts);
}

/** Removes a server from `.hpi/mcp.json` and from the workspace's running harnesses. */
export async function removeServer(workspace: string, name: string, hosts: readonly McpHost[]): Promise<{ name: string; removed: true }> {
  await updateMcpFile(workspace, (file) => {
    if (!file.mcpServers[name]) throw new HpiError("mcp_server_not_found", `No MCP server named ${name} in ${workspace}/.hpi/mcp.json`);
    delete file.mcpServers[name];
  });
  await Promise.allSettled(hosts.map((host) => host.reload()));
  return { name, removed: true };
}

/** Reads `.hpi/mcp.json` again in the workspace's running harnesses, and connects one server, or every one, again. */
export async function reconnectServers(workspace: string, name: string | undefined, hosts: readonly McpHost[]): Promise<McpServerReport[]> {
  await Promise.allSettled(hosts.map((host) => host.reload()));
  if (name !== undefined) return [await reconnect(workspace, name, hosts)];
  const { mcpServers } = await readMcpFile(workspace);
  for (const server of Object.keys(mcpServers)) await Promise.allSettled(hosts.map((host) => host.reconnect(server)));
  return listServers(workspace, hosts);
}
