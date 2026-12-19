# @elpapi42/headless-pi-sdk

TypeScript SDK for a shared Pi Durable daemon, over its [HTTP API](https://github.com/elpapi42/headless-pi/blob/master/HTTP.md). The SDK includes the compiled private daemon, LMDB, and pinned native Pi packages. The CLI is a separate package and is not required.

```sh
npm install @elpapi42/headless-pi-sdk
```

The daemon requires Linux, Node.js 22.19 or later, systemd user services, and util-linux `/usr/bin/flock`. On another system the SDK can still be a client of a daemon elsewhere (`connect({ url, token })`). The `hpi` command is [`@elpapi42/headless-pi-cli`](https://www.npmjs.com/package/@elpapi42/headless-pi-cli), always published with the same version.

```ts
import { connect, startDaemon } from "@elpapi42/headless-pi-sdk";

await startDaemon(); // Explicit persistent systemd setup and readiness check.
const client = await connect();
try {
  const harness = await client.harnesses.start("/path/to/project", { name: "worker" });
  const conversation = await client.conversations.create(harness.id, {
    model: "openrouter/openai/gpt-4.1-nano",
  });
  const activity = await client.watch(harness.id, { conversationId: conversation.id });
  const reading = (async () => {
    for await (const item of activity) console.log(JSON.stringify(item));
  })();
  try {
    const receipt = await client.send(harness.id, conversation.id, "Inspect the project", {
      requestId: "my-operation-1",
      wait: true,
    });
    console.log(receipt.settlement?.status);
  } finally {
    await activity.close();
    await reading;
  }
} finally {
  await client.close();
}
```

An independent client can use an existing ID or name without creating the harness:

```ts
const client = await connect();
try {
  const page = await client.conversations.list("worker");
  await client.send("worker", page.items[0]!.id, "Continue");
} finally {
  await client.close();
}
```

`connect()` never starts the daemon. Imports and package installation have no service side effects. `startDaemon({ stateDir?, listen?, requireToken?, insecure?, allowOrigins?, allowHosts?, timeoutMs? })` saves service configuration (state directory, `host:port` listen address, and who may call the daemon) and checks readiness. `connect({ url?, token?, timeoutMs? })` reaches the daemon at `url`, then `HPI_URL`, then the address the local daemon wrote in `$XDG_RUNTIME_DIR/hpi/daemon.json`; with none, it fails with `daemon_unavailable`. A daemon that requires a token gets `token`, then `HPI_TOKEN`; a wrong or missing one fails with `unauthorized`. The local daemon needs neither: it writes its token next to its address, and the client sends that token only to it. `timeoutMs` changes the ordinary request timeout, which defaults to 30 seconds. Wait operations have no completion timeout and still detect connection loss: the client checks the daemon every 2 seconds and closes itself, failing pending calls, when the daemon is gone or is another instance. `client.health()` returns the daemon's process, address, state directory and recovery errors.

## Daemon service

Daemon service functions are standalone exports and work without `connect()`:

```ts
import { startDaemon, stopDaemon, restartDaemon, daemonToken } from "@elpapi42/headless-pi-sdk";

await startDaemon({ stateDir: "/path/to/state" });
const info = await restartDaemon({ timeoutMs: 60_000 });
await stopDaemon(); // { stopped: true }, service uninstalled.
```

Who may call the daemon is part of the saved configuration. A setting that `startDaemon` is not given keeps its saved value:

| Option | Meaning |
| --- | --- |
| `requireToken` | Every request must carry the daemon's token. `false` turns it off. |
| `insecure` | Allows a listen address beyond this machine without the token. Without it, such an address fails with `insecure_listen`. |
| `allowOrigins` | Browser origins (`scheme://host[:port]`) whose pages may call the API. Replaces the saved list. Requests from any other web page are always refused. |
| `allowHosts` | `Host` names that a proxy or tunnel forwards. Replaces the saved list. A daemon on loopback otherwise answers only to loopback names. |

```ts
await startDaemon({ listen: "0.0.0.0:24744", requireToken: true });
const { token } = await daemonToken();              // the token this machine's daemon requires
await daemonToken({ rotate: true });                // a new token; the daemon restarts and the old one stops working
const remote = await connect({ url: "http://server:24744", token });
```

These standalone functions act on this machine's service. For a daemon you are connected to, which may be on another machine, use the client:

```ts
const remote = await connect({ url: "http://server:24744", token });
const info = await remote.daemon.restart();            // waits for the new instance; the client stays connected to it
const next = await remote.daemon.token({ rotate: true }); // new token; the daemon restarts, the client continues with it
await remote.daemon.stop();                            // { stopped: true }; service uninstalled, client closed
```

The daemon acts on its own systemd service, answers before it does, and the client confirms the outcome. `restart` ends the client's open subscriptions with `daemon_restarted`. `stop` is confirmed when the daemon no longer answers; starting it again takes `startDaemon()` on its machine. A daemon that `startDaemon()` did not install fails these with `not_supported`. If a rotation's restart cannot be confirmed in `timeoutMs` (default 60 seconds), the error is `daemon_not_ready` and its `details.token` holds the new token, which is already the saved one.

`daemonToken()` fails with `token_not_required` when the daemon requires none. `client.health()` reports `requireToken`, `allowOrigins` and `allowHosts`. The HTTP side is described in [Security](https://github.com/elpapi42/headless-pi/blob/master/HTTP.md#security).

`stopDaemon({ timeoutMs? })` disables persistent and runtime boot startup, stops the service, removes its managed unit, reloads systemd, and verifies removal. It succeeds when already uninstalled and reports partial failures so callers can retry. Data, credentials, project files, npm packages, and harness desired states remain intact. User lingering remains enabled for other services.

`restartDaemon({ timeoutMs? })` preserves the existing unit and saved state directory. It starts an installed but stopped service, waits for the daemon process reported by systemd, and reports harness recovery failures. A missing installation returns `daemon_not_installed`; call `startDaemon()` to reinstall. Reconnect SDK clients and watches after restart.

All three operations share the bootstrap lock. Stop and restart reject unsupported options, including `stateDir`. Only units managed by Headless Pi and owned by the current user are controlled; symlinked unit files and units loaded from another location return `service_conflict`. Stop removes the saved custom state-directory choice with the unit, so pass `stateDir` again when reinstalling to reuse that location.

## API

| Method | Arguments and result |
| --- | --- |
| `local` | A property: `true` when the connected daemon is this machine's own, the one that wrote the local address file, however its address was given. Paths of this machine, such as the current directory, mean something only to that daemon. |
| `harnesses.start(ref, { name? }?)` | Directory on the daemon's machine, existing ID, or name. Returns desired and observed state. Relative paths use the caller's directory, and only with the caller's own machine's daemon (`client.local`). |
| `harnesses.list()` | All declared harnesses, observed states, and errors. |
| `harnesses.stop(ref)` | Persist stopped intent, close runtime, preserve data. |
| `harnesses.destroy(ref)` | Persist absent intent, delete managed data, unregister after cleanup. |
| `conversations.create(ref, { model, thinkingLevel?, extensions?, requestId? })` | New conversation with `provider/model` and optional add/remove policy. The model must be one the daemon knows (`models.list`), or creation fails with `invalid_model`. |
| `conversations.create(ref, { fork, at?, model?, thinkingLevel?, extensions?, requestId? })` | Native fork, latest entry by default. Inherits model, thinking level and extension policy unless overridden. |
| `conversations.configure(ref, conversationId, { extensions?, model?, thinkingLevel? })` | Replace the extension policy, or clear it with `null`; switch the model or the thinking level in place. Returns the conversation summary. |
| `conversations.list(ref, { limit?, cursor? }?)` | `{ items, next? }`, including stopped harnesses. Default page size 50, maximum 500. |
| `send(ref, conversationId, message, options?)` | `{ submissionId, requestId, settlement? }`. |
| `watch(ref, { conversationId?, tree?, from?, follow? }?)` | Acknowledged async iterable with `close()`. Tree mode requires a conversation ID. |
| `status(ref, conversationId, { tree?, wait? }?)` | `{ state, conversations }`: whether the conversation is `busy` (it has a run) or `idle`. `tree` counts the conversations it owns too and lists each; `wait: "idle"` or `"busy"` answers once the status is that one. See [Status](#status). |
| `compact(ref, conversationId, { instructions?, wait? }?)` | `{ taskId, outcome?, settlement? }`. |
| `abort(ref, conversationId, { background? }?)` | Abort native work, optionally including background tasks. |
| `auth.login(harness, provider, interaction, { account? }?)` | Native authentication for a harness, returning `{ provider, type }`. With `account`, the provider is `provider@account`. |
| `auth.list(harness)` | The harness's saved credentials as `{ provider, type }[]`, without secrets. |
| `auth.logout(harness, provider)` | Remove a saved credential. Returns `{ provider, removed: true }`. |
| `models.list(harness, { provider? }?)` | Chat models of every provider configured for the harness, or of one. |
| `mcp.list(harness)` | The servers of `.hpi/mcp.json` in the harness's directory as `McpServerInfo[]`, with their status when the harness runs. |
| `mcp.add(harness, name, entry, interaction, { login?, device? }?)` | Save an entry, then set up what the server needs, prompting through `interaction` as `auth.login` does. |
| `mcp.login(harness, name, interaction, { device? }?)` | Sign in to a server again. |
| `mcp.logout(harness, name)` / `mcp.remove(harness, name)` | Forget a server's tokens / remove it. |
| `mcp.describe(harness, name, description)` | Set the entry's one-line `description`, which describes the server's namespace to the model, or remove it with `""`. |
| `mcp.reconnect(harness, name?)` | Read the file again in the running harness and connect one server, or all, again. |
| `close()` | Close this client's connection and subscriptions. |

Harness IDs have six random lowercase letters or digits, with collision retries. Names are unique. Conversation, entry, task, and submission IDs are native positive integers scoped to a harness. Tool call and request IDs are strings.

Send options are `requestId?`, `whenBusy?: "follow-up" | "steer" | "reject"`, `whenIdle?: "run" | "append" | "reject"`, and `wait?: boolean`. Defaults are follow-up, run, and no wait. `append` adds the message to an idle conversation's context as a native passive write, without starting a run; a busy conversation still follows `whenBusy`. Use the same request ID and message when retrying an uncertain submission. A `delivery_uncertain` error includes the request ID. Headless Pi does not retry mutations automatically. Native submission and task settlement types are retained in receipts.

Conversation creation also accepts a harness-scoped `requestId`. Repeating it with identical creation options returns the original conversation, including after a lost response or daemon restart. Different options return `request_id_conflict`. The receipt shares the native SQLite creation transaction and adds no LMDB index. An omitted fork entry is resolved only on the first creation. Without a request ID, each call creates a new conversation. A daemon with this addition is required.

`HpiError` has `code`, `message`, optional `details`, and `toJSON()`. A failed lifecycle command can leave accepted desired intent in place. List harnesses to inspect convergence. Reconnect explicitly after a daemon restart or a lost connection. `daemon_unavailable` means a request did not reach the daemon, or was a read; `delivery_uncertain` means a write may have been accepted, with `details.requestId` for `send` to retry it safely.

## Authentication

```ts
await client.auth.login("/home/me/project", "openrouter", {
  notify(event) { /* Show structured authorization instructions. */ },
  async prompt(prompt) {
    // Return selected option ID, entered text, or secret.
    // Respect prompt.signal if input is canceled.
    return readInputFromYourApplication(prompt);
  },
  signal: abortController.signal,
});
```

Prompt types are `text`, `secret`, `manual_code`, and `select`. Event types are `info`, `progress`, `auth_url`, and `device_code`. Applications must keep prompt answers out of their logs.

Sign-ins belong to a harness, named as everywhere else by ID or name: a registered harness, running or stopped (`harness_not_found` otherwise). The credential is saved in `.hpi/auth.json` of the harness's directory as `{ "providers": { "<provider ID>": <credential> } }`, in plain text with mode 0600. The daemon is its only writer, serializes updates and token refreshes, replaces the file atomically, keeps other keys of the file, and reads it on every use. A harness uses the sign-ins of its own directory and no others. The daemon keeps no sign-ins of its own, so the same account in two harnesses is two sign-ins. A harness whose directory is gone answers `workspace_not_found`.

### Named accounts

pi-ai keeps one credential per provider ID. To use several identities of one provider, sign in with an account name:

```ts
await client.auth.login("worker", "openai", interaction, { account: "work" });
// { provider: "openai@work", type: "oauth" }
await client.conversations.create(ref, { model: "openai@work/gpt-6-sol" });
```

The account is a provider of its own with the ID `provider@account`. It reuses the base provider's login, token refresh, model catalog, and request handling, and keeps its own credential. `auth.login("openai@work", interaction)` is the same call. The unnamed provider stays separate. An account exists exactly while its credential does: the daemon restores accounts from saved credentials before harnesses start, and `auth.logout("openai@work")` removes both. Conversations that still name a removed account fail until a login under the same name. Names match `[a-z0-9][a-z0-9._-]{0,31}`. A provider with a dynamic model list returns `account_unsupported`. Replies are recorded under the base provider's ID, because the base provider produces them.

### Models

```ts
const models = await client.models.list("worker");
// [{ model: "openai/gpt-6-sol", provider: "openai", id: "gpt-6-sol", name, reasoning, input, contextWindow, maxTokens }, ...]
```

`models.list(harness)` returns the chat models a conversation of that harness can use now: those of every provider with a saved credential in its directory or with configuration in the daemon's environment (which holds for every harness; a saved credential wins), after the provider's own credential rules. `model` is the value `conversations.create` accepts. `{ provider }` restricts the list to one provider and returns `provider_not_found` for an unknown ID. A provider whose configuration check fails is left out. Image and classifier models are not listed.

The daemon supplies the provider with the app name `Headless Pi` and one stable installation UUID saved in `auth/.device-id` of its state directory, the only thing about sign-ins it keeps there. OpenAI account login requires that host identity. The UUID persists across daemon restarts and is separate from the LMDB harness registry.

### MCP servers

```ts
const tracker = await client.mcp.add("/abs/project", "tracker", { url: "https://mcp.example.com/mcp" }, interaction);
// { name: "tracker", kind: "http", target, enabled: true, auth: "oauth", signedIn: true, status: "connected", title, tools: 12 }
```

`mcp.*` calls name the harness, registered and running or not; the daemon is the only writer of `.hpi/mcp.json` in its directory. `add` refuses a name that exists (`mcp_server_exists`), saves the entry, and then, unless `login: false`, prepares the server. An HTTP server with an authentication header, a `headersCommand`, or nothing to ask is only tested. Client credentials without a secret ask for it. Otherwise the daemon sends `initialize` without a token: a 401 or 403 (or a JSON-RPC error about authentication) with OAuth metadata (RFC 9728 protected resource metadata, then RFC 8414 authorization server metadata) starts sign-in; without metadata it asks for a key: the header (default `Authorization`), the scheme (`Bearer`, `Basic`, or none), and the key, as a `secret` prompt. A server that answers but also publishes OAuth metadata asks whether to sign in. A failed set-up leaves the entry saved, and the result carries the error.

Browser sign-in uses the configured `oauth.clientId`, else a Client ID Metadata Document published by Headless Pi at `https://hpi.elpapi42.com/oauth/` (or the base URL in `HPI_MCP_CLIENT_METADATA_URL`) when the authorization server supports them, else dynamic client registration, else it asks for the client ID and secret of an app the person registers with the redirect URI it names (`http://127.0.0.1:47823/callback` unless `oauth.callbackPort` or `oauth.callbackUrl` say otherwise). The daemon listens on loopback for the redirect and sends an `auth_url` event; a `manual_code` prompt takes the address the browser was sent to instead, for a browser on another machine, and is cancelled when the redirect arrives. A client connected with `url` or `HPI_URL` answers that prompt itself: it listens on its own machine where the link sends the browser (provider sign-ins too), withdraws the prompt from `interaction` when the browser arrives, and shows the browser the result. If the port is taken there, the prompt stays with `interaction`. The page the browser ends on is pi-ai's sign-in page. `device: true` uses the device authorization grant (RFC 8628) instead: a `device_code` event with the code and the address, while the daemon polls; the client is the configured one or one registered for the device grant. Sign-in times out after 5 minutes (15 for a device code). Only one sign-in per server runs at a time (`auth_in_progress`). `login` on a stdio server or one with header credentials returns `mcp_no_login`; on client credentials it requests a new token. `logout` removes `oauth.state` (tokens and the registered client) without telling the provider. Running harnesses of the workspace reconnect the server after `login` and `logout`, and reload the file after `add` and `remove`.

## Activity

Each object has `type`, `conversationId`, an opaque `cursor`, and type-specific fields:

| Type | Fields |
| --- | --- |
| `thinking`, `assistant_message`, `user_message` | `entryId`, `index`, `text` |
| `image` | `index`, `source`, `mimeType`, `base64`, available `entryId` or `callId` |
| `tool_call` | `callId`, `name`, `arguments`, optional `parentCallId`, `entryId`, `index` |
| `tool_result` | `callId`, optional `text`, `error`, `truncated: true`, `entryId` |
| `error` | `code`, `message`, optional `taskId` |

Parts are complete native commits, not tokens. Redacted thinking and provider signatures are omitted. Tool images precede the closing tool result. Internal prompts and compaction summaries are omitted. Watching a harness includes extension-created conversations.

`watch` defaults to `{ from: "now", follow: true }`. Set `from: "start"` for all retained activity, or `from: cursor` to resume strictly after a processed activity. Set `follow: false` for a finite snapshot fixed when the subscription attaches. Historical and new activity use the same shape and ordering.

Set `tree: true` with a `conversationId` to include the root and all recursively owned conversations. This includes background collaborators and descendants created during replay or live following, even if their creating tasks finish before the next read. Ownership is distinct from fork ancestry. Tree streams preserve each activity's source `conversationId` and do not duplicate inherited fork transcripts or include unrelated forks. A finite snapshot still excludes activity committed after attachment.

```ts
const tree = await client.watch("worker", {
  conversationId: 42,
  tree: true,
  from: lastTreeCursor ?? "start",
});
```

Conversation summaries expose optional `owner: { conversationId, taskId }` through existing metadata operations. Ownerless conversations omit it. The existing `parent` field remains the fork source. These fields are available in stopped-harness listings without loading extensions.

Save the cursor after processing each activity. After a dropped connection the subscription resumes by itself after its last activity, while the daemon is the same instance. When the daemon is gone or restarted, the subscription ends with an error and the client closes; connect again and resume with the last saved cursor. Closing a listener leaves accepted work running.

```ts
const stream = await client.watch("worker", {
  conversationId: 2,
  from: lastCursor ?? "start",
  follow: true,
});
for await (const activity of stream) {
  await processActivity(activity);
  lastCursor = activity.cursor;
}
```

Cursors identify a native commit, record, and activity offset. They remain valid across daemon and harness restarts. They belong to one harness and conversation filter. A foreign, malformed, or unavailable cursor returns `invalid_cursor`. Treat cursors as opaque. They are continuation positions, not authorization tokens or exactly-once delivery receipts. Harness-wide streams include each source entry once. Conversation streams include inherited fork entries through the native cutoff and label them with the selected conversation ID. Supplemental operational activity stays on its original conversation. Compaction does not erase old entries from replay.

Tree cursors belong to the selected harness, root conversation, and tree mode. They cannot resume a single-conversation or harness-wide stream, and existing cursors cannot resume a tree stream. Existing version-1 cursor behavior is unchanged; tree cursors use a separate version-2 encoding. The updated daemon must support the `tree` option.

Durable SQLite retains transcript content. LMDB holds ordered entry references and supplemental nested-tool/error payloads. Capture runs without watchers. Supplemental payloads first share their source transaction in a private Durable outbox document, then enter LMDB. Recovery drains pending documents and indexes missing entries before serving history. Retiring an outbox clears its payload but leaves small native document metadata. Existing transcripts are available after upgrade; previously transient supplemental activity cannot be reconstructed.

The daemon reads history in pages of at most 32 activities, normally at most 1 MiB, and streams them only as fast as the reader takes them: a subscription buffers at most 256 activities, then stops reading, so TCP holds the daemon back. A single activity is at most 32 MiB. History remains until harness destruction; stop and restart preserve it. `follow: false` works for stopped harnesses without loading extensions or resuming tasks. The HTTP API is version 1 (`/v1`); upgrade the SDK, daemon, CLI, and other clients together. Back up the complete state directory with the daemon stopped to keep SQLite and LMDB consistent.

Extensions load from `<cwd>/.hpi/extensions/` as native Durable default exports, either one object or an array. Supported direct files are `.js`, `.mjs`, `.ts`, and `.mts`, excluding `.d.ts` and `.d.mts`. For each immediate folder, `package.json` can declare `"pi": { "extensions": ["./src/main.ts"] }` with explicit relative module paths. That declaration takes precedence, including an empty array. Otherwise Headless Pi selects `index.ts`, `index.js`, `index.mts`, or `index.mjs`, in that order. Helper modules load through imports, without recursive discovery or manifest glob expansion.

Entry-point paths are sorted and deduplicated by real path, including symlinks. At startup, an entry with an invalid manifest, a missing declared file, or a load failure is left out and logged with its path (a `warning` line on the daemon's stderr), and so is a `defaultExtensions` name that did not load; the harness starts without them.

`harnesses.reload(ref)` (`hpi harness reload`) loads a running harness's workspace again: `config.json`, `SYSTEM.md`, `AGENTS.md`, skills, and the local extensions, whose own modules are imported anew (their `node_modules` stay loaded). If anything fails, nothing changes and the error (`invalid_extension` or `invalid_config`) lists every failure in `details.errors`. Otherwise the extensions are installed in place: an installed one keeps its place, a new one comes after the others, and one that is gone is uninstalled. The `mcp` built-in stays as it was, with its connections; its settings apply when the harness starts. Conversations keep running, and their next model request sees the change; a tool call already running finishes with its old code. Each reload leaves the replaced code in memory until the daemon restarts. Users place extensions in the folder and install their dependencies themselves. Headless Pi never downloads, clones, updates, or installs extension packages. Pi coding-agent factory exports require adaptation to Durable.

Native package imports from within the project share the SDK's pinned runtime. External symlink targets use normal Node resolution and need their own dependencies; a reload imports anew only modules under `.hpi/extensions/`. All harnesses share the daemon process and its failure boundary.

## Status

`status(ref, conversationId)` answers whether a conversation is working:

```ts
await client.status("worker", 42);
// { state: "idle", conversations: [{ id: 42, state: "idle" }] }

await client.status("worker", 42, { tree: true });
// { state: "busy", conversations: [{ id: 42, state: "idle" }, { id: 57, state: "busy" }] }

await client.status("worker", 42, { tree: true, wait: "idle" }); // resolves when nothing in the tree runs
```

- **States.** A conversation is `busy` while a run is working on an input and `idle` otherwise. This is the state `send` acts on: a `send` with `whenBusy: "reject"` is refused exactly while the status is `busy`, apart from the moment in which a run starts or ends.
- **`tree`.** Counts the conversations the conversation owns too, at any depth, as `watch` does with `tree`: work an extension runs in a conversation of its own, background work included. A fork that nothing owns is not part of it. `state` is `busy` when any of them is; `conversations` lists the conversation first, then the ones it owns in ID order, each with its own state. A conversation that joins the tree later counts from then on.
- **`wait`.** `"idle"` or `"busy"`: the call resolves when the status is that one, at once when it already is. The daemon does not poll; it reads again only after a commit that starts or ends a run of one of those conversations, or creates a conversation. The wait ends with `harness_stopped` when the harness stops, and with the connection when the client closes.
- **`failure`.** An idle conversation whose newest run ended without an answer carries `failure: { reason, detail? }`: `model_error`, `aborted`, `turn_limit` and the other reasons a settlement gives. The next run removes it.
- **What `idle` says.** That nothing runs at that moment. A message, a schedule or an extension can start a run right after, and between a run and the background work it leaves behind there can be a moment with no run at all.
- **Errors.** `conversation_not_found`, `harness_stopped` for a harness that is not running, and `invalid_request` for another `wait`.

## Built-in extensions

Headless Pi ships extensions of its own. They install before the workspace's local extensions, in this order:

| Name | What it adds | Settings |
| --- | --- | --- |
| `system-prompt` | `<cwd>/.hpi/SYSTEM.md` as the untagged `system` prompt section. A missing, empty, or unreadable file adds nothing. | |
| `workspace-agents` | `<cwd>/AGENTS.md`, at the workspace root, as the tagged `agents` prompt section. A missing, empty, or unreadable file adds nothing. | |
| `skills` | The skills in `<cwd>/.hpi/skills/` as the tagged `skills` prompt section, a line on how to load one and one `- name: description` line each, and the `skill` tool, which returns a skill's folder and its `SKILL.md`. Without skills it adds neither. | `callers`, `describeTools` |
| `coding-tools` | Pi Durable's coding tools: `read`, `write`, `edit`, `bash`, and any tool it adds later. `read` prepares images with pi-images. A script that reads a whole text file gets all of it, up to `maxScriptRead`, while the model still gets the first page. | `callers`, `maxScriptRead`, `describeTools` |
| `codemode` | Pi Durable's code mode extension as it is: the `codemode` tool, which runs JavaScript in a QuickJS sandbox (a worker thread) that calls the conversation's tools as `tools.<name>(args)`, the `codemode` section that names the tools scripts can call and lists their namespaces, `api()` for their declarations, and the `models` scripts use to call classifier and image models. | `inlineBudget` |
| `mcp` | The tools of the MCP servers in `<cwd>/.hpi/mcp.json`, stdio and streamable HTTP, as `mcp__<server>__<tool>`, each server a code-mode namespace `mcp__<server>`, and the tagged `mcp` section listing the enabled servers that failed or need a sign-in, and why. A server still connecting is a pending namespace. Without servers it adds neither. | `callers` (default `["tools"]`) |
| `harness` | The tagged `harness` section: that the harness is Headless Pi, which the agent can change and operate itself, with the path of the workspace's `.hpi/` folder and of the documentation for agents shipped in this package (`docs/`: the workspace, operating the harness with the `hpi` CLI, writing extensions, examples), which the agent reads when it needs it. | |

A skill is a folder with a `SKILL.md` that starts with YAML frontmatter: `description` is required, `name` defaults to the folder's name, and other fields are ignored. Skills are found recursively, through symlinks, skipping `.git` and `node_modules`; a folder with a `SKILL.md` is not searched further. A skill without valid frontmatter or a description, or whose name an earlier skill took, is skipped with a warning line on the daemon's stderr. The `skill` tool reads `SKILL.md` when called, so edits to a skill's text apply without a restart; adding, removing, or renaming a skill needs one.

`callers` sets who may call all of a built-in extension's tools: `["model"]` offers them to the model only, `["tools"]` lets only other tools, such as code mode scripts, call them, and `["model", "tools"]` or no setting allows both. Any other value fails startup. For example, `{ "skills": { "callers": ["tools"] } }` keeps the `skill` tool out of the model's tool list and leaves it to scripts.

Tools are found the way Pi Durable presents them: its `codemode` section names the tools scripts can call and lists their namespaces, one line each, and a script reads declarations with `api()` (a namespace, tools by name, or `{ query }`) before it calls a tool as `tools.<name>(args)`, the name as `api()` shows it. The tools the model is offered are declared in the request's tool list. With `describeTools: true`, `skills` and `coding-tools` also declare their tools in their own sections, generated when the harness starts: one line per tool the model may call, `- name({ parameters }): description`, then one `ts` block declaring each tool programs may call, `tools.name(args: { … }): Promise<…>`, with descriptions as comments and the type of its structured output (`string` without one). A tool appears in each part as its `callers` allows; `coding-tools` then adds the tagged `coding-tools` section.

`coding-tools` takes its tools from Pi Durable and changes only `read`. When the model calls `read`, it gets Pi Durable's result: at most 2000 lines or 50 KB, with a note on where to continue. When another tool calls it, such as a code mode script, and reads a text file without `offset` or `limit`, its value is the whole file, up to `maxScriptRead` bytes (default 1 MB, at least 50 KB); past that the call fails with the file's size, so a script never mistakes part of a file for all of it. `read`'s description ends with "Scripts receive the whole file, up to 1 MB.", with the configured size. Images are turned upright, converted, and shrunk to the model's limits by pi-images, in a worker thread that exits when idle.

`codemode` is Pi Durable's code mode extension as it is: its tool and description, and its `codemode` section, which names the tools scripts can call that the model is not offered, lists each namespace on one line with its description, and says what the offered tools resolve to in scripts. `inlineBudget` (estimated tokens, default 0, as Pi Durable) adds tool declarations to that section as far as it allows; at 0 scripts read them with `api()`. It adds nothing of its own: how to work in scripts (round trips, finding tools with `api()`, what a script can do) is for the workspace's `.hpi/SYSTEM.md` to say. Scripts choose a classifier or image model per call, by provider and id, from the daemon's model catalog; its credentials are the ones of `hpi auth login <provider>`, or the provider's API key variable in the daemon's environment. A call to a model without credentials resolves with `stopReason: "error"` and a message. At most 4 model calls of one script run at once, a limit of Pi Durable.

`mcp` reads `<cwd>/.hpi/mcp.json`, in the format other MCP clients use:

```json
{
  "mcpServers": {
    "files": { "command": "npx", "args": ["-y", "some-mcp-server"], "env": { "TOKEN": "${TOKEN}" } },
    "tracker": { "url": "https://mcp.example.com/mcp" },
    "search": { "url": "https://search.example.com/mcp", "headers": { "Authorization": "Bearer ${SEARCH_KEY}" } }
  }
}
```

A stdio server has `command`, and optionally `args`, `env`, and `cwd` (relative to the workspace). An HTTP server has `url`, and optionally `headers`, `headersCommand`, a shell command run in the workspace that prints a JSON object of headers (run again after a 401), and `oauth`. Both take `timeout` in seconds (default 60) and `enabled: false`. `${NAME}` in a command, its arguments, `env`, `cwd`, `url`, `headers`, and `oauth.clientSecret` takes the daemon's environment variable. Credentials may also be written in the file as they are: the daemon writes it with mode 0600.

An HTTP server without an `Authorization` or API key header uses OAuth. The daemon keeps its registered client and tokens in the entry's `oauth.state`, sends the access token, refreshes it before it expires or after a 401, and writes the new tokens back to the file. `oauth` also takes `clientId`, `clientSecret`, `callbackPort`, `callbackUrl`, `scope`, `clientName`, `clientRegistration` (`auto`, `dcr`, or `cimd`), and `authServerMetadataUrl`. With `grantType: "client_credentials"`, `clientId`, `clientSecret`, and `tokenUrl` (and optionally `scope` and `tokenAuthMethod`, `client_secret_basic` by default), the daemon requests its own tokens from the token endpoint. A server that needs a person to sign in reports `needs-login`.

Servers connect at the same time when the harness starts. When their tools are for scripts only (the default), the harness does not wait for them: a server still connecting is a pending namespace (Pi Durable 1.10), which the `codemode` section lists as connecting, and a script's call to one of its tools, or `api()` on it, waits for the server up to a minute. When the model is offered MCP tools (`callers` includes `model`), the harness waits at most 15 seconds for them. A server that fails does not stop the harness: the section says why it is not connected, a server that failed for any reason other than its credentials is retried in the background (after 5 seconds, then twice as long each time, up to 5 minutes), and its tools appear in running conversations when it connects. A server that changes its tool list updates them too. Tools are named `mcp__<server>__<tool>` (shortened with a hash past 64 characters), take the server's input schema, and return its structured content, or the text when the tool declares no output schema. A tool call that fails, or that the server answers with an error, returns `{ error }` to a script instead of throwing. Text past 1 MB keeps its start and its end around a marker. Tool calls are never repeated after a restart (`replay: "unsafe"`), and a call is sent again only when the server forgot the session. A file that is not valid JSON fails startup; an invalid server entry only fails that server.

Each connected server is a code-mode namespace, `mcp__<server>` (`-` becomes `_`), as Pi's coding agent declares it: Pi Durable's `codemode` section lists it on one line, and `api("<server>")` shows its tools' signatures, or an index of their names for a large server, with its instructions (up to 4 KB; long ones through `describeNamespace()`). Its line describes it with the entry's `description` (set it with `hpi mcp describe`), else the server's own description from `initialize`, else the first line of its instructions, else its title. A tool whose input schema has a property name model providers refuse (such as `$vectorSearch`) is only for scripts, even when `callers` offers MCP tools to the model, so one tool cannot fail every request.

Built-in extensions read their files when the harness starts, and again on `harnesses.reload()`. Each one reads its settings from the key in `.hpi/config.json` that has its name, and only the fields it knows. They are selected like any other extension: with no `defaultExtensions` every one is enabled, and conversations add or remove them by name. A local extension with the same name replaces a built-in one in its place, so a workspace can change how any of them works.

## Extension selection

Set harness defaults in `<cwd>/.hpi/config.json`, using registered extension names rather than folder names:

```json
{
  "defaultExtensions": ["system-prompt", "workspace-agents", "skills", "coding-tools", "codemode", "mcp"]
}
```

A missing file or omitted setting enables all installed extensions, built-in ones first. An empty array enables none by default. The list controls extension order, including prompt section order. Headless Pi reads only the keys it knows and ignores all others, so the file can also hold settings of your own. A known key with the wrong type or value, an unknown default name, invalid JSON, or a top level that is not an object fails startup with the file path and the key. Restart the daemon after editing the file. Stopped metadata and history reads ignore this file and do not load extensions.

Conversations inherit defaults with optional additions and removals. Additions append, duplicates disappear, and removal wins when a name appears in both lists. Exact conversation extension arrays are rejected. Unknown names return `unknown_extension` before creating or changing a conversation.

```ts
const conversation = await client.conversations.create("worker", {
  model: "provider/model",
  extensions: { add: ["interactions"], remove: ["skills"] },
});

// Replace the entire policy. The previous removal of skills no longer applies.
await client.conversations.configure("worker", conversation.id, {
  extensions: { add: ["interactions"] },
});

// Clear the policy and inherit unmodified defaults.
await client.conversations.configure("worker", conversation.id, {
  extensions: null,
});
```

### Model changes

`conversations.configure(ref, id, { model: "provider/model" })` switches an existing conversation to another model. Its id and history stay. Pi Durable applies the model at the conversation's next model request, also within a run in progress; forks and children created afterwards inherit it. The model must be a chat model the daemon knows, or the call fails with `invalid_model`. A fork with `model` is the alternative that leaves the original conversation on its model.

```ts
await client.conversations.configure("worker", conversation.id, { model: "anthropic/claude-opus-5-5" });
```

### Thinking level

`thinkingLevel` on `conversations.create()` and `conversations.configure()` sets how much the model thinks before it answers: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` (exported as `THINKING_LEVELS`). The conversation summary carries it as `thinkingLevel` once it is set.

```ts
const conversation = await client.conversations.create("worker", { model: "openai/gpt-6-luna", thinkingLevel: "high" });
await client.conversations.configure("worker", conversation.id, { thinkingLevel: "low" });
```

- It applies from the conversation's next model request, also within a run in progress. A model change leaves it as it is.
- A fork keeps the level its parent had at the fork point, unless the fork names its own.
- A model that lacks the level uses the next higher one it has, or else the next lower.
- A conversation with no level is at Pi's default, `off`. A model that cannot turn thinking off then thinks as its provider's API decides, and providers differ: one may think a lot, another almost not at all. Set a level when it matters.
- An unknown level fails with `invalid_thinking_level`. With `requestId`, the level is part of the creation request: the same ID with another level fails with `request_id_conflict`.

These examples require the named extensions to be installed. Creation with no policy inherits defaults. A fork instead inherits its parent's policy at the fork point, unless given a replacement. Configuration with an omitted `extensions` field preserves the current policy. An empty object selects unmodified defaults.

Pi Durable persists policies in its native conversation agent documents. Existing policies apply to changed defaults after reopening. No LMDB schema change is required. Configuration requires a running harness and does not restart it or cancel work already running. Selection takes effect at native configuration boundaries.

All discovered modules are imported at startup, even when omitted from defaults. Selection controls tools, prompt sections, and hooks for each conversation. It does not isolate module side effects or remove globally registered native tasks.

Stopped metadata reads pause execution but require a writable SQLite connection for Pi Durable 1.6.0 initialization bookkeeping. No tasks resume during those reads.
