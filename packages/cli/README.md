# @elpapi42/headless-pi-cli

`hpi` is a human-first CLI built on the public `@elpapi42/headless-pi-sdk` API. Commander supplies command parsing and help. Inquirer supplies interactive terminal prompts.

```sh
npm install -g @elpapi42/headless-pi-cli
```

The install brings the SDK, which contains the daemon, and does not start it. The daemon requires Linux, Node.js 22.19 or later, systemd user services, and util-linux `/usr/bin/flock`. On another system `hpi` can still be a client of a daemon elsewhere (`--url` or `HPI_URL`). To update, install `@latest` and run `hpi daemon restart`. The service records the absolute paths of Node and of the daemon; if either moved, run `hpi daemon start` to write it again.

## Start here

```sh
hpi --help
hpi daemon start
cd /absolute/path/to/project
hpi harness start --name worker
hpi auth login openai
hpi conversation create --model openai/gpt-6-luna
```

Choose OAuth with the arrow keys and Enter to sign in through the browser, or choose API key to enter a key. Open the displayed authorization URL. Secrets and manual callback codes stay hidden. Select an available model for your provider and account.

Inside the project directory, watch new activity in one terminal, then send a message from another:

```sh
hpi watch
hpi send 'Inspect this project' --wait
```

Send is non-blocking by default. `--wait` reports native submission settlement. Watch shows agent replies, thinking, tool calls, results, and image descriptions. It does not stream tokens. Use `--from start` for retained history or `--from <cursor>` to resume. Add `--no-follow` for a finite snapshot, including stopped harnesses. Ctrl+C closes only the watch listener and leaves accepted work running.

Use `hpi watch -h worker -c 42 --tree` to include conversation 42 and all recursively owned descendants. `--tree` requires `-c` and includes descendants created while watching. Each activity keeps its source conversation ID. Ownership is separate from fork ancestry, so unrelated forks are excluded and inherited transcripts are not duplicated. Tree mode supports history, finite snapshots, and resume, with cursors scoped to its root and tree mode. An updated daemon is required.

## Commands and help

```text
hpi daemon start [--state-dir <path>] [--listen <host:port>] [--require-token] [--insecure] [--allow-origin <origin>]... [--allow-host <host>]...
hpi daemon status
hpi daemon token [--rotate]
hpi daemon stop
hpi daemon restart
hpi harness start [path|id|name] [--name <name>]
hpi harness list
hpi harness stop [harness]
hpi harness destroy [harness]
hpi harness reload [harness]
hpi conversation create [-h <harness>] --model <provider/model> [--thinking <level>] [--request-id <id>] [--add-extension <name>] [--remove-extension <name>]
hpi conversation create [-h <harness>] --fork <conversation> [--at <entry>] [--model <provider/model>] [--thinking <level>] [--add-extension <name>] [--remove-extension <name>]
hpi conversation configure [-h <harness>] [-c <conversation>] [--model <provider/model>] [--thinking <level>] [--add-extension <name>] [--remove-extension <name>] [--inherit-extensions]
hpi conversation list [-h <harness>] [--limit <n>] [--cursor <token>]
hpi send <message> [-h <harness>] [-c <conversation>] [--when-busy <follow-up|steer|reject>] [--when-idle <run|append|reject>] [--request-id <id>] [--wait]
hpi watch [-h <harness>] [-c <conversation>] [--tree] [--from <now|start|cursor>] [--no-follow]
hpi status [-h <harness>] [-c <conversation>] [--tree] [--wait [idle|busy]]
hpi compact [-h <harness>] [-c <conversation>] [--instructions <text>] [--wait]
hpi abort [-h <harness>] [-c <conversation>] [--background]
hpi auth login <provider> [--account <name>] [-h <id|name>]
hpi auth list [-h <id|name>]
hpi auth logout <provider> [-h <id|name>]
hpi mcp add <name> <url> [-h <id|name>] [--header <name=value>] [--headers-command <cmd>] [--oauth-client-id <id>] [--oauth-client-secret <secret>] [--callback-port <port>] [--scope <scopes>] [--registration <auto|dcr|cimd>] [--auth-server-metadata-url <url>] [--grant client_credentials --token-url <url> [--token-auth-method <method>]] [--timeout <s>] [--device] [--no-login]
hpi mcp add <name> [-h <id|name>] [--env <name=value>] [--cwd <dir>] [--timeout <s>] -- <command> [args...]
hpi mcp add-json <name> <json> [-h <id|name>] [--device] [--no-login]
hpi mcp list [-h <id|name>]
hpi mcp login <name> [-h <id|name>] [--device]
hpi mcp logout <name> [-h <id|name>]
hpi mcp describe <name> <description> [-h <id|name>]
hpi mcp remove <name> [-h <id|name>]
hpi mcp reconnect [name] [-h <id|name>]
hpi models [--provider <id>] [-h <id|name>]
```

`harness start`, `stop`, and `destroy` accept optional positional targets. Other harness-scoped commands accept only `-h, --harness <id|name>` for explicit harness selection. `-c, --conversation <id>` selects one conversation where applicable. Quote a message containing spaces as one argument.

Old positional harness forms and uppercase `-H` are rejected. Conflicting repeated target flags fail before connecting. Help uses `--help` or `hpi help`; `-h` selects a harness.

An omitted harness is `HPI_HARNESS` when it is set, and otherwise the exact canonical match of the current directory, including stopped harnesses. Parent directories are not searched. `harness start` with no target starts the current directory (with `HPI_HARNESS` set, that harness; pass `.` for the directory).

The current directory names a harness only for this machine's own daemon. With a daemon elsewhere (`--url` or `HPI_URL` to another machine), a command without `-h` or `HPI_HARNESS` stops with `harness_required` and lists that daemon's harnesses, and `harness start` takes a name, an ID, or an absolute path on the daemon's machine. The CLI knows its own daemon by the address file it wrote, so `--url` to this machine's daemon changes nothing.

`harness start`, `stop`, and `destroy` accept only a positional target, with no `-h` or `--harness` option. Start accepts a path, ID, or name; stop and destroy accept an ID or name. Explicit targets work from any directory and take priority over context. The CLI saves no current or last-used target.

For `send`, `status`, `compact`, `abort`, and `conversation configure`, an omitted conversation selects the harness's only stored conversation. Zero or multiple conversations require an explicit action. `watch` infers only its harness and watches all conversations unless `-c` is supplied. `conversation create` and `list` do not require a conversation target. No operation other than `harness start` starts a harness, and no operation other than `conversation create` creates a conversation.

Missing and ambiguous context returns actionable errors. JSON errors use `harness_context_missing`, `harness_ambiguous`, `conversation_context_missing`, or `conversation_ambiguous`, with candidates and an explicit command example in `details`. Conversation ambiguity reports up to two IDs and `more: true` when another page exists. Human receipts identify the resolved targets. Harness listing, daemon commands, and authentication remain global.

The two creation forms are one command, and so are the two forms of `mcp add`, for 23 operations. Every command accepts `--json`. Get command-specific arguments, options, and examples with `hpi harness start --help` or `hpi help harness start`. `hpi --version` shows the installed version. Help and version also support `--json`.

`daemon start` writes or updates the managed systemd user unit, enables startup and lingering, starts the service, and checks HTTP readiness. Only this command accepts `--state-dir` and `--listen` (default `127.0.0.1:24744`, saved in the unit like the state directory). `daemon status` shows the daemon's address, process, state directory and harnesses that failed to recover. Every command takes the global `--url <url>` (or `HPI_URL`) to reach a daemon on another machine; without it, the CLI uses the address this machine's daemon wrote in `$XDG_RUNTIME_DIR/hpi/daemon.json`. For a daemon that requires a token, add `--token <token>` (or `HPI_TOKEN`); this machine's daemon needs neither.

`daemon start` also saves who may call the daemon, and keeps each setting it is not given:

- `--require-token` makes every request carry the daemon's token, and `--no-require-token` turns that off. `daemon token` shows the token, and `daemon token --rotate` saves a new one and restarts the daemon. On the daemon's machine the CLI finds the token by itself.
- `--listen` with an address beyond this machine needs `--require-token`. `--insecure` allows it without (`--no-insecure` takes that back); otherwise the command fails with `insecure_listen` and changes nothing.
- `--allow-origin <origin>` lets the pages of a web origin call the API, and `--allow-host <host>` accepts the name a proxy or tunnel forwards. Both repeat, and each use replaces the saved list. `--no-allow-origin` and `--no-allow-host` empty it.

Requests from web pages of other origins are always refused. See [Security](https://github.com/elpapi42/headless-pi/blob/master/HTTP.md#security).

`daemon restart`, `daemon stop`, `daemon status` and `daemon token` follow `--url` and `HPI_URL` like every other command. With an address, the daemon there restarts or stops itself through its own service, and the CLI waits for the outcome and names the address. A remote stop uninstalls the service as a local one does, so starting that daemon again takes access to its machine. `daemon start` never works with an address (`local_only`): run it on the daemon's machine. A daemon that was not installed with `daemon start` answers `not_supported`. The default is `~/.hpi`, and the unit saves the location. A different location conflicts with a running daemon.

`daemon stop` uninstalls the service: disable persistent and runtime startup, stop the daemon, delete its managed unit, reload systemd, and verify removal. Already uninstalled succeeds. JSON output is `{"stopped":true}`. State, conversations, credentials, project files, installed packages, and harness desired states are preserved. User lingering stays enabled for other services. Headless Pi will not start at reboot without its service. To reuse a custom state directory after reinstalling, pass `--state-dir` to `daemon start` again.

`daemon restart` preserves the unit, startup enablement, and saved state directory. It restarts the installed service, including when stopped, and waits for daemon readiness and harness recovery. Missing installation returns `daemon_not_installed`; run `hpi daemon start` to reinstall. Neither stop nor restart accepts `--state-dir`. They use the SDK without requiring a connection and share start's service-control lock. Failures are explicit and partial uninstall can be retried.

Harness references use a six-character ID or unique name. Start also accepts a directory relative to the caller. Start is idempotent. Stop preserves data. Destroy deletes managed execution data and preserves the project and shared credentials. Harness tables show desired and observed state, plus recovery errors when present.

Models belong to conversations. Forks inherit their model unless overridden. Conversation, entry, task, and submission IDs are positive integers scoped to the harness. `--at` requires `--fork`. Conversation tables show model, fork metadata, and an `OWNED BY` column with the owner conversation and task, with a next-page command when more results exist. JSON summaries include optional `owner: { conversationId, taskId }`, independently of fork `parent` metadata.

## Conversation extensions

Harness defaults come from `<cwd>/.hpi/config.json`:

```json
{"defaultExtensions": ["system-prompt", "codemode", "coding-tools"]}
```

Names identify registered extensions, not folders. Missing configuration enables all installed extensions. An empty default list enables none. Users install extensions and dependencies themselves. Restart the daemon after changing the file or extension code.

Use repeatable flags to add or remove extensions relative to defaults:

```sh
hpi conversation create -h worker --model provider/model --add-extension interactions --remove-extension skills
hpi conversation configure -h worker -c 2 --add-extension interactions --remove-extension skills
hpi conversation configure -h worker -c 2 --inherit-extensions
hpi conversation configure -h worker -c 2 --model anthropic/claude-opus-5-5
hpi conversation configure -h worker -c 2 --thinking high
```

The named extensions must be installed. Additions append, duplicates disappear, and removal wins if a name appears in both lists. Unknown names fail without applying changes. There is no `--extensions` exact-list option.

Each configuration command replaces the complete previous add/remove policy. `--inherit-extensions` clears it and cannot combine with add/remove flags. With no extension flags, creation inherits defaults and configuration keeps the current policy. Forks inherit the parent's policy at the fork point unless flags replace it. Policies persist and follow future changes to defaults.

Configuration requires a running harness, uses native configuration boundaries, and does not cancel existing work. Modules remain loaded at harness level. Conversation selection controls their tools, prompt sections, and hooks.

## Message delivery

Send defaults to `--when-busy follow-up` and `--when-idle run`. Steering enters the current run at a native boundary. Rejection flags refuse messages that do not meet the requested busy or idle condition. `--when-idle append` adds the message to an idle conversation's context without starting a run; a busy conversation still follows `--when-busy`. Retry uncertain delivery with the same message and `--request-id`.

## Machine output

Human output is the default, even when redirected. Existing scripts must add `--json`. The flag can appear before or after the command:

```sh
hpi harness list --json
hpi --json conversation list -h worker
hpi watch -h worker --json
hpi watch -h worker -c 2 --from start --no-follow --json
hpi watch -h worker -c 2 --from <cursor> --json
hpi --help --json
hpi --version --json
```

Ordinary commands write one JSON value to stdout. Watch writes the original flat activity objects as JSONL. No colors, spinners, or terminal widgets are added. Human watch removes terminal control sequences and describes images. JSON retains the complete original data, including image base64.

Errors use stderr and a nonzero exit code. With `--json`, their existing shape is preserved:

```json
{"error":{"code":"harness_stopped","message":"Harness is not declared running"}}
```

`hpi auth login openai --json` uses structured prompts and instructions on stderr, with newline-separated answers from stdin. Select prompts accept their option ID, such as `oauth` or `api_key`. Stdout contains only the final result. Machine-mode terminal input has no visible widgets and does not echo secrets. Human prompts require a terminal when input is needed. Cancellation restores terminal state and exits with code 130.

`hpi auth login openai --account work` signs in a second identity for the same provider. The account is a provider of its own, `openai@work`: use `--model openai@work/<model>`, and `hpi auth logout openai@work`. The same form works as the provider argument, `hpi auth login openai@work`. Plain `openai` stays the unnamed account. Account names use lower-case letters, digits, `.`, `_`, and `-`, start with a letter or digit, and have at most 32 characters. Providers with a dynamic model list do not support named accounts.

Provider sign-ins belong to a harness: the one of the current directory, or `-h <id|name>`. It must be registered (`hpi harness start`) and need not be running; a directory without a harness is refused, and nothing is written in it. `auth login` saves the credential in `.hpi/auth.json` of the harness's directory, in plain text with mode 0600; the daemon is the file's only writer, and reads it on every use. A harness uses the sign-ins of its own directory and no others, so the same account in two harnesses takes two sign-ins (a saved OAuth sign-in cannot be copied: providers replace its refresh token on each refresh). Keep the file out of version control.

`hpi auth list` shows each of the harness's saved credentials' provider and type, never its secret. `hpi auth logout <provider>` removes one. A named account stops existing with its credential: conversations that use it fail until you sign in again under the same name.

`hpi mcp` manages the MCP servers of a harness, kept in `.hpi/mcp.json` of its directory: the harness of the current directory, or `-h <id|name>`, registered and running or not. The daemon writes the file and reloads the harness when it runs. `add` takes a URL for an HTTP server, or a command after `--` for a local one, saves the entry, and sets up what the server needs: sign-in in your browser (the daemon prints the address; with `--url` or `HPI_URL` the CLI receives the browser's redirect on your machine for the daemon, as `auth login` does, and if it cannot, you paste the address your browser was sent to), a device code with `--device`, or a key, for which it asks the header, the scheme, and the key, hidden. `--no-login` only saves and tests. `${NAME}` in headers, URLs, commands, and `--env` values is the daemon's environment variable, expanded when connecting. `list` shows each server's target, authentication, status when the harness runs (`not running` otherwise), and tool count, never a secret. `login` signs in again, `logout` forgets tokens, `remove` deletes the entry, and `reconnect` reads the file again and reconnects one server or all. Like `auth login`, `add` and `login` accept `--json` with structured prompts on stderr and answers on stdin.

`hpi models` lists the chat models a harness can use (the one of the current directory, or `-h <id|name>`), with the `provider/model` value that `--model` accepts, the context window, the output limit, reasoning support, and input types. A provider is configured for a harness when its directory has a saved credential for it, or when the daemon's own environment configures it (an API key variable, or ambient credentials), which then holds for every harness; a saved credential wins. The daemon's environment is the systemd service's, not your shell's.

Closing the CLI does not stop harnesses or accepted work. Use `hpi daemon restart` to reload extensions and configuration. Use `hpi daemon stop` to stop the daemon and uninstall its boot service. Restart disconnects existing SDK clients and watchers. Read logs with `journalctl --user -u hpi.service`.
