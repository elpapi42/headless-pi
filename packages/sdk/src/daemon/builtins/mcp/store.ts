import type { McpOAuthServerStore, McpOAuthState } from "@earendil-works/pi-mcp/oauth";
import { readMcpFile, updateMcpFile } from "./config.js";

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const sameUrl = (a: unknown, b: string) => {
  try {
    return typeof a === "string" && new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
};

const locks = new Map<string, Promise<unknown>>();

/** Runs `fn` after every earlier holder of `key`; the daemon is the only process that writes `.hpi/mcp.json`. */
export function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(fn);
  locks.set(key, next);
  void next.finally(() => {
    if (locks.get(key) === next) locks.delete(key);
  }).catch(() => {});
  return next;
}

/** The `oauth.state` of one server in `.hpi/mcp.json`, read again on every call. */
export async function readState(workspace: string, name: string): Promise<Record<string, unknown> | undefined> {
  const entry = (await readMcpFile(workspace)).mcpServers[name];
  const oauth = entry?.oauth;
  return record(oauth) && record(oauth.state) ? oauth.state : undefined;
}

/**
 * Replaces the `oauth.state` of one server, if the entry's `url` is still `rawUrl` (as written, before `${NAME}`
 * expansion); otherwise the state belongs to an entry
 * that was removed or changed meanwhile, and is dropped. `undefined` removes the state.
 */
export function writeState(workspace: string, name: string, rawUrl: string, state: Record<string, unknown> | undefined): Promise<void> {
  return updateMcpFile(workspace, (file) => {
    const entry = file.mcpServers[name];
    if (!entry || entry.url !== rawUrl) return;
    const oauth = record(entry.oauth) ? { ...entry.oauth } : {};
    if (state === undefined) delete oauth.state;
    else oauth.state = state;
    if (Object.keys(oauth).length) entry.oauth = oauth;
    else delete entry.oauth;
  });
}

/**
 * pi-mcp's OAuth state store over `mcpServers.<name>.oauth.state`. State saved for another endpoint, or for a client
 * other than the configured `oauth.clientId`, is not loaded, so a changed entry signs in again.
 */
export function oauthStore(
  workspace: string,
  name: string,
  server: { rawUrl: string; url: string; clientId?: string },
): McpOAuthServerStore {
  const { rawUrl, url, clientId } = server;
  return {
    async load() {
      const state = (await readState(workspace, name)) as McpOAuthState | undefined;
      if (!state || !sameUrl(state.serverUrl, url)) return undefined;
      if (clientId && state.clientInformation && state.clientInformation.client_id !== clientId) return undefined;
      return state;
    },
    async save(state) {
      await writeState(workspace, name, rawUrl, state as unknown as Record<string, unknown>);
    },
    withRefreshLock: (fn) => withLock(`refresh:${workspace}:${name}`, fn),
  };
}

/** A store that keeps the state in memory, for sign-in before the entry is saved. */
export function memoryStore(initial?: McpOAuthState): McpOAuthServerStore & { state(): McpOAuthState | undefined } {
  let value = initial && structuredClone(initial);
  return {
    load: () => value && structuredClone(value),
    save: (state) => {
      value = structuredClone(state);
    },
    withRefreshLock: (fn) => fn(),
    state: () => value,
  };
}
