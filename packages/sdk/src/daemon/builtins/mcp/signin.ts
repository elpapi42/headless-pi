import type { McpFetch } from "@earendil-works/pi-mcp";
import {
  type AuthorizationServerMetadata,
  completeMcpSignIn,
  discoverOAuthServerInfo,
  listenForLoopbackSignIn,
  type McpOAuthServerStore,
  type McpOAuthState,
  type OAuthChallenge,
  type OAuthClientInformationMixed,
  type OAuthServerInfo,
  registerClient,
  selectResource,
  startMcpSignIn,
  waitForLoopbackSignIn,
} from "@earendil-works/pi-mcp/oauth";
import { refusedPage, signedInPage, signInFailedPage } from "../../../signin-page.js";
import type { AuthEvent, AuthPrompt } from "../../../types.js";
import { McpAuthError, oauthSettings } from "./auth.js";
import { type ServerConfig, updateMcpFile } from "./config.js";
import { CLIENT_NAME, clientMetadataDocuments } from "./documents.js";
import { oauthStore } from "./store.js";

export type HttpServer = Extract<ServerConfig, { kind: "http" }>;

/** The person signing in, through the client that asked: prompts and events relayed by the daemon. */
export interface SignInUi {
  prompt(prompt: AuthPrompt): Promise<string>;
  notify(event: AuthEvent): void;
  signal: AbortSignal;
}

/** The loopback port asked for when a server needs an OAuth app registered by hand, which needs a fixed redirect URI. */
export const DEFAULT_CALLBACK_PORT = 47823;
/** How long a person has to finish signing in. */
const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

/** The authorization server of an HTTP server, or why it has none. */
export async function discover(server: HttpServer, challenge: OAuthChallenge | undefined, signal: AbortSignal, fetchImpl?: McpFetch): Promise<OAuthServerInfo> {
  const settings = oauthSettings(server.oauth);
  const info = await discoverOAuthServerInfo(server.url, {
    ...(challenge?.resourceMetadataUrl ? { resourceMetadataUrl: challenge.resourceMetadataUrl } : {}),
    ...(settings.authServerMetadataUrl ? { authorizationServerMetadataUrl: settings.authServerMetadataUrl } : {}),
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  });
  if (!info.authorizationServerMetadata)
    throw new McpAuthError("needs_key", `Server ${server.name} publishes no OAuth metadata. Add a key in its headers, or set oauth.authServerMetadataUrl.`);
  return info;
}

/**
 * Asks for the client ID (and secret) of an OAuth app the person registered with the server, for authorization servers
 * that accept neither a Client ID Metadata Document nor dynamic registration, and saves them in the entry.
 */
async function askForClient(workspace: string, server: HttpServer, ui: SignInUi): Promise<HttpServer> {
  const port = server.oauth?.callbackPort ?? DEFAULT_CALLBACK_PORT;
  const redirect = server.oauth?.callbackUrl ?? `http://127.0.0.1:${port}/callback`;
  ui.notify({
    type: "info",
    message: `Server ${server.name} needs an OAuth app registered with its provider. Register one with the redirect URI ${redirect}, then enter its client ID and secret.`,
  });
  const clientId = (await ui.prompt({ type: "text", message: "OAuth client ID" })).trim();
  if (!clientId) throw new McpAuthError("needs_login", "Sign-in needs an OAuth client ID.");
  const clientSecret = (await ui.prompt({ type: "secret", message: "OAuth client secret (empty for a public client)" })).trim();
  const oauth = {
    ...server.oauth,
    clientId,
    ...(clientSecret ? { clientSecret } : {}),
    ...(server.oauth?.callbackUrl || server.oauth?.callbackPort ? {} : { callbackPort: port }),
  };
  await updateMcpFile(workspace, (file) => {
    const entry = file.mcpServers[server.name];
    if (!entry) throw new McpAuthError("needs_login", `Server ${server.name} was removed during sign-in.`);
    const { state, ...current } = (entry.oauth ?? {}) as Record<string, unknown>;
    entry.oauth = { ...current, ...oauth, ...(state ? { state } : {}) };
  });
  const { state: _state, ...settings } = oauth;
  return { ...server, oauth: settings };
}

/**
 * Signs in to an HTTP server in a browser: the daemon listens on loopback for the redirect, and the person may paste
 * the address their browser was sent to instead, when the browser runs on another machine. The client is the
 * configured one, else a Client ID Metadata Document, else dynamic registration, else one the person registers.
 */
export async function browserSignIn(workspace: string, input: HttpServer, ui: SignInUi, challenge?: OAuthChallenge): Promise<void> {
  const signal = AbortSignal.any([ui.signal, AbortSignal.timeout(SIGN_IN_TIMEOUT_MS)]);
  let server = input;
  const info = await discover(server, challenge, signal);
  const metadata = info.authorizationServerMetadata!;
  const configured = oauthSettings(server.oauth);
  const cimd = metadata.client_id_metadata_document_supported === true && configured.clientRegistration !== "dcr" && !configured.clientName;
  if (!configured.clientId && !cimd && !metadata.registration_endpoint) server = await askForClient(workspace, server, ui);
  const settings = oauthSettings(server.oauth);
  const store = oauthStore(workspace, server.name, { rawUrl: server.rawUrl, url: server.url, clientId: settings.clientId });
  const { callback, redirectUrl } = await listenForLoopbackSignIn({ serverUrl: server.url, store, settings, clientMetadataDocuments,
    // The same page a provider sign-in ends on, in place of a line of plain text.
    renderPage: (page) => (page.ok ? signedInPage() : page.details ? signInFailedPage(page.details) : refusedPage(page.message)) });
  let response: Promise<unknown> | undefined;
  try {
    const options = { serverUrl: server.url, store, settings, clientName: CLIENT_NAME, clientMetadataDocuments, redirectUrl, signal,
      ...(challenge ? { challenge } : {}) };
    const started = await startMcpSignIn(options);
    if (started.kind === "authorized") return;
    // Wait for the redirect before showing the address: a fast browser must not be missed.
    const waiting = waitForLoopbackSignIn({
      callback,
      authorization: started,
      signal,
      promptForRedirectUrl: (promptSignal) =>
        ui.prompt({ type: "manual_code", message: "Paste the address your browser was sent to (only if it runs on another machine)", signal: promptSignal }),
    });
    response = waiting;
    waiting.catch(() => {});
    ui.notify({ type: "auth_url", url: started.authorizationUrl, instructions: `Sign in to ${server.name} in your browser.` });
    await completeMcpSignIn({ ...options, authorization: started, response: await waiting });
  } finally {
    await callback.close();
    await response?.catch(() => {});
  }
}

type DeviceAuthorization = {
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete?: string;
  expires_in: number;
  interval?: number;
};

async function form(
  fetchImpl: McpFetch,
  url: string,
  body: URLSearchParams,
  client: OAuthClientInformationMixed,
  signal: AbortSignal,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
  body.set("client_id", client.client_id);
  if (client.client_secret) body.set("client_secret", client.client_secret);
  const response = await fetchImpl(url, { method: "POST", headers, body, redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) });
  const text = await response.text();
  let data: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
  } catch {
    // Not JSON: the status decides.
  }
  return { status: response.status, data };
}

const secureEndpoint = (value: unknown): string => {
  const url = new URL(String(value));
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!(url.protocol === "https:" || (url.protocol === "http:" && loopback))) throw new Error(`insecure endpoint ${url.origin}`);
  return url.href;
};

/**
 * Signs in with the device authorization grant (RFC 8628), for a person whose browser cannot reach the daemon: they
 * open the verification address anywhere and enter the code, while the daemon polls the token endpoint. The client is
 * the configured one, else one registered dynamically for the device grant.
 */
export async function deviceSignIn(workspace: string, server: HttpServer, ui: SignInUi, challenge?: OAuthChallenge, fetchImpl: McpFetch = fetch): Promise<void> {
  const signal = AbortSignal.any([ui.signal, AbortSignal.timeout(SIGN_IN_TIMEOUT_MS * 3)]);
  const info = await discover(server, challenge, signal, fetchImpl);
  const metadata = info.authorizationServerMetadata as AuthorizationServerMetadata;
  if (typeof metadata.device_authorization_endpoint !== "string")
    throw new McpAuthError("needs_login", `The authorization server of ${server.name} does not offer device sign-in. Run \`hpi mcp login ${server.name}\` without --device.`);
  const deviceEndpoint = secureEndpoint(metadata.device_authorization_endpoint);
  const tokenEndpoint = secureEndpoint(metadata.token_endpoint);
  const settings = oauthSettings(server.oauth);
  let client: OAuthClientInformationMixed;
  if (settings.clientId) {
    client = { client_id: settings.clientId, ...(settings.clientSecret ? { client_secret: settings.clientSecret } : {}) };
  } else if (metadata.registration_endpoint) {
    client = await registerClient(info.authorizationServerUrl, {
      metadata,
      clientMetadata: {
        client_name: settings.clientName ?? CLIENT_NAME,
        redirect_uris: ["http://127.0.0.1/callback"],
        grant_types: [DEVICE_GRANT, "refresh_token"],
        response_types: [],
        token_endpoint_auth_method: "none",
      },
      fetch: fetchImpl,
      signal,
    });
  } else {
    throw new McpAuthError("needs_login", `Device sign-in to ${server.name} needs oauth.clientId: its authorization server does not register clients.`);
  }
  const resource = selectResource(server.url, info.resourceMetadata);
  const scope = settings.scope ?? challenge?.scope ?? info.resourceMetadata?.scopes_supported?.join(" ");
  const request = new URLSearchParams();
  if (scope) request.set("scope", scope);
  if (resource) request.set("resource", resource);
  const started = await form(fetchImpl, deviceEndpoint, request, client, signal);
  const device = started.data as Partial<DeviceAuthorization>;
  if (started.status !== 200 || typeof device.device_code !== "string" || typeof device.user_code !== "string" || typeof device.verification_uri !== "string")
    throw new McpAuthError("auth_failed", `The device authorization request for ${server.name} failed (HTTP ${started.status}${typeof started.data.error === "string" ? `, ${started.data.error}` : ""}).`);
  const expiresIn = typeof device.expires_in === "number" ? device.expires_in : 600;
  let interval = typeof device.interval === "number" && device.interval > 0 ? device.interval : 5;
  ui.notify({
    type: "device_code",
    userCode: device.user_code,
    verificationUri: device.verification_uri_complete ?? device.verification_uri,
    intervalSeconds: interval,
    expiresInSeconds: expiresIn,
  });
  const deadline = Date.now() + expiresIn * 1000;
  for (;;) {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, interval * 1000);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new McpAuthError("needs_login", "Sign-in was cancelled or timed out."));
      }, { once: true });
    });
    if (Date.now() > deadline) throw new McpAuthError("needs_login", "The device code expired before sign-in finished.");
    const poll = new URLSearchParams({ grant_type: DEVICE_GRANT, device_code: device.device_code });
    if (resource) poll.set("resource", resource);
    const answer = await form(fetchImpl, tokenEndpoint, poll, client, signal);
    const error = answer.data.error;
    if (error === "authorization_pending") continue;
    if (error === "slow_down") {
      interval += 5;
      continue;
    }
    if (error === "access_denied") throw new McpAuthError("needs_login", "Sign-in was denied.");
    if (error === "expired_token") throw new McpAuthError("needs_login", "The device code expired before sign-in finished.");
    const token = answer.data.access_token;
    if (answer.status !== 200 || typeof token !== "string" || !token || typeof answer.data.token_type !== "string")
      throw new McpAuthError("auth_failed", `The token request for ${server.name} failed (HTTP ${answer.status}${typeof error === "string" ? `, ${error}` : ""}).`);
    const expires = typeof answer.data.expires_in === "number" ? answer.data.expires_in : undefined;
    const state: McpOAuthState = {
      serverUrl: server.url,
      clientInformation: client,
      tokens: answer.data as unknown as McpOAuthState["tokens"] & object,
      ...(expires !== undefined ? { tokensExpireAt: Date.now() + expires * 1000 } : {}),
      discovery: {
        authorizationServerUrl: info.authorizationServerUrl,
        authorizationServerMetadata: metadata,
        ...(info.resourceMetadata ? { resourceMetadata: info.resourceMetadata } : {}),
        ...(challenge?.resourceMetadataUrl ? { resourceMetadataUrl: challenge.resourceMetadataUrl.href } : {}),
      },
    };
    const store: McpOAuthServerStore = oauthStore(workspace, server.name, { rawUrl: server.rawUrl, url: server.url, clientId: settings.clientId });
    await store.save(state);
    return;
  }
}
