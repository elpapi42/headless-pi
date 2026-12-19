# Headless Pi HTTP API

The daemon serves an HTTP API, and the SDK and the `hpi` CLI are its clients. Anything that speaks HTTP can use it directly: JSON for requests and answers, and server-sent events (SSE) for streams.

By default the daemon listens on `127.0.0.1:24744`, so only this machine reaches it, and it asks for no credentials. Web pages are always refused, and a token can be required: see [Security](#security).

## Address

- The daemon listens on `--listen <host:port>` (`hpi daemon start --listen`, saved in the service; first default `127.0.0.1:24744`). Port `0` picks a free port.
- The running daemon writes its address to `$XDG_RUNTIME_DIR/hpi/daemon.json` (mode 0600). Clients on the same machine read it there.
- Clients elsewhere use `HPI_URL`, `hpi --url`, or `connect({ url })`. These come before the local file.
- A client knows the daemon is its own machine's when the daemon it reached is the one that wrote that file (the same `instanceId`), however it got the address; the SDK shows it as `client.local`. Only then do paths of the client's machine mean anything to the daemon: the CLI takes the harness of the current directory, and `hpi harness start` registers it. With any other daemon the CLI needs the harness named, with `-h` or `HPI_HARNESS`, and starts a new one only from an absolute path on the daemon's machine.

## Security

Whoever can call the API can do everything the daemon can, which includes running commands as its user. Local use needs no setup, and three protections cover the rest.

### Web pages are refused (always on)

A web page can make a browser send requests to `127.0.0.1`. Two checks stop that, and neither affects curl, the CLI, the SDK, or any program that is not a browser:

- **`Host`.** A daemon on a loopback address answers only when `Host` is `127.0.0.1`, `localhost` or `[::1]` (any port). Any other name gets `403 forbidden_host`. This stops a page whose domain was pointed at `127.0.0.1` (DNS rebinding). A proxy or tunnel that forwards its own name needs `hpi daemon start --allow-host <host>`. An allowed host with a port matches only that port.
- **`Origin`.** A request that carries an `Origin` header gets `403 forbidden_origin`. Browsers send it on every request that could change something or whose answer a page could read; other clients do not send it. To let a browser app call the API, allow its origin with `hpi daemon start --allow-origin <scheme://host[:port]>`. An allowed origin gets the CORS headers, and its `OPTIONS` preflight gets `204`.

### The token (opt-in)

`hpi daemon start --require-token` makes every request carry `Authorization: Bearer <token>`; `--no-require-token` turns it off. A missing or wrong token gets `401 unauthorized` with `WWW-Authenticate: Bearer`, on every route, `/v1/health` included.

- The daemon creates the token the first time it is required and keeps it in `<state directory>/token` (mode 0600). There is one token.
- `hpi daemon token` shows it. `hpi daemon token --rotate` saves a new one and restarts the daemon, so the old one stops working. A client that holds the token can rotate it from another machine too: see [Daemon control](#daemon-control).
- Clients on the daemon's machine need no setup: the daemon writes the token next to its address in `daemon.json`, which only its user can read. That token is sent only to the local daemon.
- Clients elsewhere set `HPI_TOKEN`, or pass `--token` to the CLI or `token` to `connect()`.

```bash
curl -s -H "Authorization: Bearer $HPI_TOKEN" http://10.0.0.5:24744/v1/harness/list
```

### Addresses beyond this machine

The daemon refuses to listen on an address that is not loopback without the token (`insecure_listen`). `--insecure` allows it, for a network where everyone who reaches the port is trusted. On such an address any `Host` is accepted; web pages are still refused.

The daemon serves plain HTTP, so over a network the token and everything else can be read in transit. Use an encrypted path:

- An SSH tunnel: `ssh -L 24744:127.0.0.1:24744 <host>`, then `HPI_URL=http://127.0.0.1:24744`. The daemon stays on loopback and needs no token.
- A private network such as Tailscale or WireGuard, with `--listen <its address>:24744 --require-token`.
- A reverse proxy or tunnel that adds TLS, with `--require-token` and `--allow-host <its hostname>`.

Other users of the daemon's machine can reach `127.0.0.1`. On a shared machine, require the token.

`GET /v1/health` reports `requireToken`, `allowOrigins` and `allowHosts`, never the token. These settings are saved in the service, like `--listen`: a later `hpi daemon start` keeps the ones it is not given. `--allow-origin` and `--allow-host` repeat, and each use replaces the saved list; `--no-allow-origin` and `--no-allow-host` empty it.

## Routes

Each route is a CLI command: `hpi harness stop` is `POST /v1/harness/stop`. Commands that only read use `GET`, and all others use `POST`; any other method gets 405. The targets that the CLI takes as `-h` and `-c` go in the query, as `harness` (id or name) and `conversation` (id). A `GET` takes its options in the query too. A `POST` takes them in a JSON body; an empty body is `{}`. An unknown query parameter or body field is refused with `invalid_request`.

| CLI | Route | Query | Body |
| --- | --- | --- | --- |
| `hpi daemon status` | `GET /v1/health` | | |
| `hpi daemon restart` | `POST /v1/daemon/restart` | | |
| `hpi daemon stop` | `POST /v1/daemon/stop` | | |
| `hpi daemon token [--rotate]` | `POST /v1/daemon/token` | | `{ rotate? }` |
| `hpi harness list` | `GET /v1/harness/list` | | |
| `hpi harness start [ref]` | `POST /v1/harness/start` | | `{ ref, name?, baseDir? }` |
| `hpi harness stop` | `POST /v1/harness/stop` | `harness` | |
| `hpi harness destroy` | `POST /v1/harness/destroy` | `harness` | |
| `hpi harness reload` | `POST /v1/harness/reload` | `harness` | |
| `hpi conversation list` | `GET /v1/conversation/list` | `harness`, `limit?`, `cursor?` | |
| `hpi conversation create` | `POST /v1/conversation/create` | `harness` | `{ model }` or `{ fork, at?, model? }`, plus `thinkingLevel?`, `extensions?`, `requestId?` |
| `hpi conversation configure` | `POST /v1/conversation/configure` | `harness`, `conversation` | `{ model?, thinkingLevel?, extensions? }` |
| `hpi send` | `POST /v1/send` | `harness`, `conversation` | `{ message, requestId?, whenBusy?, whenIdle?, wait? }` |
| `hpi watch` | `GET /v1/watch` | `harness`, `conversation?`, `tree?`, `from?`, `follow?` | |
| `hpi status` | `GET /v1/status` | `harness`, `conversation`, `tree?`, `wait?` | |
| `hpi compact` | `POST /v1/compact` | `harness`, `conversation` | `{ instructions?, wait? }` |
| `hpi abort` | `POST /v1/abort` | `harness`, `conversation` | `{ background? }` |
| `hpi models` | `GET /v1/models` | `harness`, `provider?` | |
| `hpi auth list` | `GET /v1/auth/list` | `harness` | |
| `hpi auth login` | `POST /v1/auth/login` (events) | `harness` | `{ provider, account? }` |
| `hpi auth logout` | `POST /v1/auth/logout` | `harness` | `{ provider }` |
| `hpi mcp list` | `GET /v1/mcp/list` | `harness` | |
| `hpi mcp add` | `POST /v1/mcp/add` (events) | `harness` | `{ name, server, login?, device? }` |
| `hpi mcp login` | `POST /v1/mcp/login` (events) | `harness` | `{ name, device? }` |
| `hpi mcp logout` | `POST /v1/mcp/logout` | `harness` | `{ name }` |
| `hpi mcp describe` | `POST /v1/mcp/describe` | `harness` | `{ name, description }` |
| `hpi mcp remove` | `POST /v1/mcp/remove` | `harness` | `{ name }` |
| `hpi mcp reconnect` | `POST /v1/mcp/reconnect` | `harness` | `{ name? }` |
| (a sign-in's prompts) | `POST /v1/auth/answer` | | `{ loginId, promptId, answer }` |
| (cancel a sign-in) | `POST /v1/auth/cancel` | | `{ loginId }` |

- `harness.start`'s `ref` is a path, a name or an id. A path is one on the daemon's machine. A relative path needs `baseDir`, the absolute directory it is relative to; the SDK sends its current directory only to its own machine's daemon.
- The models, provider sign-ins and MCP servers of a harness are kept in its directory (`.hpi/auth.json`, `.hpi/mcp.json`) and addressed as the harness is: `harness` names a registered harness, running or stopped. No route takes a directory, so a client on another machine needs no path of the daemon's machine.
- `send` without `requestId` gets a fresh one: the message is accepted, but a retry cannot be told apart from a new message. Send the same `requestId` again after a lost answer, and the daemon returns the first submission.
- `wait: true` holds the request open until the work settles. Closing the connection stops the wait, never the work.
- `status` answers `{ state, conversations }`: `state` is `busy` or `idle`, and `conversations` lists the conversation, then with `tree=true` the conversations it owns. With `wait=idle` or `wait=busy` the request stays open until the status is that one, and answers at once when it already is. Closing the connection ends the wait. A harness that is not running answers `harness_stopped`, also to a wait that is open when it stops.
- Query values: `conversation` and `limit` are positive integers, `tree` and `follow` are `true` or `false`, `wait` is `idle` or `busy`.
- Results are the SDK's result objects. See the [SDK reference](packages/sdk/README.md).

## Daemon control

A running daemon can restart and stop itself, so a client on another machine can ask for it. `hpi daemon restart`, `stop`, `status` and `token` follow `--url` and `HPI_URL` like every other command. Starting a daemon is not possible over the API, because nothing answers before it runs: `hpi daemon start` works only on the daemon's own machine, where it also changes the saved settings.

| Route | Answer | Then |
| --- | --- | --- |
| `POST /v1/daemon/restart` | `{ "restarting": true }` | The daemon asks systemd to restart its service. |
| `POST /v1/daemon/stop` | `{ "stopping": true }` | The daemon stops and uninstalls its service, as `hpi daemon stop` does on its machine. Data and credentials are kept. Starting it again takes access to its machine. |
| `POST /v1/daemon/token` | `{ token, rotated }` | With `{ "rotate": true }`: the daemon saves a new token, answers with it, and restarts. The old token stops working. Without `rotate`, the answer is the current token. |

- The daemon answers first and acts afterwards, because it cannot report on its own end. Confirm the result with `GET /v1/health`: after a restart, a new `instanceId` with `recovering: false`; after a stop, no answer. The SDK and the CLI do this waiting.
- These routes work only for a daemon that runs as the systemd service `hpi daemon start` installs. Any other daemon answers `501 not_supported`.
- While a restart or stop is under way, another one gets `409 daemon_restarting`. `daemon/token` on a daemon that requires no token gets `409 token_not_required`.
- They add no power: a caller of the API can already run commands as the daemon's user. The checks in [Security](#security) apply to them as to every route.

## Answers and errors

A success is `200` with the result as JSON. An error is `{ "error": { "code", "message", "details"? } }`. The code is what counts; the status follows it:

| Status | Codes |
| --- | --- |
| 400 | `invalid_request`, `invalid_cursor`, other `invalid_*` |
| 401 | `unauthorized` (the token is required and missing or wrong; with `WWW-Authenticate: Bearer`) |
| 403 | `forbidden_host`, `forbidden_origin` |
| 404 | `route_not_found`, `harness_not_found`, `conversation_not_found`, other `*_not_found` |
| 405 | `method_not_allowed` (with `Allow`) |
| 409 | `conversation_busy`, `conversation_idle`, `harness_stopped`, `name_conflict`, `daemon_restarted`, `auth_in_progress`, `daemon_restarting`, `token_not_required` |
| 413 | `request_too_large` (a body over 32 MB; a message is at most 1 MB) |
| 429 | `*_limit` |
| 501 | `not_supported` (daemon control on a daemon that is not the managed service) |
| 500 | anything else |

Every answer to an accepted caller carries `Hpi-Instance`, the daemon's instance id (a 401 or 403 does not). A request that sends `Hpi-Instance` with another id gets `daemon_restarted`, so a client learns that the daemon it knew is gone. The header is optional.

## Activity: `GET /v1/watch`

With `Accept: text/event-stream` (the default for clients such as curl), the answer is a stream:

```text
id: <cursor>
event: activity
data: {"type":"assistant_message","conversationId":2,"entryId":7,"index":0,"text":"…","cursor":"<cursor>"}

event: end
data: {}
```

- `from` is `now` (default), `start`, or a cursor; the stream starts right after it. `follow` defaults to `true`.
- A `Last-Event-ID` header takes the place of `from`, so a reconnecting SSE client resumes right after the last activity it received. History is durable: nothing is lost in between.
- `end` closes a stream: a snapshot (`follow=false`) that has sent everything, or a stopped or destroyed harness (`{ "error": … }`). A stream that closes without `end` lost its connection.
- A `: keepalive` comment comes every 15 seconds.
- The daemon writes only as fast as the client reads.

With `Accept: application/json` and `follow=false`, the answer is one page: `{ items, cursor?, done }`. Ask again with `from=<cursor>` until `done`.

## Sign-ins: events

`POST /v1/auth/login`, `/v1/mcp/add` and `/v1/mcp/login` answer with a stream of events, because a sign-in may need answers along the way:

| Event | Data |
| --- | --- |
| `login` | `{ loginId }`, always first |
| `auth` | progress: `{ type: "info" | "progress", message, links? }`, `{ type: "auth_url", url, instructions? }`, or `{ type: "device_code", userCode, verificationUri, … }` |
| `prompt` | `{ promptId, prompt }`, where `prompt` is `{ type: "text" | "secret" | "manual_code", message, placeholder? }` or `{ type: "select", message, options }` |
| `prompt.cancel` | `{ promptId }`: the prompt is no longer needed |
| `result` | the command's result, last |
| `error` | `{ code, message }`, last |

Answer a prompt with `POST /v1/auth/answer`. Closing the stream, or `POST /v1/auth/cancel`, cancels the sign-in. An error found before the sign-in starts, such as an unknown provider or harness, is an ordinary JSON error.

### Browser sign-ins from another machine

A browser sign-in ends with a redirect to a loopback address, such as `http://localhost:1455/auth/callback?code=…&state=…`. Loopback is the machine the browser runs on. The daemon listens for the redirect on its own machine, so a browser elsewhere finds nothing there. The daemon therefore also sends a `manual_code` prompt, which takes the address the browser was sent to.

A client on the browser's machine can answer that prompt by itself:

1. Read `redirect_uri` and `state` from the query of the `auth_url` event's `url`.
2. If `redirect_uri` is `http` on loopback with a port, listen on that port.
3. When the browser asks for that path with that `state`, send the request's full address (`redirect_uri` with the request's query) as the answer to the `manual_code` prompt. The prompt may come before or after the link.
4. Answer the browser once `result` or `error` arrives.

The address is safe to pass on: its code is useless without a secret that stays in the daemon. The SDK and the CLI do this when the daemon's address was given (`url`, `--url`, `HPI_URL`), and show the browser pi-ai's sign-in page. If the port is taken, they leave the prompt to the person. With this machine's own daemon they open nothing: the daemon's listener gets the browser.

## Examples

```bash
H=http://127.0.0.1:24744
curl -s $H/v1/harness/list
curl -s -X POST "$H/v1/conversation/create?harness=worker" -d '{"model":"openai/gpt-5.5"}'
curl -s -X POST "$H/v1/send?harness=worker&conversation=2" -d '{"message":"Status of the release?","wait":true}'
curl -sN "$H/v1/watch?harness=worker&conversation=2&from=start"
curl -s -H 'accept: application/json' "$H/v1/watch?harness=worker&from=start&follow=false"
curl -s "$H/v1/mcp/list?harness=worker"
curl -sN -X POST "$H/v1/auth/login?harness=worker" -d '{"provider":"openai"}'
```
