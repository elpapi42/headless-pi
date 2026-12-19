# Headless Pi

Headless Pi hosts persistent Pi Durable harnesses in one daemon, which serves an [HTTP API](HTTP.md) (JSON, with server-sent events for streams). Independent clients use the TypeScript SDK, or the API directly. The `hpi` CLI uses the same public SDK.

Each harness has a six-character ID, a working directory, native SQLite storage, and multiple conversations. LMDB stores desired harness configuration, activity indexes, and supplemental activity payloads. The daemon restores running harnesses after a restart and leaves stopped harnesses stopped.

## Try it

To try Headless Pi without writing a client, install the terminal chat and run it in a project folder:

```sh
npm install -g @elpapi42/headless-pi-tui
cd /path/to/project
hpi-tui
```

It starts the daemon and a harness for the folder when they are missing, and opens a chat that looks like the Pi coding agent's. See [`packages/tui`](packages/tui/README.md).

## Requirements

- Linux with a systemd user manager and `loginctl`.
- Node.js 22.19 or later and npm. Node remains required after installation.
- util-linux `/usr/bin/flock` for exclusive daemon ownership and serialized service setup.
- Native LMDB support for the target platform. The package checks use Linux x64 prebuilt dependencies.

`hpi daemon start` writes a persistent user unit and enables user lingering when needed. The host must permit lingering for boot before login. Installation, SDK imports, and `connect()` do not start a service.

## Install

```sh
npm install -g @elpapi42/headless-pi-cli   # the hpi command; it brings the SDK and the daemon
npm install @elpapi42/headless-pi-sdk      # in a program that uses the SDK
npm install -g @elpapi42/headless-pi-tui   # the hpi-tui command, a terminal chat; it brings the SDK too
```

The packages always have the same version. To update, install again and restart the daemon:

```sh
npm install -g @elpapi42/headless-pi-cli@latest
hpi daemon restart
```

The service records the absolute paths of Node and of the daemon. If either moved (a Node version manager, another install prefix), run `hpi daemon start` to write the service again.

The daemon runs only on Linux. On another system the CLI and the SDK can still be clients of a daemon elsewhere (`HPI_URL`).

## Develop

```sh
npm ci
npm run build
node packages/cli/dist/main.js --help
npm test
npm run test:packages
```

`npm test` includes real native storage, HTTP, and terminal tests. Its daemons listen on free ports (`HPI_LISTEN=127.0.0.1:0`). The terminal test uses Python 3's standard library to create a PTY. The systemd test creates and removes a uniquely named transient user service. It does not replace `hpi.service`. The TUI's test drives the chat through a terminal that shows nothing, against a daemon whose model is scripted. The package tests need network access to install dependencies into temporary, independent projects.

The workspace has three independently packed npm packages, and the Worker that publishes Headless Pi's OAuth client documents:

| Directory | Package | Purpose |
| --- | --- | --- |
| `packages/sdk` | `@elpapi42/headless-pi-sdk` | Public SDK and private daemon entry |
| `packages/cli` | `@elpapi42/headless-pi-cli` | Human-first CLI with optional JSON output, built on the SDK |
| `packages/tui` | `@elpapi42/headless-pi-tui` | Terminal chat (`hpi-tui`) drawn with the Pi coding agent's components, built on the SDK |
| `packages/oauth` | `@elpapi42/headless-pi-oauth` (private) | Cloudflare Worker serving the OAuth Client ID Metadata Documents that MCP sign-in uses, at `https://hpi.elpapi42.com/oauth/` |

The SDK, the CLI and the TUI are published to npm with one shared version; the CLI and the TUI depend on exactly the SDK of their version. To release: `npm run release:version -- patch` (or `minor`, `major`, or a version) sets all three and the lockfile; run `npm test` and `npm run test:packages`; commit and push; then push the tag `v<version>` (`git tag v1.0.1 && git push origin v1.0.1`). The tag starts `.github/workflows/release.yml`, which checks that the tag is the packages' version, publishes a GitHub release with generated notes, and publishes the SDK, then the CLI and the TUI to npm through npm's trusted publishing (no token is stored; provenance is attached). A release published by hand on GitHub runs the same workflow. A version with a suffix, like `1.1.0-rc.0`, becomes a prerelease under npm's `next` tag. npm never accepts a version twice, and the workflow skips what is already published, so a failed run can be run again. The workflow does not run the tests. To try unpublished code, `npm pack` the workspaces and install the tarballs from a persistent directory.

## Use

After installing the CLI:

```sh
hpi daemon start
cd /absolute/path/to/project
hpi harness start --name worker
hpi auth login openrouter
hpi conversation create --model openrouter/openai/gpt-4.1-nano
```

Inside the project, start a watch in one terminal, then send a message from another:

```sh
hpi watch
hpi send 'Inspect this project' --wait
```

Commands take a harness with `-h <id|name>`. Without it they use `HPI_HARNESS`, and then the harness of the exact canonical current directory. Commands that need one conversation select it only when the harness has exactly one. Harness start, stop, destroy, and reload use optional positional targets, for example `hpi harness stop worker`.

Other harness-scoped commands accept only `-h, --harness` for explicit harness selection and `-c, --conversation` when applicable, for example `hpi send 'Continue' -h worker -c 2`. Help uses `--help` or `hpi help`.

Missing or ambiguous context returns an error with a command example. Sending never creates conversations or starts stopped harnesses. `watch` remains harness-wide unless filtered. Harness listing, daemon commands, and authentication stay global.

The CLI uses Commander for commands and help, and Inquirer for terminal prompts. Commands show readable tables and messages by default. Use `hpi <command> --help` or `hpi help <command>` for examples. Human output remains the default when redirected.

Every command accepts `--json`, before or after the command. This selects the existing machine contract: one JSON result on stdout, JSON errors on stderr, and JSONL for `watch --json`. Help and version also support `--json`. Existing scripts must add the flag. Machine mode has no colors or interactive widgets. Human activity output removes terminal control sequences from agent text and describes images without printing base64. JSON preserves the original activity data.

Provider sign-ins belong to a harness: `hpi auth login` saves them in `.hpi/auth.json` of the harness's directory, in plain text with mode 0600, and a harness uses the sign-ins of its own directory and no others. The harness is the one of the current directory, or `-h <id|name>`; it must be registered (`hpi harness start`) and need not be running. The same account in two harnesses is two sign-ins. Keep the file out of version control.

Run `hpi models` to list the chat models the harness can use. To use more than one identity of a provider, sign in with `hpi auth login openai --account work` and select its models as `openai@work/<model>`. `hpi auth list` shows the harness's saved credentials and `hpi auth logout <provider>` removes one.

For OpenAI account login, run `hpi auth login openai`, use the arrow keys to choose OAuth, and open the displayed authorization URL. Secrets and manual callback codes stay hidden. Interactive prompts require a terminal. For automation, `auth login --json` writes structured prompts and instructions to stderr and accepts newline-separated answers through stdin. The daemon keeps one stable installation UUID in `auth/.device-id` for provider flows that require a host identity.

Connect a harness to MCP servers with `hpi mcp`, from its directory or with `-h <id|name>`:

```bash
hpi mcp add tracker https://mcp.example.com/mcp      # signs in in your browser if the server needs it
hpi mcp add tracker https://mcp.example.com/mcp --device   # or with a code, for a browser elsewhere
hpi mcp add search https://search.example.com/mcp --header 'Authorization=Bearer ${SEARCH_KEY}'
hpi mcp add files -- npx -y some-mcp-server
hpi mcp list
hpi mcp login tracker / logout tracker / remove tracker / reconnect
```

`add` saves the server in `.hpi/mcp.json`, then asks it what it needs: OAuth sign-in (with a client registered dynamically, a client ID metadata document, or an app you register), a key (it asks for the header and the key), or nothing. The daemon writes the file and reloads the harness when it runs, so a new server's tools appear in its conversations without a restart. Secrets stay in the file (mode 0600) and never appear in output.

## HTTP API

The daemon listens on `127.0.0.1:24744` by default (`hpi daemon start --listen <host:port>`). Each route is a CLI command, with its targets in the query:

```bash
curl -s http://127.0.0.1:24744/v1/harness/list
curl -s -X POST 'http://127.0.0.1:24744/v1/send?harness=worker&conversation=2' -d '{"message":"Continue"}'
curl -sN 'http://127.0.0.1:24744/v1/watch?harness=worker&from=start'
```

Clients on the daemon's machine find it from the address it writes to `$XDG_RUNTIME_DIR/hpi/daemon.json`. Clients elsewhere set `HPI_URL`, or pass `--url` to the CLI or `url` to `connect()`. A daemon on another machine knows nothing of the directory you are in, so name the harness with `-h`, or once with `HPI_HARNESS`; the only path a request carries is the directory of a new harness (`hpi harness start /srv/project`), which is a path on the daemon's machine. A browser sign-in ends with a redirect to loopback on the browser's machine: when you name the daemon's address, the CLI and the SDK listen for it there and hand it to the daemon, and if they cannot (the port is taken), you paste the address the browser was sent to. See the [HTTP API reference](HTTP.md).

### Security and remote use

Local use needs no setup: the daemon listens on loopback and asks for no credentials. Requests from web pages are always refused, so a page in your browser cannot call it.

To use a daemon from another machine, the simplest way is an SSH tunnel, which needs no change on the daemon:

```bash
ssh -N -L 24744:127.0.0.1:24744 me@server &
HPI_URL=http://127.0.0.1:24744 hpi harness list
```

To listen on a network address instead, require the token. The daemon refuses such an address without it, unless you pass `--insecure`:

```bash
hpi daemon start --listen 0.0.0.0:24744 --require-token   # on the server
hpi daemon token                                          # on the server: shows the token
HPI_URL=http://server:24744 HPI_TOKEN=<token> hpi harness list
export HPI_URL=http://server:24744 HPI_TOKEN=<token> HPI_HARNESS=worker   # then every command is as short as at home
hpi send 'Status of the release?'
hpi auth list
```

From the other machine you can also restart the daemon, rotate its token, or stop it: `hpi daemon restart`, `hpi daemon token --rotate` and `hpi daemon stop` follow `HPI_URL` and `--url` like every other command, and the daemon acts on its own service. A stop uninstalls the service, so starting the daemon again takes access to its machine, as `hpi daemon start` always does.

The daemon serves plain HTTP: over a network you do not trust, put it behind a tunnel, a private network such as Tailscale, or a proxy that adds TLS. `hpi daemon token --rotate` replaces the token. `--allow-origin` lets a browser app call the API, and `--allow-host` names the hostname a proxy forwards. See [Security](HTTP.md#security).

See the [CLI reference](packages/cli/README.md), [SDK API and examples](packages/sdk/README.md), [HTTP API](HTTP.md), and [full specification](vision.md).

## Extensions and activity

Headless Pi discovers local extension entry points inside `<cwd>/.hpi/extensions/`:

- Direct `.js`, `.mjs`, `.ts`, and `.mts` files, excluding `.d.ts` and `.d.mts` declarations.
- Immediate folders with a `package.json` containing `"pi": { "extensions": ["./src/main.ts"] }`. Entries are explicit relative paths to supported module files. An empty array selects no extensions.
- Immediate folders without that declaration, using the first available `index.ts`, `index.js`, `index.mts`, or `index.mjs`, in that order.

Headless Pi sorts entry-point paths and loads each real file once, including when symlinks or manifest entries refer to it more than once. Discovery stops after the immediate folders. Entry points import helper modules normally. At startup, an entry that is invalid or fails to load is left out and logged with its path; the harness starts without it.

Place or clone extensions into this folder yourself and install their dependencies yourself. Headless Pi does not download, clone, update, or install packages. Manifest paths do not expand globs.

Each entry point must default-export a native Durable extension or an array of extensions. Pi coding-agent factory extensions need adaptation to Durable. TypeScript must use Node-supported erasable syntax. Native `@earendil-works/*` imports from files within the project resolve from the installed SDK. Other dependencies follow normal Node resolution. Symlinked code outside the project follows normal Node resolution for all imports and must have its own dependencies available.

```js
// .hpi/extensions/hello.mjs
export default {
  name: "hello",
  tools: [{
    name: "hello",
    description: "Return a greeting",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ output: [{ type: "text", text: "Hello" }] }),
  }],
};
```

Headless Pi also ships built-in extensions, installed before the local ones. `system-prompt` adds `<cwd>/.hpi/SYSTEM.md` as the system prompt, `workspace-agents` adds the workspace's `AGENTS.md`, `skills` lists the skills in `<cwd>/.hpi/skills/` and brings the `skill` tool that loads one, `coding-tools` brings Pi Durable's `read`, `write`, `edit`, and `bash`, `codemode` brings Pi Durable's code mode as it is, whose scripts call the other tools, `mcp` connects the MCP servers of `<cwd>/.hpi/mcp.json` and brings their tools, for scripts by default, and `harness` adds a short section pointing the agent at Headless Pi's documentation for agents. Each adds nothing when its files are missing or empty. A local extension with the same name replaces a built-in one. See [built-in extensions](packages/sdk/README.md#built-in-extensions). Extensions share the daemon process. A blocking or fatal extension can affect every harness. After a change to the workspace (`.hpi/` or `AGENTS.md`), run `hpi harness reload`: it loads the workspace again, imports the changed extension code, and installs it without stopping the conversations; if anything fails to load, nothing changes and it says why. The `harness` built-in tells the agent it can change and operate its own harness, and points it at the documentation for agents shipped in the SDK package (`packages/sdk/docs/`).

Set ordered harness defaults in `<cwd>/.hpi/config.json`:

```json
{"defaultExtensions": ["system-prompt", "coding-tools", "codemode"]}
```

Values are registered extension names, not folder names. Missing configuration enables all installed extensions; an empty array enables none by default. Invalid configuration and unknown names fail startup, except a name whose extension failed to load, which is left out. Run `hpi harness reload` after changing the file. Headless Pi still imports every discovered module, including extensions omitted from defaults.

Conversations can add or remove installed extensions relative to defaults. The SDK accepts `extensions: { add?: string[]; remove?: string[] }` on creation and `conversations.configure()`. Set `extensions: null` on configuration to inherit defaults again. Exact conversation lists are unsupported. Policies persist through native Pi Durable storage and follow future default changes.

```sh
hpi conversation create -h worker --model provider/model --add-extension interactions
hpi conversation configure -h worker -c 2 --add-extension interactions --remove-extension skills
hpi conversation configure -h worker -c 2 --inherit-extensions
```

`hpi conversation configure -c 2 --model provider/model` (SDK: `conversations.configure(ref, id, { model })`) switches a conversation to another model in place: same id, same history, effective at its next model request, also within a run in progress. Creation and configuration refuse a model the daemon does not list (`hpi models`) with `invalid_model`.

`--thinking <level>` on `hpi conversation create` and `hpi conversation configure` (SDK: `thinkingLevel`) sets how much the model thinks: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. It applies from the conversation's next model request, a fork keeps the level its parent had at the fork point, and `hpi conversation list` shows it. A model that lacks the level uses the next higher one it has, or else the next lower. A conversation with no level is at Pi's default, `off`: a model that cannot turn thinking off then thinks as its provider's API decides, which differs between providers, so set a level when it matters. An unknown level is refused with `invalid_thinking_level`.

Both add/remove flags are repeatable. Each update replaces the previous policy. Configuration requires a running harness and supports existing target inference and `--json`. See the [SDK extension selection contract](packages/sdk/README.md#extension-selection).

Watch emits complete committed `thinking`, `assistant_message`, `user_message`, `image`, `tool_call`, `tool_result`, and `error` objects. Each activity includes an opaque cursor. The default watches new activity. `hpi watch --from start` replays retained history and follows new activity. `--from <cursor>` resumes after a processed activity. `--no-follow` reads a finite snapshot, including stopped harnesses. `--json` emits JSONL. The daemon streams activity only as fast as the reader takes it. After a dropped connection, the SDK resumes after the last activity while the daemon is the same instance; otherwise the stream ends with an error, and clients resume with their last cursor. There is no token feed.

`hpi watch -h worker -c 42 --tree` includes the root and its whole ownership tree, including new background descendants. The SDK equivalent is `client.watch("worker", { conversationId: 42, tree: true })`. Activity keeps its source conversation ID. Tree mode requires a root and uses its own scoped cursors; existing watch modes remain unchanged. Conversation listings expose native ownership separately from fork ancestry.

`hpi status -h worker -c 42` tells whether a conversation is working: `busy` while it has a run, `idle` otherwise. These are the states `hpi send` acts on with `--when-busy` and `--when-idle`. `--tree` counts the same ownership tree as `hpi watch --tree`, so background work the conversation owns keeps it busy, and it lists every conversation of the tree with its own status. `--wait` returns when the status is `idle`, and `--wait busy` when it is `busy`; both return at once when it already is. Nothing polls: the daemon checks again only when a run starts or ends, or a conversation is created. The SDK equivalent is `client.status("worker", 42, { tree: true, wait: "idle" })`. `idle` says that nothing runs at that moment; a message, a schedule or an extension can start a run right after. An idle conversation whose last run ended without an answer carries the reason as `failure`. A harness that is not running has no status and answers `harness_stopped`. See the [SDK status contract](packages/sdk/README.md#status).

Durable SQLite holds transcript content. LMDB indexes native entry references and retains nested-tool/error activity that native execution can discard. Capture works without watchers. A transactional outbox protects supplemental capture across process crashes. History survives stop/start and daemon restart until harness destruction. Existing transcripts can be replayed after upgrade; old transient extras cannot be recovered. See the [SDK activity contract](packages/sdk/README.md#activity) for cursor, fork, and recovery details.

## Storage and service operations

The default state directory is `~/.hpi`. Only `startDaemon({ stateDir })` or `hpi daemon start --state-dir PATH` selects another location. The saved unit preserves that location, the listen address, and who may call the daemon (`--require-token`, `--insecure`, `--allow-origin`, `--allow-host`). A required token is kept in `token` in the state directory (mode 0600). Local clients find the daemon's address in `$XDG_RUNTIME_DIR/hpi/daemon.json`, with a private per-user temporary directory fallback.

LMDB has root `schemaVersion: 1` and a named `harnesses` database. Activity uses four separate named databases: `activity`, `activityConversations`, `activityMeta`, and `activityEntries`. Each harness registry key maps to `{ cwd, name?, desired }`, where desired is `running`, `stopped`, or `absent`. Observed state and errors stay in memory. Native storage lives at `harnesses/<id>/session.sqlite`. Credentials live in private files under `auth/`.

`harness stop` preserves data. `harness destroy` deletes only execution data managed by Headless Pi and removes the registry record after cleanup succeeds. It preserves the project directory, with the sign-ins in its `.hpi/`. Failed cleanup retains absent intent for retry.

```sh
systemctl --user status hpi.service
journalctl --user -u hpi.service
hpi daemon restart
hpi daemon stop
```

`hpi daemon stop` uninstalls Headless Pi's systemd service. It disables persistent and runtime startup, waits for shutdown, removes the managed unit, reloads systemd, and verifies removal. Already uninstalled succeeds. It preserves all execution data, credentials, project files, installed packages, and harness desired states. User lingering remains enabled because other services can require it. Headless Pi will not start at reboot after uninstall.

`hpi daemon restart` preserves the service configuration and state directory, restarts the existing service, and waits for daemon readiness and harness recovery. Missing installation returns `daemon_not_installed`; use `hpi daemon start` to reinstall. Stop and restart support `--json` and accept no `--state-dir`. After uninstall, pass a custom state directory to start again to reuse it. The SDK exposes `stopDaemon({ timeoutMs? })` and `restartDaemon({ timeoutMs? })` alongside `startDaemon()`, without requiring `connect()`. All three operations share the bootstrap lock and refuse unrelated services.

Stopped conversation listing uses `Harness.open({ readOnly: true })` and does not resume native tasks. Pi Durable 1.6.0 still writes SQLite migration bookkeeping when opening storage. That operation therefore needs filesystem write access to the database.

The test suite checks real systemd crash restart and durable submission recovery. A physical host reboot has not been tested. The persistent unit and lingering setup cover the boot configuration path.
