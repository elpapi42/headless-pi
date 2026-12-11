import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { validateMcpServerConfig } from "@earendil-works/pi-mcp";
import { HpiError } from "../../../protocol.js";
import { listsRedirectUrl } from "./documents.js";

/** OAuth settings of an HTTP server. `state` is the daemon's: the registered client, tokens, and discovery. */
export interface OAuthConfig {
  grantType?: "authorization_code" | "client_credentials" | "device_code";
  clientId?: string;
  clientSecret?: string;
  callbackPort?: number;
  callbackUrl?: string;
  scope?: string;
  clientName?: string;
  clientRegistration?: "auto" | "dcr" | "cimd";
  authServerMetadataUrl?: string;
  tokenUrl?: string;
  tokenAuthMethod?: "client_secret_basic" | "client_secret_post";
  state?: Record<string, unknown>;
}

export type ServerConfig =
  | {
      kind: "stdio";
      name: string;
      command: string;
      args: string[];
      env: Record<string, string>;
      cwd: string;
      timeoutMs: number;
      enabled: boolean;
      /** The entry's one-line `description` of the server, for its line in the `codemode` section. */
      description?: string;
    }
  | {
      kind: "http";
      name: string;
      url: string;
      /** `url` as written in the file, before `${NAME}` expansion. */
      rawUrl: string;
      headers: Record<string, string>;
      headersCommand?: string;
      oauth?: OAuthConfig;
      timeoutMs: number;
      enabled: boolean;
      description?: string;
    };

export type McpFile = { mcpServers: Record<string, Record<string, unknown>> } & Record<string, unknown>;

export const DEFAULT_TIMEOUT_SECONDS = 60;

export function mcpFile(workspace: string): string {
  return join(workspace, ".hpi", "mcp.json");
}

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** `.hpi/mcp.json`; a missing file has no servers. Other keys of the file are kept and ignored. */
export async function readMcpFile(workspace: string): Promise<McpFile> {
  const file = mcpFile(workspace);
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { mcpServers: {} };
    throw new HpiError("invalid_config", `Cannot read ${file}: ${String(error)}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new HpiError("invalid_config", `Invalid ${file}: ${String(error)}`);
  }
  if (!record(value)) throw new HpiError("invalid_config", `Invalid ${file}: the top level must be an object`);
  const servers = value.mcpServers ?? {};
  if (!record(servers) || Object.values(servers).some((entry) => !record(entry)))
    throw new HpiError("invalid_config", `Invalid ${file}: mcpServers must be an object of server objects`);
  return { ...value, mcpServers: servers as Record<string, Record<string, unknown>> };
}

/** Expands `${NAME}` from the daemon's environment. */
export function expand(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
    const found = env[name];
    if (found === undefined) throw new Error(`environment variable ${name} is not set for the daemon`);
    return found;
  });
}

const strings = (value: unknown, what: string): Record<string, string> => {
  if (value === undefined) return {};
  if (!record(value) || Object.values(value).some((item) => typeof item !== "string"))
    throw new Error(`${what} must be an object of strings`);
  return value as Record<string, string>;
};

function checkOAuth(oauth: Record<string, unknown>): OAuthConfig {
  const optionalString = (key: string) => {
    if (oauth[key] !== undefined && (typeof oauth[key] !== "string" || !(oauth[key] as string).trim()))
      throw new Error(`oauth.${key} must be a non-empty string`);
  };
  for (const key of ["clientId", "clientSecret", "callbackUrl", "scope", "clientName", "authServerMetadataUrl", "tokenUrl"])
    optionalString(key);
  if (oauth.grantType !== undefined && !["authorization_code", "client_credentials", "device_code"].includes(oauth.grantType as string))
    throw new Error('oauth.grantType must be "authorization_code", "client_credentials" or "device_code"');
  if (oauth.tokenAuthMethod !== undefined && !["client_secret_basic", "client_secret_post"].includes(oauth.tokenAuthMethod as string))
    throw new Error('oauth.tokenAuthMethod must be "client_secret_basic" or "client_secret_post"');
  if (oauth.state !== undefined && !record(oauth.state)) throw new Error("oauth.state must be an object");
  if (oauth.grantType === "client_credentials") {
    if (!oauth.tokenUrl || !oauth.clientId) throw new Error("client credentials need oauth.tokenUrl and oauth.clientId");
    const url = new URL(oauth.tokenUrl as string);
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (!(url.protocol === "https:" || (url.protocol === "http:" && loopback)) || url.username || url.password || url.hash)
      throw new Error("oauth.tokenUrl must use HTTPS (or HTTP on loopback), without credentials or a fragment");
  }
  return oauth as OAuthConfig;
}

/**
 * One server entry, checked and resolved for connecting: `${NAME}` references expanded, relative paths resolved against
 * the workspace. Throws `invalid_config` naming the file and the server.
 */
export function resolveServer(workspace: string, name: string, entry: unknown, env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const fail = (message: string) =>
    new HpiError("invalid_config", `Invalid ${mcpFile(workspace)}: mcpServers.${name}: ${message.replace(/^server "[^"]*": /, "")}`);
  const result = validateMcpServerConfig(name, entry, { checkMetadataDocumentCallback: (url) =>
    url === undefined || listsRedirectUrl(url) ? undefined : "the callback URL must be http://127.0.0.1/callback on any port" });
  if (result.kind === "invalid") throw fail(result.error);
  const raw = entry as Record<string, unknown>;
  try {
    if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") throw new Error("enabled must be true or false");
    const timeoutMs = ((raw.timeout as number | undefined) ?? DEFAULT_TIMEOUT_SECONDS) * 1000;
    const enabled = raw.enabled !== false;
    const description = typeof raw.description === "string" && raw.description.trim() ? { description: raw.description.trim() } : {};
    if (result.kind === "stdio") {
      if (raw.cwd !== undefined && typeof raw.cwd !== "string") throw new Error("cwd must be a string");
      if (raw.args !== undefined && (!Array.isArray(raw.args) || raw.args.some((arg) => typeof arg !== "string")))
        throw new Error("args must be an array of strings");
      if (typeof raw.command !== "string" || !raw.command.trim()) throw new Error("command must be a non-empty string");
      let command = expand(raw.command as string, env);
      if (command.includes("/")) command = resolve(workspace, command);
      return {
        kind: "stdio", name, command, enabled, timeoutMs, ...description,
        args: ((raw.args as string[] | undefined) ?? []).map((arg) => expand(arg, env)),
        env: Object.fromEntries(Object.entries(strings(raw.env, "env")).map(([key, value]) => [key, expand(value, env)])),
        cwd: resolve(workspace, expand((raw.cwd as string | undefined) ?? ".", env)),
      };
    }
    const url = new URL(expand(raw.url as string, env));
    if (url.username || url.password || url.hash) throw new Error("the URL must not hold credentials or a fragment");
    if (raw.headersCommand !== undefined && (typeof raw.headersCommand !== "string" || !raw.headersCommand.trim()))
      throw new Error("headersCommand must be a non-empty string");
    const headers = Object.fromEntries(Object.entries(strings(raw.headers, "headers")).map(([key, value]) => [key, expand(value, env)]));
    new Headers(headers);
    let oauth: OAuthConfig | undefined;
    if (raw.oauth !== undefined) {
      if (!record(raw.oauth)) throw new Error("oauth must be an object");
      oauth = checkOAuth(raw.oauth);
      if (oauth.clientSecret !== undefined) oauth = { ...oauth, clientSecret: expand(oauth.clientSecret, env) };
    }
    return {
      kind: "http", name, url: url.href, rawUrl: raw.url as string, headers, enabled, timeoutMs, ...description, ...(oauth ? { oauth } : {}),
      ...(raw.headersCommand ? { headersCommand: raw.headersCommand as string } : {}),
    };
  } catch (error) {
    throw fail(error instanceof Error ? error.message : String(error));
  }
}

const queues = new Map<string, Promise<unknown>>();
const writing = new Set<Promise<unknown>>();

/**
 * Changes `.hpi/mcp.json` under the daemon's lock for that file: reads it again, lets `change` edit it, then replaces
 * it atomically (a temporary file, fsync, rename) with mode 0600. Every write of the daemon goes through here, so token
 * refreshes and `hpi mcp` commands never overwrite each other.
 */
export function updateMcpFile<T>(workspace: string, change: (file: McpFile) => T | Promise<T>): Promise<T> {
  const file = mcpFile(workspace);
  const previous = queues.get(file) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    const data = await readMcpFile(workspace);
    const result = await change(data);
    await atomicWrite(file, JSON.stringify(data, null, 2) + "\n");
    return result;
  });
  queues.set(file, next);
  writing.add(next);
  void next.finally(() => {
    writing.delete(next);
    if (queues.get(file) === next) queues.delete(file);
  }).catch(() => {});
  return next;
}

/** Resolves when every write started so far has finished; the daemon waits for it before it exits. */
export async function settledWrites(): Promise<void> {
  while (writing.size) await Promise.allSettled([...writing]);
}

async function atomicWrite(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
    await chmod(file, 0o600);
    const directory = await open(dirname(file), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await rm(temporary, { force: true });
  }
}
