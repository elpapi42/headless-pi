# Headless Pi TUI

A terminal chat for [Headless Pi](https://github.com/elpapi42/headless-pi), with the look of the [Pi coding agent](https://github.com/earendil-works/pi). The screen is drawn by Pi's own components; the agent runs in the Headless Pi daemon, so closing the terminal does not stop its work.

```sh
npm install -g @elpapi42/headless-pi-tui
cd /path/to/project
hpi-tui
```

That one command is the whole setup. It:

1. starts this machine's Headless Pi daemon, when it is not running;
2. starts a harness for the folder, when it has none, with Headless Pi's default extensions and the [message extension](#how-the-agent-speaks);
3. opens the folder's last conversation, or waits for your first message to create one.

Inside, `/login` signs the harness in to a model provider and `/model` picks a model. On a harness with no sign-in, the sign-in opens by itself.

Linux with systemd, Node.js 22.19 or newer. It needs only the Headless Pi SDK, which it installs; the `hpi` CLI is optional.

## Options

| Option | Meaning |
| --- | --- |
| `[directory]` | The project folder. Default: the current directory. |
| `-h, --harness <id\|name>` | The harness to chat with. Default: `HPI_HARNESS`, then the harness of the directory. |
| `-c, --conversation <id>` | Open this conversation. Default: the last one opened here. |
| `--new` | Start with a new conversation. |
| `--model <provider/model>` | The model of a new conversation. |
| `--url <url>`, `--token <token>` | A daemon elsewhere. Default: `HPI_URL` and `HPI_TOKEN`, then this machine's daemon. |

With a daemon on another machine the current directory names nothing there, so name the harness: `hpi-tui --url http://server:24744 -h worker`.

## What is the same as Pi

The header, the editor with its history and completion, user and agent messages, tool calls (`bash`, `read`, `edit`, `write` and code mode scripts with their nested calls), the model selector, the sign-in selectors and dialog, themes, and key bindings. If Pi is set up on the machine, its theme, key bindings (`~/.pi/agent/keybindings.json`) and display settings (`~/.pi/agent/settings.json`) apply here too. They are only read.

| Command | What it does |
| --- | --- |
| `/model [provider/model]` | Pick the conversation's model. |
| `/login [provider]`, `/logout` | Sign the harness in to a provider, or out. Saved in the harness's `.hpi/auth.json`. |
| `/new` | Start a new conversation. It is created when you send its first message. |
| `/resume` | Open another conversation of the harness. |
| `/fork` | Fork from one of your earlier messages: a new conversation with everything before it, and the message back in the editor. |
| `/clone` | Fork the conversation as it is now. |
| `/compact [instructions]` | Compact the conversation's context. |
| `/copy` | Copy the agent's last message. |
| `/session`, `/hotkeys`, `/quit` | Show the harness and conversation, the keys, or leave. |

Enter sends; while the agent works, the message steers it. Alt+Enter queues a follow-up instead. Escape interrupts, and gives back the messages that were still waiting.

## What is different

- **The conversation outlives the terminal.** Quit and the agent keeps working. Run `hpi-tui` again and you see what it did meanwhile.
- **No working indicator and no streaming.** Headless Pi reports finished parts: a message, a tool call, a result. Text appears whole.
- **No token or cost numbers** in the footer: Headless Pi does not report them to clients.
- **Not available:** `/tree`, `/settings`, `/thinking`, `/scoped-models`, `/export`, `/import`, `/share`, `/name`, `/reload`, running `!` commands, and pasting images. Typing one of these commands says so.

## How the agent speaks

A harness that `hpi-tui` starts gets a small extension, copied to `.hpi/extensions/hpi-tui/`. It gives the agent one tool, `message_user`, and tells it that this is how the user reads it. The chat shows each call as the agent's message. The agent's plain assistant text is shown dimmed, the way Pi shows thinking, and Ctrl+T hides it.

The tool does nothing itself: its calls are part of the conversation, so messages sent while the terminal was closed are there when you come back.

A harness that existed before is used as it is: nothing is installed into it, and the agent's plain assistant messages are shown as its messages. Nothing is installed into a harness on another machine either. To add the extension to a harness of your own, copy the `extension/` folder of this package to `<project>/.hpi/extensions/hpi-tui/` and restart the harness (`hpi harness stop`, then `hpi harness start`). New conversations started from the chat then use it; a conversation is read as speaking through the tool once its agent has used it. `/session` says which way the conversation speaks.

## What it keeps

`$XDG_STATE_HOME/hpi-tui/state.json` (default `~/.local/state/hpi-tui/`): the last conversation and model of each harness. Nothing else, and no credentials.

## Pi version

This package uses the Pi coding agent as a library and loads parts of its interactive mode that Pi does not export. Its Pi version is therefore pinned exactly, and is the one the Headless Pi SDK of the same version runs.
