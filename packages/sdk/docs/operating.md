# Operating the harness

You operate this harness with the `hpi` CLI, from `bash`. From the workspace, where `bash` starts, `hpi` acts on this harness with no flag; from anywhere else, add `-h <harness>` with its name or ID (`hpi harness list` shows them). Add `--json` to any command for output to parse.

> The CLI may not be installed: Headless Pi can run from its SDK alone. If `hpi` is not found and you need it, ask the user to install it: `npm install -g @elpapi42/headless-pi-cli`.

Each command has `--help`.

## Apply a change

```bash
hpi harness reload
```

Loads the workspace again and installs it without stopping any conversation (see [workspace.md](workspace.md#what-a-reload-does)). It prints the installed extensions; when anything fails to load, it changes nothing and prints every error. Reload after every change to `.hpi/` other than MCP servers and sign-ins.

## Conversations

A harness has many conversations; you are one of them. Commands that act on one take `-c <id>`.

| Command | What it does |
| --- | --- |
| `hpi conversation list` | The conversations, with their models and where they were forked from. `--limit`, `--cursor` to page. |
| `hpi conversation create --model <provider/model>` | Starts a new conversation and prints its ID. `--fork <id>` copies a conversation instead (`--at <entry>` from an earlier point); `--add-extension` and `--remove-extension` change the extensions it uses; `--thinking <level>` sets how much the model thinks (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`). |
| `hpi send '<message>' -c <id>` | Gives a conversation a message. An idle one starts working; a busy one gets it when it finishes (`--when-busy steer` to give it at once). `--wait` waits until it settles, which can take long. |
| `hpi watch -c <id> --from start --no-follow` | What a conversation did, then returns. Without `--no-follow` it waits for new activity and never returns. |
| `hpi status -c <id>` | Says whether a conversation is working: `busy` or `idle`. `--tree` counts the conversations it owns too and lists each. `--wait` returns when it is idle, `--wait busy` when it starts working; either can take long. |
| `hpi abort -c <id>` | Stops a conversation's current work. |
| `hpi compact -c <id>` | Summarizes a conversation's older messages to shrink its context. |
| `hpi conversation configure -c <id> --model <provider/model>` | Switches a conversation's model, from its next request. `--thinking <level>` changes how much the model thinks, the same way. |

## Models, sign-ins and MCP servers

| Command | What it does |
| --- | --- |
| `hpi models` | The models this harness can use, as `provider/model`. |
| `hpi auth list` | The providers it is signed in to. Signing in (`hpi auth login <provider>`) needs a person at a browser. |
| `hpi mcp list` | The MCP servers and their status. Secrets are never shown. |
| `hpi mcp add <name> <url>` | Adds an HTTP server; `hpi mcp add <name> -- <command> [args]` adds a local one. A server that needs a sign-in asks for a person at a browser. |
| `hpi mcp describe <name> '<one line>'` | Sets the line that tells the model what a server is for. |
| `hpi mcp reconnect [name]`, `hpi mcp remove <name>` | Connects a server again, or removes it. |

MCP changes apply at once in the running harness; they need no reload.

## The harness and the daemon

| Command | What it does |
| --- | --- |
| `hpi harness list` | The harnesses on this daemon, and whether each runs. |
| `hpi harness stop` | Stops this harness and every conversation in it, the one that runs the command too: nothing after it runs. It stays stopped until someone runs `hpi harness start`. Its data is kept. |
| `hpi harness destroy` | Deletes this harness's conversations and their data. The workspace and its `.hpi/` stay. |
| `hpi daemon restart` | Restarts the daemon and every harness on this machine, and ends the tool call that ran it. Needed only after Headless Pi itself is upgraded; a change to `.hpi/` needs `hpi harness reload`. |
