import { exec } from "node:child_process";
import type { AuthProvider, McpFetch } from "@earendil-works/pi-mcp";
import type { McpOAuthSettings } from "@earendil-works/pi-mcp/oauth";
import type { OAuthConfig, ServerConfig } from "./config.js";
import { readState, withLock, writeState } from "./store.js";

type HttpServer = Extract<ServerConfig, { kind: "http" }>;

/** An error whose message names what the user has to do, without any credential in it. */
export class McpAuthError extends Error {
  constructor(
    readonly code: "needs_login" | "needs_key" | "auth_failed",
    message: string,
  ) {
    super(message);
  }
}

/** pi-mcp's client settings from the server's `oauth` object. */
export function oauthSettings(oauth: OAuthConfig = {}): McpOAuthSettings {
  return {
    ...(oauth.clientId ? { clientId: oauth.clientId } : {}),
    ...(oauth.clientSecret ? { clientSecret: oauth.clientSecret } : {}),
    ...(oauth.callbackPort ? { callbackPort: oauth.callbackPort } : {}),
    ...(oauth.callbackUrl ? { callbackUrl: oauth.callbackUrl } : {}),
    ...(oauth.scope ? { scope: oauth.scope } : {}),
    ...(oauth.clientName ? { clientName: oauth.clientName } : {}),
    ...(oauth.clientRegistration ? { clientRegistration: oauth.clientRegistration } : {}),
    ...(oauth.authServerMetadataUrl ? { authServerMetadataUrl: new URL(oauth.authServerMetadataUrl) } : {}),
  };
}

/** Whether the configured headers already authenticate, so OAuth stays out of the way. */
export function hasStaticAuth(headers: Record<string, string>): boolean {
  return Object.keys(headers).some((key) => /^(authorization|x-api-key|api-key|x-auth-token|proxy-authorization)$/i.test(key));
}

type Saved = { clientId: string; tokenUrl: string; scope: string; accessToken: string; expiresAt?: number; renewAt?: number };

async function tokenResponse(response: Response): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("missing token response");
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 1024 * 1024) throw new Error("token response too large");
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Requests a token with the OAuth client credentials grant (RFC 6749 §4.4). */
export async function requestClientCredentialsToken(oauth: OAuthConfig, fetchImpl: McpFetch = fetch): Promise<Saved> {
  const { clientId, clientSecret, tokenUrl, scope = "", tokenAuthMethod = "client_secret_basic" } = oauth;
  if (!clientId || !tokenUrl || !clientSecret)
    throw new McpAuthError("needs_key", "Client credentials need oauth.clientId, oauth.clientSecret and oauth.tokenUrl.");
  const body = new URLSearchParams({ grant_type: "client_credentials" });
  if (scope) body.set("scope", scope);
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
  if (tokenAuthMethod === "client_secret_post") {
    body.set("client_id", clientId);
    body.set("client_secret", clientSecret);
  } else {
    const encode = (value: string) => encodeURIComponent(value).replace(/%20/g, "+");
    headers.Authorization = "Basic " + Buffer.from(`${encode(clientId)}:${encode(clientSecret)}`).toString("base64");
  }
  let status: number | undefined;
  try {
    // Never follow a redirect with client credentials.
    const response = await fetchImpl(tokenUrl, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.timeout(15000) });
    status = response.status;
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("rejected");
    }
    const data = await tokenResponse(response);
    const token = data.access_token;
    if (typeof token !== "string" || !token || /\s/.test(token) || typeof data.token_type !== "string" || data.token_type.toLowerCase() !== "bearer")
      throw new Error("not a bearer token");
    const now = Date.now();
    const ttl = data.expires_in === undefined ? undefined : Number(data.expires_in) * 1000;
    if (ttl !== undefined && !(Number.isFinite(ttl) && ttl > 0)) throw new Error("invalid lifetime");
    return {
      clientId, tokenUrl: new URL(tokenUrl).href, scope, accessToken: token,
      ...(ttl !== undefined ? { expiresAt: now + ttl, renewAt: now + ttl - Math.min(30000, ttl / 10) } : {}),
    };
  } catch {
    throw new McpAuthError("auth_failed", `The client credentials token request failed${status === undefined ? "" : ` (HTTP ${status})`}. Check oauth.tokenUrl, the client ID and secret, and the scopes.`);
  }
}

/**
 * Bearer tokens from the client credentials grant, kept in `oauth.state.clientCredentials` and renewed before they
 * expire or after a 401.
 */
export function clientCredentialsAuth(workspace: string, server: HttpServer): AuthProvider & { settled(): Promise<void> } {
  const oauth = server.oauth!;
  let renewing: Promise<string> | undefined;
  const matches = (saved: Saved) =>
    saved.clientId === oauth.clientId && saved.tokenUrl === new URL(oauth.tokenUrl!).href && saved.scope === (oauth.scope ?? "");
  const current = async () => {
    const saved = (await readState(workspace, server.name))?.clientCredentials as Saved | undefined;
    return saved && typeof saved.accessToken === "string" && matches(saved) ? saved : undefined;
  };
  const fresh = (saved: Saved | undefined, rejected?: string): saved is Saved =>
    !!saved && saved.accessToken !== rejected && (saved.renewAt === undefined || Date.now() < saved.renewAt);
  const renew = (rejected?: string) => {
    renewing ??= withLock(`refresh:${workspace}:${server.name}`, async () => {
      const saved = await current();
      if (fresh(saved, rejected)) return saved.accessToken;
      const next = await requestClientCredentialsToken(oauth);
      await writeState(workspace, server.name, server.rawUrl, { clientCredentials: next });
      return next.accessToken;
    }).finally(() => {
      renewing = undefined;
    });
    return renewing;
  };
  return {
    async token() {
      await renewing?.catch(() => {});
      const saved = await current();
      return fresh(saved) ? saved.accessToken : renew();
    },
    async onUnauthorized(context) {
      if (context.response.status === 403)
        throw new McpAuthError("auth_failed", "The server refused the client credentials token (HTTP 403). Check the scopes.");
      await renew(context.token);
    },
    async settled() {
      await renewing?.catch(() => {});
    },
  };
}

/** Runs `headersCommand` in the workspace; it prints a JSON object of header names and values. */
export function runHeadersCommand(command: string, cwd: string): Promise<Record<string, string>> {
  return new Promise((resolve, reject) => {
    exec(command, { cwd, timeout: 30000, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout) => {
      // The command's output and errors can hold credentials: none of it goes into the message.
      if (error) return reject(new McpAuthError("auth_failed", `headersCommand failed${error.code === undefined ? "" : ` (exit code ${error.code})`}.`));
      try {
        const value = JSON.parse(stdout) as unknown;
        if (!value || typeof value !== "object" || Array.isArray(value) || Object.values(value).some((item) => typeof item !== "string"))
          throw new Error();
        new Headers(value as Record<string, string>);
        resolve(value as Record<string, string>);
      } catch {
        reject(new McpAuthError("auth_failed", "headersCommand must print a JSON object of header names and string values."));
      }
    });
  });
}

/**
 * A fetch that adds the headers `headersCommand` prints. They are kept until the server answers 401; then the command
 * runs again and the request is sent once more with the new headers.
 */
export function headersCommandFetch(command: string, cwd: string, fetchImpl: McpFetch = fetch): McpFetch {
  let headers: Promise<Record<string, string>> | undefined;
  const load = (again = false) => {
    if (again || !headers) {
      headers = runHeadersCommand(command, cwd);
      headers.catch(() => {
        headers = undefined;
      });
    }
    return headers;
  };
  const send = async (input: string | URL, init: RequestInit | undefined, extra: Record<string, string>) => {
    const merged = new Headers(init?.headers);
    for (const [key, value] of Object.entries(extra)) merged.set(key, value);
    return fetchImpl(input, { ...init, headers: merged });
  };
  return async (input, init) => {
    const first = await send(input, init, await load());
    if (first.status !== 401 || (init?.body !== undefined && init.body !== null && typeof init.body !== "string")) return first;
    await first.body?.cancel().catch(() => {});
    return send(input, init, await load(true));
  };
}
