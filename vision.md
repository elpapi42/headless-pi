Headless Pi — a headless runtime for Pi Durable

MVP Technical Specification

1. Overview

Headless Pi is a lightweight, local-first, unopinionated control plane for "Pi Durable" (https://github.com/earendil-works/pi), inspired by "pi-fleet" (https://github.com/elpapi42/pi-fleet).

It manages multiple persistent Pi Durable harnesses, exposing them through a shared CLI ("hpi") and TypeScript SDK.

Harnesses run directly inside one daemon process, recover automatically after daemon crashes or machine reboots, and can be accessed concurrently by multiple independent clients.

Core principle: Build reusable agent execution infrastructure, not another agent application.

2. Architecture

Three components:

- Daemon: Long-running service reconciling desired harness state, hosting Pi Durable instances, routing execution, and serving an HTTP API that streams activity as server-sent events.
- SDK: TypeScript interface for harness management and conversation interaction.
- CLI ("hpi"): Thin wrapper around the SDK, exposing the same essential operations.

The CLI uses the SDK for every operation. It does not access storage, communicate with the daemon, or host Pi Durable independently of the SDK.

Communication

Clients reach the daemon over HTTP (since 2026-12-08; ZeroMQ IPC before). The API is specified in HTTP.md.

- One route per CLI command (`/v1/<group>/<command>`): GET for reads, POST for changes, targets (harness, conversation) in the query, options in the query for GET and in a JSON body for POST.
- The SDK is an HTTP client, and the CLI is an SDK client. Any other program may call the API directly.
- The daemon calls its hosted Pi Durable harnesses directly in the same process. No daemon-to-harness transport is required.
- Multiple clients can interact with and observe the same harness concurrently.
- Local use needs no credentials: the default listen address is loopback (127.0.0.1:24744).
- Requests from web pages are always refused: a daemon on loopback answers only to loopback Host names (plus "--allow-host" values), and a request with an Origin header is refused unless the origin is in "--allow-origin".
- A bearer token is opt-in ("hpi daemon start --require-token"): one token, kept in the state directory, shown by "hpi daemon token" and replaced by "hpi daemon token --rotate". The daemon writes it next to its address for clients on its machine; clients elsewhere use HPI_TOKEN, "--token" or "connect({ token })".
- An address beyond loopback requires the token, unless "--insecure" is given. The daemon serves plain HTTP; encryption is left to an SSH tunnel, a private network, or a proxy.
- A client can restart the daemon, rotate its token, and stop it over the API ("POST /v1/daemon/restart", "/v1/daemon/token", "/v1/daemon/stop"): the daemon answers, then acts on its own systemd service, and the client confirms the outcome. "hpi daemon restart", "stop", "status" and "token" follow "--url" and HPI_URL. Starting a daemon, and changing its saved settings, happen only on its machine.

Ordinary commands are one request and one JSON answer. A command with "wait: true" holds its request open until native completion or settlement, without blocking unrelated commands or clients; closing the connection stops the wait, not the work.

"watch" is a server-sent event stream whose events carry each activity's cursor as their id, so a reconnecting client resumes after its last activity (`Last-Event-ID`). The daemon writes only as fast as the client reads. Sign-ins (provider and MCP) answer with an event stream of progress, prompts and the result; answers and cancellation are separate requests, and closing the stream cancels. A browser sign-in redirects to loopback on the browser's machine, where the daemon may not be: a client that was given the daemon's address listens there for the redirect and answers the daemon's prompt for the pasted address with it. The SDK's daemon-start operation performs local service setup before the daemon can accept requests, then checks readiness with `GET /v1/health`.

The daemon is the sole writable owner of every hosted Pi Durable runtime. Each harness has its own storage and extension registry.

The MVP runs one daemon per OS user. The running daemon writes its address to a private per-user runtime directory (`$XDG_RUNTIME_DIR/hpi/daemon.json`), independent of its state directory, and local clients read it there. Remote clients name the daemon with `HPI_URL` or a `url` option. Only "hpi daemon start" accepts "--state-dir" and "--listen". The OS service configuration preserves that location across restarts and reboots. Connected clients do not select a state directory or open LMDB.

Harnesses share one process and failure boundary. A fatal process failure interrupts all hosted harnesses. A blocking extension can stall the daemon and every harness. Individual harnesses cannot be forcibly terminated independently of the daemon.

3. Desired State — LMDB

Reuse pi-fleet's "lmdb" npm package, atomic-write patterns, and restrictive directory permissions. Headless Pi uses a smaller, daemon-owned desired-state registry.

References: "store.ts" (https://github.com/elpapi42/pi-fleet/blob/master/packages/sdk/src/state/store.ts), "client.ts" (https://github.com/elpapi42/pi-fleet/blob/master/packages/sdk/src/fleet/client.ts), "control.ts" (https://github.com/elpapi42/pi-fleet/blob/master/packages/sdk/src/worker/control.ts).

Headless Pi storage layout

Default:

~/.hpi/
├── data.mdb
├── lock.mdb
├── harnesses/
│   └── <harness-id>/
│       └── session.sqlite
└── auth/

- LMDB: Desired harness configuration, ordered activity references, supplemental activity payloads, and cursor metadata, owned exclusively by the daemon.
- SQLite: Isolated Pi Durable storage for each harness.
- Runtime: The daemon's lock and address file live in a private per-user runtime directory, separate from state storage.
- Auth: The installation's ID for provider sign-ins. Provider credentials are not here: each harness keeps its own in ".hpi/auth.json" of its directory.

Only the daemon opens LMDB and Pi Durable storage. The SDK requests state and operations over HTTP. The CLI accesses them through the SDK.

Configuration resolution:

1. Explicit "hpi daemon start --state-dir <path>".
2. The location already saved in the OS service configuration.
3. "~/.hpi" for first setup.

An explicit different location conflicts with an already running daemon and returns "state_dir_conflict". When the service is stopped, an explicit location can replace its saved configuration without moving or deleting previous data. Automatic data migration and multiple daemons for one user are outside MVP scope. Only the SDK's "startDaemon" bootstrap accepts "stateDir"; connected clients have no state-directory option. "HPI_STATE_DIR" is not a client configuration mechanism.

Paths are canonicalized. Relative harness paths resolve from the SDK or CLI caller's current directory, which the SDK sends only to its own machine's daemon; paths always name the daemon's machine, and the only path a client sends is the directory of a harness to start. The state directory and runtime directory must have restrictive local permissions.

Minimal registry schema

Each harness record contains:

type HarnessSpec = {
  cwd: string;
  name?: string;
  desired: "running" | "stopped" | "absent";
};

LMDB layout:

- Root metadata: "schemaVersion" = 1.
- One named database, "harnesses": harness ID -> HarnessSpec.

The record key is the stable harness ID. The daemon maintains name and canonical-cwd indexes in memory and rebuilds them from LMDB at startup. Names and canonical working directories are unique. A name cannot equal another harness's ID. Generated IDs are checked against registered IDs and names before atomic registration, and collisions cause regeneration. Registration and desired-state changes use atomic LMDB transactions.

Observed state stays in memory: "starting", "running", "stopping", "stopped", "destroying", or "error", with an optional last error. "running" means the harness is open and available, even if its conversations are idle. List and lifecycle responses include the desired configuration and observed state. Runtime IDs, generations, endpoints, timestamps, messages, activity, and credentials are not part of HarnessSpec.

"SDK harnesses.list()" sends `GET /v1/harness/list` to the daemon. The daemon reads the LMDB harness records, adds current observed state and errors, and returns the result. The SDK never opens the database. Listing requires a reachable daemon; an unavailable daemon returns an explicit error rather than triggering direct client storage access.

An OS process-lifetime lock at the fixed per-user runtime location establishes exclusive daemon ownership across state directories. The Linux implementation uses util-linux "/usr/bin/flock --no-fork" and Node's "process.execve" to retain the daemon PID and kernel lock. A stale process ID, endpoint, or LMDB record is not proof of ownership.

4. Harness Management

Each harness:

- Has a stable ID, optional name, and working directory.
- Runs as a Pi Durable instance directly inside the daemon process.
- Owns isolated Pi Durable storage.
- Supports multiple conversations.
- Automatically loads Durable-native extensions from "<cwd>/.hpi/extensions/".
- Uses pi-ai for provider configuration and authentication.
- Recovers unfinished tasks through Pi Durable's persistence mechanisms.

The "<cwd>/.hpi/" directory is reserved for project-local Headless Pi files. It is separate from the daemon's state directory, which defaults to "~/.hpi/". Extension loading from ".hpi/extensions/", settings in ".hpi/config.json", and built-in extensions are supported.

Headless Pi ships built-in extensions and installs them before the local ones, in a fixed order. Each is an ordinary Durable extension with a registered name. A local extension with the same name replaces a built-in one in its place. Built-in extensions read their workspace files when the harness starts, and again when it reloads, and never fail because an optional file is missing or empty. Each reads its settings from the ".hpi/config.json" key named like it, and only the fields it knows.

"system-prompt" renders "<cwd>/.hpi/SYSTEM.md" as the untagged "system" section. A missing, empty, whitespace-only, or unreadable file adds nothing.

"workspace-agents" renders "<cwd>/AGENTS.md", at the workspace root, as the tagged "agents" section, after "system". A missing, empty, whitespace-only, or unreadable file adds nothing.

"skills" finds the skills in "<cwd>/.hpi/skills/": folders with a "SKILL.md" whose YAML frontmatter has a "description" and an optional "name" (the folder's name by default). It renders them as the tagged "skills" section, a line on how to load one, then one "- name: description" line per skill sorted by name, and adds the "skill" tool, which takes a name and returns the skill's folder and its "SKILL.md", read at call time. An invalid skill or a taken name is skipped with a warning in the daemon log. Without skills it adds neither the section nor the tool.

Tools are presented as Pi Durable presents them, with one standard for finding and calling them: Pi Durable's "codemode" section names the tools scripts can call and lists their namespaces (each MCP server, and each extension that declares one), one line each; a script reads declarations with "api()" and calls a tool as "tools.<name>(args)", the name as "api()" shows it. Extensions' sections say how and when to use what they bring, not their declarations. With "describeTools": true, "skills" and "coding-tools" also declare their tools in their own sections, generated at harness start from the tools as registered: a list of the calls the model may make, "- name({ parameters }): description", and a "ts" block declaring each call programs may make, "tools.name(args: { ... }): Promise<...>", typed from the parameter and structured output schemas (a string without one), with descriptions as comments. Each tool's "callers" decides which part it appears in.

"coding-tools" brings Pi Durable's coding tools as they are, built with "createCodingTools()" and an image processor (pi-images in a worker thread), so new and changed upstream tools arrive with a Pi Durable update. Only "read" changes: a call by another tool, such as a code mode script, of a whole text file (no "offset" or "limit") gives the whole file as the tool's value, up to "maxScriptRead" bytes (default 1 MB, at least 50 KB), while the model's own calls keep Pi Durable's page and note. Past the limit, an "afterTool" hook turns a nested call into an error naming the file's size; the model's call is unchanged. "read"'s description ends with "Scripts receive the whole file, up to <limit>."

"codemode" brings Pi Durable's code mode extension, built with "createCodemodeExtension()" and the QuickJS worker sandbox of "@earendil-works/pi-codemode", with its "models" (classify, generateImages, the catalog), so upstream changes to scripts arrive with a Pi Durable update. Its tool, description and "codemode" section are Pi Durable's, unchanged; "inlineBudget" (default 0) passes through. It adds no section of its own; how to work in scripts is for the workspace's system prompt.

"mcp" connects the MCP servers of "<cwd>/.hpi/mcp.json" with "@earendil-works/pi-mcp": stdio and streamable HTTP, with static headers, a "headersCommand" whose JSON output becomes headers, OAuth tokens, or the client credentials grant. Credentials are per workspace and live in the file in plain text, which the daemon alone writes, atomically and with mode 0600; OAuth tokens and registered clients are in each entry's "oauth.state". Servers connect in parallel at harness start, which waits for them at most 15 seconds only when the model is offered their tools; otherwise a server still connecting is a pending namespace, and a script's call to its tools waits for it; a failed server does not fail the harness, is retried in the background with backoff unless it needs credentials, and its tools appear in running conversations when it connects: the extension installs a new version of itself in the registry, unless a local "mcp" extension replaced it. Tools are "mcp__<server>__<tool>" with "replay: unsafe" and "callers" from the settings (default "tools"). Failures return "{ error }". Each connected server is the code-mode namespace "mcp__<server>", described by the entry's "description", else its own from "initialize", else the first line of its "instructions", else its title, with its "instructions" (up to 4 KB) for "api()". A tool whose input schema providers refuse is only for scripts. The tagged "mcp" section lists only the enabled servers that failed or need a sign-in, and why. "hpi mcp add, add-json, list, login, logout, describe, remove, reconnect" and the SDK's "client.mcp" write the file through the daemon, which reloads the harness when it runs, and relay sign-in like "hpi auth login". They name the harness as every command does, and it need not be running. "add" saves the entry first, then probes: an HTTP server refusing a token-less "initialize" with OAuth metadata gets browser sign-in (loopback redirect, or the pasted address; client from configuration, a Client ID Metadata Document, dynamic registration, or one the person registers) or, with "--device", the device authorization grant; without metadata the daemon asks for a key header. The Client ID Metadata Documents are served by the Cloudflare Worker in "packages/oauth" at "https://hpi.elpapi42.com/oauth/client.json", and "/oauth/<callback ID>/client.json" for authorization servers that do not send "iss"; their URLs are client IDs and must never change. "HPI_MCP_CLIENT_METADATA_URL" points the daemon at other documents.

"harness" adds the tagged "harness" section: that the harness is Headless Pi, which the agent can change and operate itself, the path of the workspace's ".hpi/" folder, and the path of the documentation for agents in the SDK package ("docs/": the workspace, operating the harness with the "hpi" CLI, writing extensions, and examples that the tests load). The agent reads the documentation only when it needs it, as Pi's coding agent points its model at Pi's docs. The section never changes while the harness runs. The agent acts on its harness through the "hpi" CLI in "bash", with no tools of its own; the documentation says the CLI may be missing, since Headless Pi runs from the SDK alone, and that the agent then asks the user to install it.

"hpi harness reload" ("harnesses.reload()", "POST /v1/harness/reload") applies a changed workspace to a running harness without stopping its conversations. It loads everything a start loads (config.json, SYSTEM.md, AGENTS.md, skills, built-ins, local extensions), then installs it in place, all at once and synchronously with the selected defaults: installed extensions keep their places, new ones come after, removed ones are uninstalled. If anything fails, nothing changes and the error lists every failure. A reload imports anew the local extensions' own modules: the module resolver gives each file under ".hpi/extensions/" outside "node_modules" a new URL per reload, so Node loads it again; the replaced modules stay in memory until the daemon restarts. A built-in marked "keep" ("mcp") is not created again, so its connections outlive a reload, and its settings apply at the next start. Reloads of one harness run one at a time. Conversations keep running, the one that asked for the reload too: Pi Durable gives their next phase, request or call the new registry, and a tool call already running finishes with its old code. At startup, by contrast, a local extension that fails to load is left out and logged, and so is a "defaultExtensions" name that did not load, so a broken edit never keeps a harness from starting.

A built-in extension that brings tools reads "callers" from its section of ".hpi/config.json" and gives it to all of its tools: a non-empty array of "model" and "tools", as Pi Durable defines it. Unset leaves the tools callable by both. Any other value prevents startup with the file path and the key. Extensions without tools do not read it.

Extension discovery supports direct files and immediate folders inside ".hpi/extensions/". Supported module suffixes are ".js", ".mjs", ".ts", and ".mts", excluding ".d.ts" and ".d.mts" declarations. A folder's "package.json" can declare "pi.extensions" as an array of explicit relative module paths. This declaration takes precedence, including an empty array that selects no entry points. Without a declaration, select the first available "index.ts", "index.js", "index.mts", or "index.mjs", in that order. Discovery does not recurse into helper folders or expand manifest globs. Entry points import helper modules normally.

Sort entry-point paths and deduplicate by real path so symlink aliases load once. Invalid manifests, missing declared entry files, import failures, and invalid exports prevent harness startup and identify the affected path. A missing extension directory selects no extensions. Users place or clone extension files and folders themselves and install their dependencies themselves. Headless Pi does not download, clone, update, or install extension packages.

Each entry point default-exports one native Durable extension or an array. Normal Pi coding-agent factory exports require adaptation to Durable. TypeScript uses Node-supported erasable syntax. Native "@earendil-works/*" imports from inside the project resolve through the installed SDK's pinned runtime packages, including in projects without an npm installation. Other dependencies use normal Node resolution. Symlink targets outside the project use normal Node resolution for all imports and need their own dependencies. Extension code changes require a daemon restart because Node caches imports.

Extension defaults and conversation selection

Each running harness reads "<cwd>/.hpi/config.json" at startup:

```json
{
  "defaultExtensions": ["system-prompt", "workspace-agents", "skills", "coding-tools", "codemode", "mcp"]
}
```

Names identify registered extensions, not folders. A missing file or omitted "defaultExtensions" enables all installed extensions in registration order: built-in ones first, then local ones in discovery order. An empty array enables none by default. An explicit list determines default order. Headless Pi reads only the keys it knows and ignores the rest. Invalid JSON, a top level that is not an object, a known key with the wrong type or value, and unknown default extension names prevent startup with the configuration path and the key in the error. Editing this file requires a daemon restart. Stopped metadata and history reads do not load extensions or read this file.

Conversations support only "extensions: { add?: string[]; remove?: string[] }". They always derive selection from harness defaults. Additions append in supplied order, duplicates disappear, and removal wins if a name appears in both lists. Unknown names are rejected before creating or changing a conversation. Exact conversation extension lists are not supported by Headless Pi's SDK or CLI.

Pi Durable persists the policy in its native per-conversation agent document, without a new LMDB schema. An omitted policy on a new conversation inherits defaults. Forks inherit the parent policy at the fork point unless an explicit policy replaces it. Existing conversations follow later harness-default changes through their stored add/remove policies. Configuration updates replace the complete previous policy; they do not accumulate edits. "extensions: null" clears an existing policy, while omission leaves it unchanged. An empty object also selects unmodified defaults.

All discovered modules are imported at harness startup, including extensions omitted from defaults. Selection controls per-conversation tools, prompt sections, and hooks; it does not isolate module side effects or remove globally registered native task definitions. Conversation selection changes need no daemon restart and use native configuration boundaries. They do not cancel already running work.

Lifecycle

- Starting a new directory registers its desired configuration with "desired: running".
- Starting an existing harness ID or name sets "desired: running" again.
- Stopping a harness sets "desired: stopped".
- Destroying a harness sets "desired: absent".
- A daemon reconciler serializes lifecycle work per harness and opens, closes, or deletes managed data until observed state matches the latest desired configuration. Recoverable failures retry with backoff, and their errors remain visible.
- Lifecycle commands persist intent first, then wait for convergence. A failure or timeout returns an explicit error while preserving the desired state for reconciliation. A caller timeout does not roll back accepted intent.
- Daemon process failure triggers automatic service restart and recovery of running harnesses.
- On daemon restart, all harnesses with "desired: running" are restored.
- Explicitly stopped harnesses remain stopped.
- A harness marked absent remains recorded until its runtime is closed and its managed data is deleted. Only then is the record removed. A crash resumes unfinished deletion. A start request for that harness is rejected while deletion is pending.
- Destroying a harness preserves the user's working directory, including project-local ".hpi/" files, among them its provider sign-ins.
- Execution requests to a stopped or destroying harness fail instead of changing its desired state.

This is a small desired-state reconciler. The MVP does not add manifests, infrastructure planning, resource graphs, or a separate configuration language.

The daemon must be launched automatically after machine reboot through OS service integration.

Two recovery layers:

- The OS service manager restarts the daemon, and Headless Pi reopens harnesses marked running.
- Pi Durable recovers conversations, tasks, and execution state.

5. CLI Specification

Executable: "hpi".

The CLI is human-first. Commander defines commands, validates arguments, and generates command-specific help and examples. Inquirer supplies terminal text input, arrow-key selection, and hidden secret input. The CLI still uses the public SDK for every operation.

Every command accepts the optional global "--json" flag, before or after its command path. Human output is the default, including when redirected. "--json" selects structured machine output and disables terminal UI, colors, and progress decoration. "hpi --help", "hpi <command> --help", "hpi help <command>", and "hpi --version" are human-readable by default and also accept "--json".

Harness-scoped commands share CLI target resolution through the public SDK. Explicit targets work from any directory and take priority over context. "harness start", "harness stop", "harness destroy", and "harness reload" accept only optional positional harness targets. Other harness-scoped commands accept only "-h, --harness <id|name>" for explicit harness selection.

Single-conversation operations accept "-c, --conversation <id>". "watch" uses the conversation flag as a filter. Old positional harness forms and "-H" are rejected. Conflicting repeated target flags fail before connecting. Help uses "--help" or "hpi help". Target parsing remains in the CLI; the SDK requires an explicit harness reference.

An omitted harness is "HPI_HARNESS" when it is set. Otherwise it matches the canonical current directory exactly against registered harness directories, including stopped harnesses. Do not search parent directories or save a current or last-used target.

The current directory names a harness only for this machine's own daemon: the one whose instance ID is in the local address file, however the client got its address ("client.local" in the SDK). With any other daemon the CLI never uses or sends the current directory: a command without "-h" or "HPI_HARNESS" fails with "harness_required" and the daemon's harnesses, and "harness start" takes a name, an ID, or an absolute path on the daemon's machine.

"harness start" with no target starts the current directory. Its positional target accepts a path, ID, or name. "harness stop" and "harness destroy" accept a positional ID or name, or infer the harness from the current directory when omitted. None of these three commands accepts "-h" or "--harness".

For "send", "compact", "abort", and "conversation configure", an omitted conversation selects only when the resolved harness has exactly one stored conversation. Read at most two conversation records, following pagination as needed. Do not choose the latest or active conversation, create a conversation implicitly, or start a stopped harness implicitly.

Missing or ambiguous context returns an actionable error with candidate IDs/names and an explicit command example. Machine codes are "harness_context_missing", "harness_ambiguous", "conversation_context_missing", and "conversation_ambiguous". Details include the relevant directory or harness, candidates, and example. Conversation candidates are limited to two IDs, with "more: true" when another page exists. Human receipts identify resolved targets. "watch" remains harness-wide unless filtered. Harness listing, daemon commands, and authentication stay global.

Daemon

hpi daemon start [--state-dir <path>] [--listen <host:port>] [--require-token] [--insecure] [--allow-origin <origin>]... [--allow-host <host>]...
hpi daemon status
hpi daemon token [--rotate]
hpi daemon stop
hpi daemon restart

Starts or ensures the local daemon and its boot-time service integration.

It resolves and saves the state location, installs or updates the OS service, enables boot startup and restart, starts the daemon, and waits for readiness. If the matching daemon already runs, it checks readiness and returns. Service setup failures and harness recovery failures are explicit. The command exits while the daemon stays running.

"stop" uninstalls the managed systemd service. It disables persistent and runtime startup, requests shutdown, verifies that the service stopped, removes the managed unit, reloads systemd, and verifies removal and daemon unavailability. An already uninstalled service succeeds. Partial cleanup failures return explicit errors; another call retries cleanup. Stop preserves all state, credentials, project files, installed npm packages, and harness desired states. User lingering stays enabled because other user services can require it. Without its unit, Headless Pi cannot start automatically at reboot.

"restart" requires an existing unit managed by Headless Pi and preserves its contents, boot enablement, and saved state directory. It restarts that service, including when currently stopped, and waits for the new daemon process to report readiness and complete harness recovery. A missing installation returns "daemon_not_installed" and directs the user to "hpi daemon start". Recovery failures are explicit. All active SDK connections and watchers must reconnect after restart.

Both commands use standalone SDK service operations, without connecting to the daemon first. They support "--json" and accept no state-directory option. Only "start" installs or changes service configuration. Stop removes the saved state-directory choice with the unit; a later start must receive "--state-dir" again to reuse a custom location.

Harnesses

hpi harness start [path|id|name] [--name <name>]
hpi harness list
hpi harness stop [harness]
hpi harness destroy [harness]

"start" is idempotent. Harnesses have no model setting or model default. "stop" preserves execution data. "destroy" reconciles to absence before unregistering the harness. A harness reference accepts its ID or name.

Conversations

hpi conversation create [-h <harness>] --model <provider/model>
hpi conversation create [-h <harness>] --fork <conversation> [--model <provider/model>]
hpi conversation create [-h <harness>] --fork <conversation> --at <entry> [--model <provider/model>]

hpi conversation list [-h <harness>] [--limit <n>] [--cursor <token>]

Creation also accepts repeatable "--add-extension <name>" and "--remove-extension <name>" flags, including when forking.

Creation accepts optional "--request-id <id>" and SDK "requestId". The key is scoped to the harness. Retrying identical creation options returns the original conversation after concurrent requests, an uncertain reply, or a restart. Different options return "request_id_conflict". A private session-scoped native document receipt is committed atomically with creation or fork, without an LMDB index or migration. An omitted fork entry resolves once, at first creation. Without a request ID, every call creates a new conversation.

hpi conversation configure [-h <harness>] [-c <conversation>] [--add-extension <name>] [--remove-extension <name>]
hpi conversation configure [-h <harness>] [-c <conversation>] --inherit-extensions

"--inherit-extensions" cannot combine with additions or removals. Configuration without extension flags preserves the current policy. The command returns the conversation summary and requires a running harness. No positional conversation target, "--extensions" flag, or exact-list mode is supported.

Models are configured per conversation. A new conversation receives its model through the SDK creation options or CLI "--model" flag. Pi Durable persists that model in its native per-conversation agent configuration in the harness's SQLite database. LMDB contains no model or conversation records.

Forking inherits the parent's transcript and applicable agent configuration, including its model, using Pi Durable's native fork mechanism. An explicit "--model" overrides the model on the new fork only.

When "--at" is omitted, use the latest committed entry.

"SDK conversations.list(harnessId)" sends `GET /v1/conversation/list` to the daemon. The daemon resolves the harness and scans Pi Durable's stored conversation records and per-conversation model configuration. It includes persisted forks and extension-created conversations. The result is a page with "items" and an optional opaque "next" cursor:

type ConversationSummary = {
  id: number;
  model?: string; // provider/model, omitted if native configuration has no model.
  parent?: { conversationId: number; at: number };
  owner?: { conversationId: number; taskId: number };
};

type ConversationPage = {
  items: ConversationSummary[];
  next?: string;
};

Pagination reuses native conversation scanning. It lists metadata without loading or returning transcripts or replaying activities. No separate conversation metadata index is added. Activity replay uses separate LMDB indexes.

"owner" exposes native execution ownership and is omitted for ownerless conversations. Its conversation and task IDs remain available after the creating task finishes. "parent" remains fork ancestry; a conversation can have both fields. Ownership is read from Durable's existing records without a new index or migration.

For a running harness, the daemon reads through its existing runtime. For a stopped harness, it uses non-executing native read-only access to the existing database, then closes that reader. Listing does not resume tasks or change the desired state. Reads are coordinated with lifecycle work, and a destroying harness rejects listing. A missing or unreadable database returns an explicit error instead of creating replacement storage.

Pi Durable 1.5.2 implementation constraint: "Harness.open({ readOnly: true })" pauses execution, but the SQLite initializer still writes migration bookkeeping. Stopped metadata listing therefore requires filesystem write permission even though it does not mutate conversations or schedule work.

Sending instructions

hpi send <message> [-h <harness>] [-c <conversation>]

hpi send <message> [-h <harness>] [-c <conversation>] \
  [--when-busy <follow-up|steer|reject>] \
  [--when-idle <run|append|reject>] \
  [--request-id <id>] \
  [--wait]

Defaults:

- "--when-busy follow-up"
- "--when-idle run"
- "--wait" disabled

"--when-idle append" adds the message to an idle conversation's context as a native passive write without starting a run. A busy conversation still follows "--when-busy". The same request ID covers both cases.

Without "--wait", return the durable submission ID. With it, wait for settlement. The SDK accepts a caller request ID, and "hpi send" also supports "--request-id <id>" for explicit safe retries.

Activity streaming

hpi watch [-h <harness>] [-c <conversation>] [--tree] [--from <now|start|cursor>] [--no-follow]

Stream normalized committed agent activity from all conversations in the harness, including conversations created by extensions. The optional flag filters one conversation. The SDK exposes the same stream as an async iterable. The CLI renders readable, labeled activity by default. With "--json", it writes exactly one unchanged JSON activity object per stdout line. Human rendering removes terminal control sequences and describes images without printing their base64 data. The activity contract is the same in both modes.

"--tree" requires an explicit "-c, --conversation" and includes that conversation plus all transitively owned conversations, including background collaborators and descendants created while watching. The SDK accepts "tree: true" with "conversationId". Membership follows persisted ownership, not task liveness or fork ancestry, and is refreshed before each history page. A tree stream emits each source activity once with its actual conversation ID. It does not add virtual inherited fork transcripts; a fork or its ancestor contributes its own activity only when ownership places it in the tree. Finite snapshots retain their attachment cutoff even if later descendants appear. Missing roots and invalid options fail explicitly.

Capture at the native Storage commit boundary for messages, thinking, images, tool intents, and tool results. Observe creations inside the runtime as well as SDK-created conversations. Native committed failure state supplies execution-error activities. Internal snapshots establish the adapter's baseline and are not sent to clients. Prompt documents, registry snapshots, daemon logs, and transport notifications are not agent activity. The MVP does not stream tokens or partial message updates.

Activity contract:

Each activity is a flat JSON object with "type", "conversationId", "cursor", and fields specific to its supported type:

| Type | Type-specific fields |
| --- | --- |
| "thinking" | "entryId", "index", "text" |
| "assistant_message" | "entryId", "index", "text" |
| "user_message" | "entryId", "index", "text" |
| "image" | "index", "source" (user, assistant, or tool), "mimeType", "base64", and available "entryId" or "callId" |
| "tool_call" | "callId", "name", "arguments", optional "parentCallId", "entryId", "index" |
| "tool_result" | "callId", optional "text", optional "error: { code, message }", optional "truncated: true", "entryId" |
| "error" | "code", "message", optional "taskId" |

The harness comes from the subscription. Every activity has an opaque "cursor". There is no generic "data" envelope, generic "id", per-event version, content array, or status field. The transport protocol negotiates compatibility when the SDK connects. Conversation, entry, and task IDs retain their native numeric representation. Native entry IDs associate the thinking, text, and images from one message. The zero-based "index" identifies each part's position in its native content. Native string tool call IDs associate an invocation with its result, including images. Nested calls use "parentCallId".

Emit each complete text, thinking, or image part once after its native entry is committed, in native content order. A message with readable thinking, text, and an image produces three activities. A user message is emitted when it becomes a committed transcript entry; queued admission still returns its submission ID through "send". Native tool intent and result commits produce distinct "tool_call" and "tool_result" activities. A tool call records a request to invoke a tool and does not imply execution has started. "tool_result" closes the call, with an error if it failed, was aborted, or was interrupted. Native retained output may be truncated, which is marked explicitly. Tool-result text parts are combined into "text". Images are emitted separately with "callId" before the closing "tool_result" activity. Nested tool activity comes from native committed task state when no transcript entry exists.

Thinking contains only readable reasoning text exposed by the provider. If no readable text is available, no thinking activity is emitted. Provider signatures, encrypted reasoning payloads, and redacted text are not exported or decoded. An assistant-message activity describes a committed model response part and does not mean the whole agent run is complete. Standalone generation or compaction failures emit "error" activities so clients can observe failed work without a generic lifecycle/status protocol.

Activities persist until harness destruction. Durable SQLite remains the transcript source. LMDB stores ordered native entry references rather than duplicated transcript payloads. Supplemental nested tool calls, nested results, images, and standalone errors retain full normalized payloads in LMDB because native execution documents can be retired. Capture runs even with no watcher.

The storage adapter creates a private session-scoped Durable outbox document in the same SQLite transaction as each source batch containing supplemental activity. After LMDB indexing succeeds, it retires the outbox payload. Durable retains small lifecycle metadata for retired documents. Recovery drains pending outboxes and backfills missing immutable entries before serving history or resuming tasks. No new native SQL tables or migrations are required. This covers process crashes, not a promise against every power-loss or storage-corruption scenario. Back up the complete state directory while the daemon is stopped.

LMDB adds four named databases: "activity" keyed by harness, native commit sequence, record ID, and activity offset; "activityConversations" keyed by harness, conversation, and the same position; "activityMeta" containing each harness's cursor epoch and indexed commit frontier; and "activityEntries" containing native entry scan checkpoints. A primary value is either a small entry reference or supplemental activity. No new activity ID or sequence counter is allocated.

The SDK accepts one string: "from: now" (default), "from: start", or "from: cursor". The CLI maps "--from <now|start|cursor>" directly to that string. The generated opaque cursor format cannot equal either reserved word. "follow" defaults to true. Replay precedes live delivery without a gap. "follow: false" reads a finite snapshot fixed at subscription attachment and also works for stopped harnesses without loading extensions or executing tasks. Closing a listener does not stop accepted work. History remains through stop/start and daemon restart, and is deleted with its harness. Existing transcripts can be backfilled; previously transient supplemental activity is unavailable.

Each opaque cursor encodes a format version, harness history epoch, harness/filter scope, and the native commit/record/offset position. Resume is strictly after that activity, including within a multi-part entry. A foreign, malformed, deleted, or invisible position returns "invalid_cursor". Cursors survive restart and support client-managed deduplication; they do not promise exactly-once processing. All entry-derived activities carry "entryId". Nested activity has no fabricated entry ID; "callId" links each result to its call.

Tree cursors additionally identify tree mode and the selected root. They cannot be exchanged with single-conversation or harness-wide cursors, or with a different tree root. Existing version-1 cursors remain valid for existing scopes; tree streams use version-2 cursors. This does not change activity payloads or the private transport version. Tree requests require an updated daemon.

Harness-wide history includes each source entry once. A filtered fork includes the ancestor transcript through each native fork cutoff, with the selected conversation ID, followed by its own activity. Supplemental operational activity belongs only to its original conversation. Compaction preserves historical replay. Entries and extras are ordered by commit sequence, record ID, and activity offset.

The private version-3 protocol uses acknowledged subscriptions, bounded page requests, and coalesced readiness notifications. Readers pull at most 32 activities per page, normally within 1 MiB, allowing one larger activity within the 32 MiB transport limit. Slow readers retain a position instead of an unbounded memory queue. A disconnected stream ends explicitly; callers reconnect with their last processed cursor. CLI JSON output stays JSONL. The web client loads history on selection and resumes after its last rendered cursor. The SDK, daemon, CLI, and web process must be upgraded together.

Execution controls

hpi compact [-h <harness>] [-c <conversation>] \
  [--instructions <text>] [--wait]

hpi abort [-h <harness>] [-c <conversation>]
hpi abort [-h <harness>] [-c <conversation>] --background

Map to Pi Durable's native compaction and abort operations.

Provider authentication

hpi auth login <provider> [--account <name>] [-h <id|name>]
hpi auth list [-h <id|name>]
hpi auth logout <provider> [-h <id|name>]
hpi models [--provider <id>] [-h <id|name>]

Use pi-ai's supported OAuth and API-key authentication mechanisms.

Provider sign-ins belong to a harness, as its MCP servers do, and are kept in its directory: ".hpi/auth.json" there holds one pi-ai credential per provider ID, in plain text with mode 0600, written only by the daemon and read on every use. The daemon builds one model registry per harness directory over that file, and a harness gets the registry of its own directory, so it can use its own sign-ins and no others. There is no daemon-wide store and no fallback to one. "hpi auth", "hpi models" and "hpi mcp" take the harness as every command does ("-h <id|name>", "HPI_HARNESS", or the current directory's), and so do their routes and SDK calls: no request names a directory, which keeps them usable from another machine. The harness must be registered and need not run; a directory without a harness is refused. A provider with no saved credential can still be configured by the daemon's environment, as pi-ai does it, for every harness.

pi-ai keeps one credential per provider ID. A named account is therefore a provider of its own, "<provider>@<name>", that reuses the base provider's authentication, model catalog, and request handling. Its models are listed under the account ID, and requests reach the base provider under the base ID, so provider-specific request behavior is unchanged. An account exists exactly while its credential does: the daemon restores accounts from saved credentials before harnesses recover, and logout removes both. There is no rotation, pooling, or fallback between accounts.

"hpi models" lists the chat models a harness can use: those of providers with a saved credential in its directory, or with configuration in the daemon's environment.

Credentials persist in the harness's directory and are available to that harness only. Registry metadata must not contain raw access tokens.

The daemon owns each harness's pi-ai credential store and serializes its credential updates and token refresh. The SDK handles authentication interaction with the daemon. Human CLI login uses Inquirer menus and readable browser instructions on stderr. It requires a terminal when a prompt needs input. With "--json", interaction requests use structured stderr and answers come from stdin. Credentials are never printed, and stdout contains only the final result.

Human selection uses arrow keys and Enter. JSON interaction uses the option IDs from the prompt. Secret input and manual callback codes stay hidden, and cancellation restores terminal state. The daemon supplies native provider login options with the app name "Headless Pi" and a stable UUID persisted as "auth/.device-id". OpenAI account OAuth requires this installation identity. It is not part of the LMDB registry.

Output and daemon configuration

hpi daemon start --state-dir /custom/location

Only daemon startup accepts the state location. Every other command and SDK client connects to the fixed per-user daemon endpoint.

By default, list commands show readable tables, lifecycle commands show short results, watch shows labeled live activity, and errors include corrective guidance. Harness tables show desired and observed state. Conversation lists show model, fork ancestry, execution ownership, and pagination instructions. Send remains non-blocking unless "--wait" is set; its result describes submission settlement, while watch displays agent replies.

With "--json", ordinary commands retain one JSON result on stdout: a resource, array, or operation receipt. No success envelope or human text is added. "watch --json" writes JSONL activity only. Errors and diagnostics are JSON objects on stderr, one per line. An error contains at least "error: { code, message }" and exits nonzero. Help returns structured command metadata, and version returns "{ version }". Authentication keeps stdout reserved for its final JSON result and uses structured stderr prompts with stdin answers. Existing scripts must add "--json" to preserve their previous output behavior.

Total: 12 CLI commands.

6. TypeScript SDK

The SDK provides the same operations as the CLI:

- Connect to the daemon at `--url`, `HPI_URL`, or the address the user's local daemon wrote in its runtime directory. Take the default harness from `HPI_HARNESS`.
- Discover and manage harnesses.
- Create, list, and fork conversations.
- Submit instructions with delivery semantics.
- Subscribe to normalized harness activity, optionally filtered by conversation.
- Trigger compaction and abort.
- Authenticate supported providers.

Every CLI command delegates to the SDK. The CLI parses arguments, handles terminal interaction, and renders SDK results and errors as human text or optional JSON/JSONL. SDK operations reach the owning daemon over HTTP, and the daemon calls Pi Durable directly.

Agreed SDK surface

The SDK and CLI are independently distributed packages, published to npm as "@elpapi42/headless-pi-sdk" and "@elpapi42/headless-pi-cli", always with the same version; the CLI depends on exactly the SDK of its version. The CLI executable remains "hpi". "startDaemon(options?)" handles service bootstrap, with optional "stateDir". "stopDaemon({ timeoutMs? }?)" uninstalls the managed service and returns "{ stopped: true }". "restartDaemon({ timeoutMs? }?)" restarts an existing installation and returns "DaemonInfo" after recovery. These are standalone exports. "connect()" connects to the fixed per-user endpoint and returns a client. The client has no state-directory option.

| SDK method | Arguments and behavior |
| --- | --- |
| "harnesses.start(ref, options?)" | A path, ID, or name, with optional "name" for registration. Declares the harness running and waits for convergence. |
| "harnesses.list()" | Returns desired harness configuration and observed state from the daemon. |
| "harnesses.stop(ref)" | Declares the harness stopped and waits for convergence. |
| "harnesses.destroy(ref)" | Declares the harness absent and waits for cleanup. |
| "conversations.create(ref, options)" | A model for a new conversation, or "fork" with optional "at" and model override. Optional "extensions" supplies an add/remove policy. |
| "conversations.configure(ref, conversationId, options)" | Optional "extensions" replaces the add/remove policy, "null" clears it, and omission preserves it. Returns the conversation summary. |
| "conversations.list(ref, options?)" | Optional "limit" and "cursor"; returns "items" and optional "next". |
| "send(ref, conversationId, message, options?)" | Optional "requestId", "whenBusy", "whenIdle", and "wait", matching CLI delivery semantics. |
| "watch(ref, options?)" | Optional "conversationId", "tree", "from", and "follow". Tree mode requires a conversation ID. Resolves after subscription acknowledgment to an "AsyncIterable<Activity>" with "close()". |
| "compact(ref, conversationId, options?)" | Optional "instructions" and "wait". |
| "abort(ref, conversationId, options?)" | Optional "background" includes background tasks in the abort. |
| "auth.login(harness, provider, interaction, options?)" | Interaction callbacks handle authorization URLs and input requests before the final result. Optional "account" signs in "provider@account". |
| "auth.list(harness)" | The harness's saved credentials as provider and type, without secrets. |
| "auth.logout(harness, provider)" | Removes a saved credential, and the named account that owns it. |
| "models.list(harness, options?)" | Chat models of the providers configured for the harness. Optional "provider" restricts the list. |
| "close()" | Closes this SDK client's subscriptions and connection. |

Every client method that accepts a harness reference resolves either its six-character ID or its registered name through the daemon. A script can address an existing harness without creating or starting it. An unknown reference returns an explicit error, and execution against a stopped harness fails without changing desired state.

Closing a watch subscription only unsubscribes that listener. Closing the SDK client disconnects it. Neither action stops harnesses, aborts accepted work, or changes desired state. Ordinary commands return promises, while activities arrive through the acknowledged async-iterable subscription.

Expose stable harness, conversation, entry, submission, and task IDs.

Identifier shapes:

- Harness IDs are exactly six lowercase base36 characters (a-z and 0-9), for example "k7m2qx". Headless Pi generates them with Node's cryptographic random-number generator, checks for registry ID/name collisions, and retries before atomic registration. The candidate space has 36^6 = 2,176,782,336 values. The ID is the persisted LMDB key and remains stable across stop/start and restart. Names are optional human-readable aliases. IDs are scoped to this daemon's registry and are not global cross-machine identifiers.
- Conversation IDs retain Pi Durable's native numeric IDs, for example 42. They are scoped to one harness's SQLite storage, stable across restart, and not necessarily consecutive.
- Entry, task, and submission IDs also retain native numeric IDs. Tool call IDs and caller-provided request IDs remain strings.
- A conversation is addressed by the pair of harness reference (six-character ID or name) and native conversation ID. Different harnesses may contain the same conversation number. Forks receive a new native conversation ID in their harness.

7. Concurrency and Reliability

- One active daemon process per OS user, owning one configured state directory.
- One writable Pi Durable instance per harness, owned by that daemon.
- An OS process-lifetime lock prevents competing daemons. LMDB transactions make desired-state updates atomic, and the daemon validates unique names and working directories.
- In-flight operations and callbacks must respect the current harness runtime generation.
- Commands must return explicit failures when delivery cannot be confirmed.
- Use Pi Durable's native submission IDs and request IDs for safe retry/deduplication where available.
- Crashes must not silently duplicate accepted instructions.
- Process recovery must preserve conversation and task state.
- Multiple SDK clients can safely request the same registry and harness through the daemon simultaneously.
- Harnesses share the daemon's process and failure boundary. Separate harness processes are out of scope for MVP.

The daemon targets one Unix-like host. That host can be a local machine or a single cloud VM; clients can run on the same host or reach its HTTP API from elsewhere (with the daemon's token, over an encrypted path). Multi-host orchestration is out of scope. Linux with a systemd user service is the initial service-integration target; boot before login requires user lingering. Additional OS service integrations are separate support milestones.

8. External Applications

Headless Pi is independent of its consumers.

Possible integrations:

- Linear gateway exposing harnesses as Linear agents.
- Slack or Telegram agent gateways.
- Local artifact-first editor.
- Automated development workflows.
- Custom orchestrators.

One harness can serve multiple gateways simultaneously, using separate or shared conversations.

Gateways communicate exclusively through the SDK. They do not embed Pi Durable or manage its processes.

9. Out of Scope

- WebSocket APIs. Named tokens per client and built-in TLS.
- Built-in third-party gateways.
- Production web or graphical interfaces. Clients of the SDK, such as a local playground, live outside this repository.
- Built-in agent configuration beyond harness extension defaults and conversation add/remove selection.
- Automatic skills, system-prompt, or "AGENTS.md" loading.
- Global extensions or agent profiles.
- Custom provider implementations.
- Managed cloud infrastructure or multi-machine orchestration. Running Headless Pi on one cloud VM is supported.
- Full exposure of every native Pi Durable API.
- Dedicated transcript-history browsing commands.
- Multiple daemon instances per OS user, automatic state-directory migration, and infrastructure-style manifests or planning.
- Standalone executables bundling Node.js and native dependencies. The MVP distributes compiled npm packages and requires Node.js.

10. MVP Success Criteria

A user must be able to:

1. Start the daemon and have it recover after reboot.
2. Register a harness from a working directory.
3. Automatically load local Pi Durable extensions.
4. Authenticate a supported provider.
5. Create or fork a conversation.
6. Send instructions with delivery semantics.
7. Observe normalized live harness activity from another CLI or SDK client, optionally filtered by conversation.
8. Compact or abort execution.
9. Recover the harness and unfinished work after crashes.
10. Stop or destroy a harness without automatic resurrection.
11. Read human CLI output by default, or parse results with "--json" and live activity as flat JSONL with "watch --json", with optional retained history and cursor resume.
12. Address an existing harness by its six-character ID or name from an independent SDK client.

Multiple clients must be able to interact with the same harness without competing runtime ownership.

End goal: Turn Pi Durable into an always-on, local, multi-client agent runtime with a minimal CLI/SDK control plane, reusable by independent applications without embedding or managing the harness themselves.

MCP

MCP is the built-in "mcp" extension (see built-in extensions). The standalone MCP extension, installed by hand into "<cwd>/.hpi/extensions/mcp" with its own "manage.mjs" and private credential files, came before it; a local extension named "mcp" still replaces the built-in one.

11. Project Structure and Package Boundaries

Use one npm-workspaces repository with two independently publishable packages:

```text
headless-pi/
├── vision.md
├── package.json                 # Private workspace root
├── package-lock.json
├── tsconfig.base.json
├── packages/
│   ├── sdk/
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── src/
│   │   │   ├── index.ts          # Public SDK exports
│   │   │   ├── client.ts         # Commands and subscriptions
│   │   │   ├── bootstrap.ts      # startDaemon and service setup
│   │   │   ├── protocol.ts       # Client/daemon wire contract
│   │   │   ├── types.ts          # Public resource/activity types
│   │   │   └── daemon/
│   │   │       ├── main.ts       # Separate process entry point
│   │   │       ├── server.ts     # HTTP routes and event streams
│   │   │       ├── reconciler.ts
│   │   │       ├── store.ts      # LMDB desired state
│   │   │       ├── harness.ts    # Pi Durable integration
│   │   │       ├── activities.ts
│   │   │       ├── accounts.ts   # Named accounts as providers
│   │   │       └── auth.ts
│   │   └── test/
│   └── cli/
│       ├── package.json
│       ├── tsconfig.json
│       ├── src/
│       │   ├── main.ts           # hpi executable
│       │   ├── commands.ts       # Commander definitions and SDK calls
│       │   ├── output.ts         # Human results, activity, and errors
│       │   └── auth.ts           # Inquirer and structured JSON interaction
│       └── test/
└── test/
    └── integration/             # Installed-package and recovery tests
```

The dependency direction is CLI -> SDK. The CLI declares the SDK as a runtime dependency and uses only its public API. The SDK does not depend on the CLI, and applications can install the SDK alone.

The SDK package includes the daemon as a separate process entry point. This lets "startDaemon()" install and start the service without requiring the CLI. Importing the SDK client does not load or start the daemon. The daemon hosts all active harness instances inside its one process, as specified in section 2.

The protocol remains an internal SDK module shared by the client and daemon. The MVP does not add separate daemon or protocol packages. Installing the SDK therefore also installs its Pi Durable, pi-ai, and LMDB runtime dependencies. The HTTP server and client use only Node's own modules.

Each package has its own package manifest, TypeScript build, tests, generated "dist/" directory, and published artifact. The root is private and holds workspace configuration, one lockfile, shared development configuration, and integration tests. The SDK builds before the CLI. Pin the tested SDK dependency in CLI releases.

12. Distribution and systemd Bootstrap

Compile TypeScript to JavaScript before publication. Publish the SDK's JavaScript and TypeScript declarations, including the compiled private daemon entry point. Publish the CLI as a separate npm package with a "bin" mapping:

```json
{
  "bin": {
    "hpi": "./dist/main.js"
  }
}
```

The CLI entry starts with "#!/usr/bin/env node". A global npm installation exposes the "hpi" command. Node.js remains a runtime requirement. Installing either package, importing the SDK, or calling "connect()" does not install a service or start the daemon. Service setup occurs only through explicit "startDaemon()" or "hpi daemon start".

On Linux, "startDaemon()" performs this sequence through the SDK's bootstrap module:

1. Resolve the configured state directory, the actual Node.js executable, and the installed SDK's compiled daemon entry point. Reject a conflicting state-directory request before changing service configuration. Use absolute executable paths from a persistent installation, independent of the current working directory and interactive shell PATH.
2. Resolve the user unit path as "$XDG_CONFIG_HOME/systemd/user/hpi.service", defaulting to "~/.config/systemd/user/hpi.service". Create the parent directory if needed.
3. Generate the persistent service definition with the selected state path and correctly escaped unit values. Write a changed definition atomically. The service executes the daemon module directly, rather than invoking "hpi daemon start" recursively.
4. Run "systemctl --user daemon-reload" after a unit-file change, then "systemctl --user enable --now hpi.service" to enable and start the service.
5. Configure user lingering with "loginctl enable-linger" when needed for boot before login and operation after logout. Permission or service-configuration failures return structured errors instead of claiming boot integration succeeded.
6. Wait for the daemon's `GET /v1/health` to report readiness before returning. A started systemd unit alone is not proof that Headless Pi is ready to accept commands.

Example unit for the default state directory, with illustrative executable paths replaced by the installer:

```ini
[Unit]
Description=Headless Pi daemon

[Service]
Type=exec
ExecStart=/absolute/path/to/node /absolute/path/to/installed-sdk/dist/daemon/main.js --state-dir %h/.hpi
Restart=always
RestartSec=3s
KillMode=control-group
UMask=0077

[Install]
WantedBy=default.target
```

The daemon stays in the foreground while systemd supervises its process. "Restart=always" requests automatic restart after process exit, subject to systemd's service limits. An explicit "systemctl --user stop hpi.service" still stops the service. The daemon handles termination by closing its hosted harnesses and storage so native execution state can resume on the next start.

Bootstrap is idempotent. If the matching service already runs with unchanged configuration and boot integration is complete, check readiness and return without rewriting its unit or restarting it. A running process alone does not prove that the service is enabled or user lingering is configured; complete missing setup steps or return their errors. Updating a unit requires "daemon-reload". Applying a changed executable configuration to a running process also requires an explicit "systemctl --user restart hpi.service", followed by the readiness check. A conflicting state-directory request follows the existing "state_dir_conflict" rule.

The SDK serializes start, stop, and restart through the same separate kernel lock and private bootstrap process entry. A changed unit retains a pending-readiness comment until setup and recovery succeed. A later call retries an interrupted application. Clearing that comment also reloads the unit. Service control refuses unmarked, symlinked, foreign-owned unit files and units loaded from another location. Restart validates readiness against systemd's MainPID and the saved state directory. Stop verifies shutdown and boot disablement before deleting the unit, then verifies its absence. Service command, file-removal, timeout, and recovery failures are reported instead of claiming success. No service-control operation modifies harness desired states.

Standalone binary distribution is possible separately, but native dependencies such as LMDB require additional platform packaging. It is outside the initial distribution scope.

References: [npm executable packages](https://docs.npmjs.com/cli/v11/configuring-npm/package-json/#bin), [systemd services](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html), and [user lingering](https://www.freedesktop.org/software/systemd/man/latest/loginctl.html).

13. Implementation and Validation Sequence

1. Prove the native Pi Durable adapter with a deterministic test provider and a real-provider smoke test. Verify per-conversation models, forks, authentication, committed activity extraction, and recovery. Pin the tested dependency versions because Pi Durable's API is experimental.
2. Build the daemon reconciler and SDK around one complete start/create/send/watch flow. Verify exclusive ownership and acknowledged subscriptions before submitting work.
3. Complete the SDK operations and the human-first Commander/Inquirer CLI with optional JSON/JSONL output, then add OS service installation and boot integration through SDK bootstrap. Build and package the SDK and CLI independently using the agreed workspace layout.
4. Validate human and machine output, terminal prompts and cancellation, command-specific help, two independent clients sharing a harness, six-character ID collision handling, request-ID deduplication after uncertain delivery, daemon crashes, reboot recovery, stopped-harness metadata listing, bounded history pages, cursor resume, crash-safe supplemental capture, and stopped-harness replay, and interrupted stop/destroy cleanup. Confirm that stopped or destroying harnesses do not resume automatically and that user working directories survive destruction.
5. Install the packed SDK without the CLI and verify connection, bootstrap, and runtime operations. Separately install the packed CLI and verify that it operates through its published SDK dependency. Validate unit-file generation, idempotent bootstrap, absolute runtime paths, setup failures, restart configuration, and boot readiness.
