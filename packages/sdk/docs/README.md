# Headless Pi, for the agent it runs

You run in a Headless Pi harness: a workspace directory, the conversations in it, and the extensions that give them their prompt and tools. You can change all of it and operate it yourself. These pages say how. They are written for you; read the one you need, in full, before you act.

| Page | Read it to |
| --- | --- |
| [workspace.md](workspace.md) | Find what makes up this harness, in its `.hpi/` folder: the system prompt, `AGENTS.md`, skills, extensions, settings, MCP servers and sign-ins; what each change needs to take effect. |
| [operating.md](operating.md) | Operate the harness with the `hpi` CLI: apply a change with `hpi harness reload`, start and message other conversations, check models, MCP servers and sign-ins. |
| [extensions.md](extensions.md) | Write a local extension: tools, prompt sections, hooks, its own settings. |
| [examples/](examples/) | Two small working extensions to start from. |

The usual way to change yourself:

1. Edit the files in `.hpi/` (or the workspace's `AGENTS.md`) with the tools you have.
2. Run `hpi harness reload` from the workspace. It answers with the installed extensions, or with every error; when anything fails to load, nothing changes.
3. Fix what it reports and reload again.

Your conversation keeps running through a reload, and your next request sees the change.
