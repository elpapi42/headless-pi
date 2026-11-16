# Headless Pi

Headless Pi hosts persistent Pi Durable harnesses in one local daemon. Independent clients use the TypeScript SDK through ZeroMQ IPC. The `hpi` CLI uses the same public SDK.

Each harness has a six-character ID, a working directory, native SQLite storage, and multiple conversations. LMDB stores desired harness configuration, activity indexes, and supplemental activity payloads. The daemon restores running harnesses after a restart and leaves stopped harnesses stopped.

## Requirements

- Linux with a systemd user manager and `loginctl`.
- Node.js 22.19 or later and npm. Node remains required after installation.
- util-linux `/usr/bin/flock` for exclusive daemon ownership and serialized service setup.
- Native LMDB and ZeroMQ support for the target platform. The package checks use Linux x64 prebuilt dependencies.

`hpi daemon start` writes a persistent user unit and enables user lingering when needed. The host must permit lingering for boot before login. Installation, SDK imports, and `connect()` do not start a service.

## Develop

```sh
npm ci
npm run build
node packages/cli/dist/main.js --help
npm test
npm run test:packages
```

`npm test` includes real native storage, ZeroMQ, and terminal tests. The terminal test uses Python 3's standard library to create a PTY. The systemd test creates and removes a uniquely named transient user service. It does not replace `hpi.service`. The package test needs network access to install dependencies into temporary, independent projects.

The workspace has two independently packed npm packages:

| Directory | Package | Purpose |
| --- | --- | --- |
| `packages/sdk` | `@elpapi42/headless-pi-sdk` | Public SDK and private daemon entry |
| `packages/cli` | `@elpapi42/headless-pi-cli` | Human-first CLI with optional JSON output, built on the SDK |

These package names are configured locally. No package has been published. Run `npm pack -w @elpapi42/headless-pi-sdk` and `npm pack -w @elpapi42/headless-pi-cli` to create release artifacts. Install the artifacts from a persistent directory before configuring a long-lived service. The unit records absolute Node and SDK paths.

## Use

After installing the CLI:

```sh
hpi daemon start
hpi auth login openrouter
cd /absolute/path/to/project
hpi harness start --name worker
hpi conversation create --model openrouter/openai/gpt-4.1-nano
```

Inside the project, start a watch in one terminal, then send a message from another:

```sh
hpi watch
hpi send 'Inspect this project' --wait
```

Commands infer a harness from the exact canonical current directory. Commands that need one conversation select it only when the harness has exactly one. Harness start, stop, and destroy use optional positional targets, for example `hpi harness stop worker`.

Other harness-scoped commands accept only `-h, --harness` for explicit harness selection and `-c, --conversation` when applicable, for example `hpi send 'Continue' -h worker -c 2`. Help uses `--help` or `hpi help`.

Missing or ambiguous context returns an error with a command example. Sending never creates conversations or starts stopped harnesses. `watch` remains harness-wide unless filtered. Harness listing, daemon commands, and authentication stay global.

The CLI uses Commander for commands and help, and Inquirer for terminal prompts. Commands show readable tables and messages by default. Use `hpi <command> --help` or `hpi help <command>` for examples. Human output remains the default when redirected.

Every command accepts `--json`, before or after the command. This selects the existing machine contract: one JSON result on stdout, JSON errors on stderr, and JSONL for `watch --json`. Help and version also support `--json`. Existing scripts must add the flag. Machine mode has no colors or interactive widgets. Human activity output removes terminal control sequences from agent text and describes images without printing base64. JSON preserves the original activity data.

Run `hpi models` to list the chat models of every configured provider. To use more than one identity of a provider, sign in with `hpi auth login openai --account work` and select its models as `openai@work/<model>`. `hpi auth list` shows saved credentials and `hpi auth logout <provider>` removes one.

For OpenAI account login, run `hpi auth login openai`, use the arrow keys to choose OAuth, and open the displayed authorization URL. Secrets and manual callback codes stay hidden. Interactive prompts require a terminal. For automation, `auth login --json` writes structured prompts and instructions to stderr and accepts newline-separated answers through stdin. The daemon keeps one stable installation UUID in `auth/.device-id` for provider flows that require a host identity.

See the [CLI reference](packages/cli/README.md), [SDK API and examples](packages/sdk/README.md), and [full specification](vision.md).

## Local web playground

Run `npm run web` and open <http://127.0.0.1:4310> to manage harnesses and conversations and view live chat activity through the SDK. It uses your existing daemon and provider login. Run `npm run web:demo` for an isolated, temporary faux-model demo on port 4311 without provider calls. See the [playground instructions](playground/web/README.md). This is a local development client, not a hosted service.

## Extensions and activity

Headless Pi discovers local extension entry points inside `<cwd>/.hpi/extensions/`:

- Direct `.js`, `.mjs`, `.ts`, and `.mts` files, excluding `.d.ts` and `.d.mts` declarations.
- Immediate folders with a `package.json` containing `"pi": { "extensions": ["./src/main.ts"] }`. Entries are explicit relative paths to supported module files. An empty array selects no extensions.
- Immediate folders without that declaration, using the first available `index.ts`, `index.js`, `index.mts`, or `index.mjs`, in that order.

Headless Pi sorts entry-point paths and loads each real file once, including when symlinks or manifest entries refer to it more than once. Discovery stops after the immediate folders. Entry points import helper modules normally. Invalid manifests, missing declared files, and load failures prevent harness startup and report the affected path.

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

There are no built-in agent tools, system prompts, skills, or `AGENTS.md` loading. Supply these through extensions. Extensions share the daemon process. A blocking or fatal extension can affect every harness. Restart the daemon after editing extension code because Node caches imported modules.

Set ordered harness defaults in `<cwd>/.hpi/config.json`:

```json
{"defaultExtensions": ["system-prompt", "codemode", "coding-tools"]}
```

Values are registered extension names, not folder names. Missing configuration enables all installed extensions; an empty array enables none by default. Invalid configuration and unknown names fail startup. Restart the daemon after changing the file. Headless Pi still imports every discovered module, including extensions omitted from defaults.

Conversations can add or remove installed extensions relative to defaults. The SDK accepts `extensions: { add?: string[]; remove?: string[] }` on creation and `conversations.configure()`. Set `extensions: null` on configuration to inherit defaults again. Exact conversation lists are unsupported. Policies persist through native Pi Durable storage and follow future default changes.

```sh
hpi conversation create -h worker --model provider/model --add-extension interactions
hpi conversation configure -h worker -c 2 --add-extension interactions --remove-extension skills
hpi conversation configure -h worker -c 2 --inherit-extensions
```

`hpi conversation configure -c 2 --model provider/model` (SDK: `conversations.configure(ref, id, { model })`) switches a conversation to another model in place: same id, same history, effective at its next model request, also within a run in progress. Creation and configuration refuse a model the daemon does not list (`hpi models`) with `invalid_model`.

Both add/remove flags are repeatable. Each update replaces the previous policy. Configuration requires a running harness and supports existing target inference and `--json`. See the [SDK extension selection contract](packages/sdk/README.md#extension-selection).

Watch emits complete committed `thinking`, `assistant_message`, `user_message`, `image`, `tool_call`, `tool_result`, and `error` objects. Each activity includes an opaque cursor. The default watches new activity. `hpi watch --from start` replays retained history and follows new activity. `--from <cursor>` resumes after a processed activity. `--no-follow` reads a finite snapshot, including stopped harnesses. `--json` emits JSONL. Readers pull bounded pages. Transport loss ends the stream explicitly; clients can resume with their last cursor. There is no token feed.

`hpi watch -h worker -c 42 --tree` includes the root and its whole ownership tree, including new background descendants. The SDK equivalent is `client.watch("worker", { conversationId: 42, tree: true })`. Activity keeps its source conversation ID. Tree mode requires a root and uses its own scoped cursors; existing watch modes remain unchanged. Conversation listings expose native ownership separately from fork ancestry.

Durable SQLite holds transcript content. LMDB indexes native entry references and retains nested-tool/error activity that native execution can discard. Capture works without watchers. A transactional outbox protects supplemental capture across process crashes. History survives stop/start and daemon restart until harness destruction. Existing transcripts can be replayed after upgrade; old transient extras cannot be recovered. See the [SDK activity contract](packages/sdk/README.md#activity) for cursor, fork, and recovery details.

## Storage and service operations

The default state directory is `~/.hpi`. Only `startDaemon({ stateDir })` or `hpi daemon start --state-dir PATH` selects another location. The saved unit preserves that location. Clients find one fixed endpoint at `$XDG_RUNTIME_DIR/hpi/daemon.sock`, with a private per-user temporary directory fallback.

LMDB has root `schemaVersion: 1` and a named `harnesses` database. Activity uses four separate named databases: `activity`, `activityConversations`, `activityMeta`, and `activityEntries`. Each harness registry key maps to `{ cwd, name?, desired }`, where desired is `running`, `stopped`, or `absent`. Observed state and errors stay in memory. Native storage lives at `harnesses/<id>/session.sqlite`. Credentials live in private files under `auth/`.

`harness stop` preserves data. `harness destroy` deletes only execution data managed by Headless Pi and removes the registry record after cleanup succeeds. It preserves the project directory and shared credentials. Failed cleanup retains absent intent for retry.

```sh
systemctl --user status hpi.service
journalctl --user -u hpi.service
hpi daemon restart
hpi daemon stop
```

`hpi daemon stop` uninstalls Headless Pi's systemd service. It disables persistent and runtime startup, waits for shutdown, removes the managed unit, reloads systemd, and verifies removal. Already uninstalled succeeds. It preserves all execution data, credentials, project files, installed packages, and harness desired states. User lingering remains enabled because other services can require it. Headless Pi will not start at reboot after uninstall.

`hpi daemon restart` preserves the service configuration and state directory, restarts the existing service, and waits for daemon readiness and harness recovery. Missing installation returns `daemon_not_installed`; use `hpi daemon start` to reinstall. Stop and restart support `--json` and accept no `--state-dir`. After uninstall, pass a custom state directory to start again to reuse it. The SDK exposes `stopDaemon({ timeoutMs? })` and `restartDaemon({ timeoutMs? })` alongside `startDaemon()`, without requiring `connect()`. All three operations share the bootstrap lock and refuse unrelated services.

Stopped conversation listing uses `Harness.open({ readOnly: true })` and does not resume native tasks. Pi Durable 1.5.2 still writes SQLite migration bookkeeping when opening storage. That operation therefore needs filesystem write access to the database.

The test suite checks real systemd crash restart and durable submission recovery. A physical host reboot has not been tested. The persistent unit and lingering setup cover the boot configuration path.

## Optional MCP extension

The [standalone MCP extension](extensions/mcp/README.md) adds HTTP and stdio MCP tools exclusively through codemode. It has its own file configuration, combined add/authentication script, and dependencies. Install it manually in a workspace's `.hpi/extensions/mcp` folder. Apply configuration changes with `hpi daemon restart`.
