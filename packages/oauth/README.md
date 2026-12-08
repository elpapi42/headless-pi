# Headless Pi OAuth documents

A Cloudflare Worker that publishes Headless Pi's OAuth Client ID Metadata Documents. When an MCP server's authorization server supports them, `hpi mcp add` and `hpi mcp login` identify Headless Pi by one of these documents instead of registering a client. The authorization server fetches the client ID, which is the document's own URL.

| Path | Redirect URI | Used when |
| --- | --- | --- |
| `/oauth/client.json` | `http://127.0.0.1/callback` | the authorization server sends `iss` in authorization responses (RFC 9207) |
| `/oauth/<id>/client.json` | `http://127.0.0.1/callback/<id>` | it does not; `<id>` is the 12-character callback ID that `@earendil-works/pi-mcp` derives from the MCP server's URL |

Loopback redirect URIs match on any port (RFC 8252). Each document names Headless Pi as a native public client (`token_endpoint_auth_method: "none"`) with the authorization code and refresh token grants. `/` redirects to the repository; every other path is 404.

Live at `https://hpi.elpapi42.com/oauth/`. The documents' URLs are client IDs that authorization servers bind tokens to, so they must never change: moving them signs every user out of servers that use them. The SDK's `CLIENT_METADATA_BASE_URL` (`packages/sdk/src/daemon/builtins/mcp/documents.ts`) holds the base URL, and its `listsRedirectUrl` must accept exactly the redirect URIs listed here. To serve the documents elsewhere, deploy this Worker on your own domain and set `HPI_MCP_CLIENT_METADATA_URL` for the daemon to its `/oauth` base URL.

```sh
npm test            # the Worker's own tests; test/integration/mcp.test.mjs signs in through it
npx wrangler deploy # from this folder, with an account that owns the domain in wrangler.toml
```

The Worker has no dependencies and no bindings.
