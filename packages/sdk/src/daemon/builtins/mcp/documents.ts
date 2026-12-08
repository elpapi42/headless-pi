import type { McpClientMetadataDocuments } from "@earendil-works/pi-mcp/oauth";

/**
 * Where Headless Pi publishes its OAuth Client ID Metadata Documents (the Worker in `packages/oauth`): `<base>/client.json`, and
 * `<base>/<id>/client.json` for authorization servers that do not send RFC 9207 `iss`. Each lists the loopback
 * redirect URI `http://127.0.0.1/callback` (or `/callback/<id>`), which matches on any port (RFC 8252). The document's
 * URL is the client ID, so it must not change. `HPI_MCP_CLIENT_METADATA_URL` overrides it, for tests and self-hosting.
 */
export const CLIENT_METADATA_BASE_URL = process.env.HPI_MCP_CLIENT_METADATA_URL ?? "https://hpi.elpapi42.com/oauth";

export function listsRedirectUrl(redirectUrl: string): boolean {
  try {
    const url = new URL(redirectUrl);
    return url.protocol === "http:" && url.hostname === "127.0.0.1" && /^\/callback(\/[A-Za-z0-9_-]{12})?$/.test(url.pathname) &&
      !url.search && !url.hash;
  } catch {
    return false;
  }
}

export const clientMetadataDocuments: McpClientMetadataDocuments = {
  baseUrl: CLIENT_METADATA_BASE_URL,
  listsRedirectUrl,
};

/** `client_name` when Headless Pi registers a client dynamically. */
export const CLIENT_NAME = "Headless Pi";
