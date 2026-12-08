/**
 * Headless Pi's OAuth Client ID Metadata Documents. An MCP authorization server that supports them fetches the
 * client ID, which is the document's own URL, instead of having Headless Pi register a client:
 *
 * - `/oauth/client.json`, redirecting to `http://127.0.0.1/callback`, for servers that send the RFC 9207 `iss`.
 * - `/oauth/<id>/client.json`, redirecting to `http://127.0.0.1/callback/<id>`, one per MCP server, where `<id>` is
 *   the 12-character callback ID that `@earendil-works/pi-mcp` derives from the server's URL.
 *
 * Loopback redirect URIs match on any port (RFC 8252). The documents' URLs are client IDs that tokens are bound to,
 * so they must never change. The SDK's `listsRedirectUrl` must accept exactly the redirect URIs listed here.
 */

const CALLBACK = "http://127.0.0.1/callback";
const ID = /^[A-Za-z0-9_-]{12}$/;
const REPOSITORY = "https://github.com/elpapi42/headless-pi";

/** The document whose URL is `origin` + `path`, or `undefined` when the path names none. */
export function clientDocument(origin, path) {
  const parts = path.split("/");
  let redirect;
  if (path === "/oauth/client.json") redirect = CALLBACK;
  else if (parts.length === 4 && parts[1] === "oauth" && ID.test(parts[2]) && parts[3] === "client.json") redirect = `${CALLBACK}/${parts[2]}`;
  else return undefined;
  return {
    client_id: `${origin}${path}`,
    client_name: "Headless Pi",
    client_uri: origin,
    application_type: "native",
    redirect_uris: [redirect],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  };
}

const HEADERS = { "x-content-type-options": "nosniff" };

export default {
  async fetch(request) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed\n", { status: 405, headers: { ...HEADERS, allow: "GET, HEAD" } });
    }
    const url = new URL(request.url);
    if (url.pathname === "/") return new Response(null, { status: 302, headers: { ...HEADERS, location: REPOSITORY } });
    const document = clientDocument(url.origin, url.pathname);
    if (!document) return new Response("Not found\n", { status: 404, headers: HEADERS });
    const body = request.method === "HEAD" ? null : JSON.stringify(document);
    return new Response(body, {
      headers: { ...HEADERS, "content-type": "application/json", "cache-control": "public, max-age=300" },
    });
  },
};
