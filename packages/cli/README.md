# @elpapi42/pid-cli

`pid` is a human-first CLI built on the public `@elpapi42/pid-sdk` API. Commander supplies command parsing and help. Inquirer supplies interactive terminal prompts. Requires Linux, Node.js 22.19 or later, systemd user services, and util-linux `/usr/bin/flock`.

The package has not been published. From this repository, build with `npm run build` and run `node packages/cli/dist/main.js`. A global installation of the packed CLI exposes `pid`. Installation alone does not start a daemon.

## Start here

```sh
pid --help
pid daemon start
pid auth login openai
pid harness start --name worker
pid conversation create --model openai/gpt-6-luna
```

Choose OAuth with the arrow keys and Enter to sign in through the browser, or choose API key to enter a key. Open the displayed authorization URL. Secrets and manual callback codes stay hidden. Select an available model for your provider and account.

Inside the project directory, watch new activity in one terminal, then send a message from another:

```sh
pid watch
pid send 'Inspect this project' --wait
```

Send is non-blocking by default. `--wait` reports native submission settlement. Watch shows agent replies, thinking, tool calls, results, and image descriptions. It does not stream tokens. Use `--from start` for retained history or `--from <cursor>` to resume. Add `--no-follow` for a finite snapshot, including stopped harnesses. Ctrl+C closes only the watch listener and leaves accepted work running.

## Commands and help

```text
pid daemon start [--state-dir <path>]
pid harness start [path|id|name] [--name <name>]
pid harness list
pid harness stop [harness]
pid harness destroy [harness]
pid conversation create [-h <harness>] --model <provider/model>
pid conversation create [-h <harness>] --fork <conversation> [--at <entry>] [--model <provider/model>]
pid conversation list [-h <harness>] [--limit <n>] [--cursor <token>]
pid send <message> [-h <harness>] [-c <conversation>] [--when-busy <follow-up|steer|reject>] [--when-idle <run|reject>] [--request-id <id>] [--wait]
pid watch [-h <harness>] [-c <conversation>] [--from <now|start|cursor>] [--no-follow]
pid compact [-h <harness>] [-c <conversation>] [--instructions <text>] [--wait]
pid abort [-h <harness>] [-c <conversation>] [--background]
pid auth login <provider>
```

`harness start`, `stop`, and `destroy` accept optional positional targets. Other harness-scoped commands accept only `-h, --harness <id|name>` for explicit harness selection. `-c, --conversation <id>` selects one conversation where applicable. Quote a message containing spaces as one argument.

Old positional harness forms and uppercase `-H` are rejected. Conflicting repeated target flags fail before connecting. Help uses `--help` or `pid help`; `-h` selects a harness.

Omitted harnesses resolve from an exact canonical match of the current directory, including stopped harnesses. Parent directories are not searched. `harness start` with no target starts the current directory.

`harness start`, `stop`, and `destroy` accept only a positional target, with no `-h` or `--harness` option. Start accepts a path, ID, or name; stop and destroy accept an ID or name. Explicit targets work from any directory and take priority over context. The CLI saves no current or last-used target.

For `send`, `compact`, and `abort`, an omitted conversation selects the harness's only stored conversation. Zero or multiple conversations require an explicit action. `watch` infers only its harness and watches all conversations unless `-c` is supplied. `conversation create` and `list` do not require a conversation target. No operation other than `harness start` starts a harness, and no operation other than `conversation create` creates a conversation.

Missing and ambiguous context returns actionable errors. JSON errors use `harness_context_missing`, `harness_ambiguous`, `conversation_context_missing`, or `conversation_ambiguous`, with candidates and an explicit command example in `details`. Conversation ambiguity reports up to two IDs and `more: true` when another page exists. Human receipts identify the resolved targets. Harness listing, daemon commands, and authentication remain global.

The two creation forms are one command, for 12 operations. Every command accepts `--json`. Get command-specific arguments, options, and examples with `pid harness start --help` or `pid help harness start`. `pid --version` shows the installed version. Help and version also support `--json`.

`daemon start` writes or updates the managed systemd user unit, enables startup and lingering, starts the service, and checks ZeroMQ readiness. Only this command accepts `--state-dir`. The default is `~/.pid`, and the unit saves the location. A different location conflicts with a running daemon.

Harness references use a six-character ID or unique name. Start also accepts a directory relative to the caller. Start is idempotent. Stop preserves data. Destroy deletes managed execution data and preserves the project and shared credentials. Harness tables show desired and observed state, plus recovery errors when present.

Models belong to conversations. Forks inherit their model unless overridden. Conversation, entry, task, and submission IDs are positive integers scoped to the harness. `--at` requires `--fork`. Conversation tables show model and fork metadata, with a next-page command when more results exist.

Send defaults to `--when-busy follow-up` and `--when-idle run`. Steering enters the current run at a native boundary. Rejection flags refuse messages that do not meet the requested busy or idle condition. Retry uncertain delivery with the same message and `--request-id`.

## Machine output

Human output is the default, even when redirected. Existing scripts must add `--json`. The flag can appear before or after the command:

```sh
pid harness list --json
pid --json conversation list -h worker
pid watch -h worker --json
pid watch -h worker -c 2 --from start --no-follow --json
pid watch -h worker -c 2 --from <cursor> --json
pid --help --json
pid --version --json
```

Ordinary commands write one JSON value to stdout. Watch writes the original flat activity objects as JSONL. No colors, spinners, or terminal widgets are added. Human watch removes terminal control sequences and describes images. JSON retains the complete original data, including image base64.

Errors use stderr and a nonzero exit code. With `--json`, their existing shape is preserved:

```json
{"error":{"code":"harness_stopped","message":"Harness is not declared running"}}
```

`pid auth login openai --json` uses structured prompts and instructions on stderr, with newline-separated answers from stdin. Select prompts accept their option ID, such as `oauth` or `api_key`. Stdout contains only the final result. Machine-mode terminal input has no visible widgets and does not echo secrets. Human prompts require a terminal when input is needed. Cancellation restores terminal state and exits with code 130.

Closing the CLI does not stop harnesses or accepted work. Use `systemctl --user stop pid.service` or `systemctl --user restart pid.service` to manage the daemon. Read its logs with `journalctl --user -u pid.service`.
