# Headless Pi HTTP API

The daemon serves an HTTP API, and the SDK and the `hpi` CLI are its clients. Anything that speaks HTTP can use it directly: JSON for requests and answers, and server-sent events (SSE) for streams.

There is no authentication yet. By default the daemon listens on `127.0.0.1:24744`, so only this machine reaches it. With `hpi daemon start --listen 0.0.0.0:24744`, anyone who reaches the port can do everything the daemon can, which includes running commands as its user.

## Address

- The daemon listens on `--listen <host:port>` (`hpi daemon start --listen`, saved in the service; first default `127.0.0.1:24744`). Port `0` picks a free port.
- The running daemon writes its address to `$XDG_RUNTIME_DIR/hpi/daemon.json` (mode 0600). Clients on the same machine read it there.
- Clients elsewhere use `HPI_URL`, `hpi --url`, or `connect({ url })`. These come before the local file.

## Routes

Each route is a CLI command: `hpi harness stop` is `POST /v1/harness/stop`. Commands that only read use `GET`, and all others use `POST`; any other method gets 405. The targets that the CLI takes as `-h`, `-c` and `-w` go in the query, as `harness` (id or name), `conversation` (id) and `workspace` (an absolute path on the daemon's machine). A `GET` takes its options in the query too. A `POST` takes them in a JSON body; an empty body is `{}`. An unknown query parameter or body field is refused with `invalid_request`.

| CLI | Route | Query | Body |
| --- | --- | --- | --- |
| `hpi daemon status` | `GET /v1/health` | | |
| `hpi harness list` | `GET /v1/harness/list` | | |
| `hpi harness start [ref]` | `POST /v1/harness/start` | | `{ ref, name?, baseDir? }` |
| `hpi harness stop` | `POST /v1/harness/stop` | `harness` | |
| `hpi harness destroy` | `POST /v1/harness/destroy` | `harness` | |
| `hpi conversation list` | `GET /v1/conversation/list` | `harness`, `limit?`, `cursor?` | |
| `hpi conversation create` | `POST /v1/conversation/create` | `harness` | `{ model }` or `{ fork, at?, model? }`, plus `extensions?`, `requestId?` |
| `hpi conversation configure` | `POST /v1/conversation/configure` | `harness`, `conversation` | `{ model?, extensions? }` |
| `hpi send` | `POST /v1/send` | `harness`, `conversation` | `{ message, requestId?, whenBusy?, whenIdle?, wait? }` |
| `hpi watch` | `GET /v1/watch` | `harness`, `conversation?`, `tree?`, `from?`, `follow?` | |
| `hpi compact` | `POST /v1/compact` | `harness`, `conversation` | `{ instructions?, wait? }` |
| `hpi abort` | `POST /v1/abort` | `harness`, `conversation` | `{ background? }` |
| `hpi models` | `GET /v1/models` | `provider?` | |
| `hpi auth list` | `GET /v1/auth/list` | | |
| `hpi auth login` | `POST /v1/auth/login` (events) | | `{ provider, account? }` |
| `hpi auth logout` | `POST /v1/auth/logout` | | `{ provider }` |
| `hpi mcp list` | `GET /v1/mcp/list` | `workspace` | |
| `hpi mcp add` | `POST /v1/mcp/add` (events) | `workspace` | `{ name, server, login?, device? }` |
| `hpi mcp login` | `POST /v1/mcp/login` (events) | `workspace` | `{ name, device? }` |
| `hpi mcp logout` | `POST /v1/mcp/logout` | `workspace` | `{ name }` |
| `hpi mcp remove` | `POST /v1/mcp/remove` | `workspace` | `{ name }` |
| `hpi mcp reconnect` | `POST /v1/mcp/reconnect` | `workspace` | `{ name? }` |
| (a sign-in's prompts) | `POST /v1/auth/answer` | | `{ loginId, promptId, answer }` |
| (cancel a sign-in) | `POST /v1/auth/cancel` | | `{ loginId }` |

- `harness.start`'s `ref` is a path, a name or an id. A relative path needs `baseDir`, the absolute directory it is relative to; the SDK sends its current directory.
- `send` without `requestId` gets a fresh one: the message is accepted, but a retry cannot be told apart from a new message. Send the same `requestId` again after a lost answer, and the daemon returns the first submission.
- `wait: true` holds the request open until the work settles. Closing the connection stops the wait, never the work.
- Query values: `conversation` and `limit` are positive integers, `tree` and `follow` are `true` or `false`.
- Results are the SDK's result objects. See the [SDK reference](packages/sdk/README.md).

## Answers and errors

A success is `200` with the result as JSON. An error is `{ "error": { "code", "message", "details"? } }`. The code is what counts; the status follows it:

| Status | Codes |
| --- | --- |
| 400 | `invalid_request`, `invalid_cursor`, other `invalid_*` |
| 404 | `route_not_found`, `harness_not_found`, `conversation_not_found`, other `*_not_found` |
| 405 | `method_not_allowed` (with `Allow`) |
| 409 | `conversation_busy`, `conversation_idle`, `harness_stopped`, `name_conflict`, `daemon_restarted`, `auth_in_progress` |
| 413 | `request_too_large` (a body over 32 MB; a message is at most 1 MB) |
| 429 | `*_limit` |
| 500 | anything else |

Every answer carries `Hpi-Instance`, the daemon's instance id. A request that sends `Hpi-Instance` with another id gets `daemon_restarted`, so a client learns that the daemon it knew is gone. The header is optional.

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

Answer a prompt with `POST /v1/auth/answer`. Closing the stream, or `POST /v1/auth/cancel`, cancels the sign-in. An error found before the sign-in starts, such as an unknown provider or workspace, is an ordinary JSON error.

## Examples

```bash
H=http://127.0.0.1:24744
curl -s $H/v1/harness/list
curl -s -X POST "$H/v1/conversation/create?harness=worker" -d '{"model":"openai/gpt-5.5"}'
curl -s -X POST "$H/v1/send?harness=worker&conversation=2" -d '{"message":"Status of the release?","wait":true}'
curl -sN "$H/v1/watch?harness=worker&conversation=2&from=start"
curl -s -H 'accept: application/json' "$H/v1/watch?harness=worker&from=start&follow=false"
curl -s "$H/v1/mcp/list?workspace=/home/me/project"
curl -sN -X POST "$H/v1/auth/login" -d '{"provider":"openai"}'
```
