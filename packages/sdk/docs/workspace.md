# The workspace

A harness runs in a directory, its workspace. `bash` starts there. What the harness is made of is in the workspace's `.hpi/` folder, plus `AGENTS.md` at the workspace root:

| Path | What it is | To apply a change |
| --- | --- | --- |
| `.hpi/SYSTEM.md` | The system prompt, word for word. No file, or an empty one: no system prompt. | `hpi harness reload` |
| `AGENTS.md` (workspace root) | Instructions about the workspace, in the `<agents>` section. | `hpi harness reload` |
| `.hpi/skills/` | Skills, one folder each. | `hpi harness reload` |
| `.hpi/extensions/` | Local extensions: code that adds tools, prompt sections and hooks. See [extensions.md](extensions.md). | `hpi harness reload` |
| `.hpi/config.json` | Settings: which extensions conversations use, and the built-in extensions' settings. | `hpi harness reload` |
| `.hpi/<extension>.json` | An extension's own settings, by convention, when it has any. | `hpi harness reload` |
| `.hpi/mcp.json` | MCP servers, with their credentials. | Only through `hpi mcp`, which writes it and applies it at once. Never edit it by hand. |
| `.hpi/auth.json` | Sign-ins to model providers, with their tokens. | Only through `hpi auth`. Never edit it, and never print it. |

Other files in `.hpi/` belong to the extensions that write them.

## What a reload does

`hpi harness reload` reads everything above again, except `mcp.json` and `auth.json`, imports the local extensions' code again, and installs the result in place of what was there. If anything fails to load, nothing changes, and the command lists every error.

Conversations keep running, the one that ran the command too. Each one's next model request sees the change: a changed prompt section or tool is sent once to every conversation that continues, as an update after its messages. A tool call that already started finishes with the code it started with.

Two things apply only when the harness starts again (`hpi harness stop`, then `hpi harness start`, or a daemon restart): the `mcp` extension's settings in `config.json`, and a local extension that replaces the `mcp` built-in.

## The system prompt

What the model reads before the conversation, in this order: `SYSTEM.md`, then the sections of the other extensions (`<agents>`, `<skills>`, `<codemode>`, `<mcp>`, `<harness>`, and those of local extensions). Write `SYSTEM.md` as the agent's own instructions: who it is, who it works for, how it works.

## Skills

A skill is a folder under `.hpi/skills/`, at any depth, with a `SKILL.md`:

```markdown
---
name: deploy-checklist
description: The steps to check before and after a production deploy.
---

The instructions, as long as they need to be. Other files in the folder can be named here; the skill tool gives
their folder.
```

- `description` is required: one line saying what the skill is for. It is all the prompt shows of a skill (`- name: description` in `<skills>`), so make it say when to use it.
- `name` is optional; the folder's name is the default. Two skills with one name: the second is skipped.
- The `skill` tool loads a skill by name and returns its folder and its `SKILL.md`.

## config.json

```json
{
  "defaultExtensions": ["system-prompt", "workspace-agents", "skills", "coding-tools", "codemode", "mcp", "harness", "my-extension"],
  "coding-tools": { "callers": ["tools"], "maxScriptRead": 1048576 },
  "skills": { "callers": ["tools"] },
  "codemode": { "inlineBudget": 0 },
  "mcp": { "callers": ["tools"] }
}
```

- `defaultExtensions`: the extensions conversations use, by their registered names. Without it, every installed extension is used. **With it, a new extension does nothing until its name is added here.** A conversation created with its own selection (`--add-extension`, `--remove-extension`) keeps that selection.
- Each built-in extension reads its settings from the key with its name:

| Built-in | What it gives | Settings |
| --- | --- | --- |
| `system-prompt` | `.hpi/SYSTEM.md` | |
| `workspace-agents` | `AGENTS.md` | |
| `skills` | `<skills>` and the `skill` tool | `callers`, `describeTools` |
| `coding-tools` | `read`, `write`, `edit`, `bash` | `callers`, `maxScriptRead`, `describeTools` |
| `codemode` | The `codemode` tool and section | `inlineBudget` |
| `mcp` | The servers of `.hpi/mcp.json` | `callers` (applied when the harness starts) |
| `harness` | The `<harness>` section that points here | |

`callers` is who may call the extension's tools: `["model"]`, `["tools"]` (scripts only), or both. A local extension with a built-in's name replaces that built-in.

Fields Headless Pi does not know are ignored; a field it knows with a wrong value fails the reload, which says which one.
