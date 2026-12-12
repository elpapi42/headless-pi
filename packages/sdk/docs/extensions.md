# Writing a local extension

An extension is code the harness runs: it can add tools, prompt sections, and hooks that act on tool calls. Local extensions live in the workspace's `.hpi/extensions/`, and `hpi harness reload` loads them (see [operating.md](operating.md)). Start from one of the [examples](examples/): `word-count` (a tool) or `house-rules` (a prompt section with settings).

## Where it goes

In `.hpi/extensions/`, each of these is one extension:

- a file: `my-extension.ts` (or `.js`, `.mts`, `.mjs`);
- a folder with `index.ts` (or `index.js`, `index.mts`, `index.mjs`);
- a folder with a `package.json` whose `pi.extensions` lists its entry points: `{ "type": "module", "pi": { "extensions": ["./src/index.ts"] } }`.

Other files are loaded only when an entry point imports them. The entry point default-exports an extension, or an array of them. Its `name` is how `config.json` and conversations refer to it: if `config.json` has `defaultExtensions`, add the name there, or no conversation uses it.

TypeScript runs as it is, through Node's type stripping: use only syntax that erases (no `enum`, no `namespace`, no constructor parameter properties), and name imported files with their extension (`./helper.ts`). Imports of `@earendil-works/*` (`pi-durable`, `pi-schema`, `pi-ai`, `chord`) get the copies Headless Pi runs, with nothing to install. For any other package, run `npm install` in the extension's folder.

## The extension

```ts
import { defineExtension } from "@earendil-works/pi-durable";

export default defineExtension({
  name: "my-extension",
  namespace: { name: "my_extension", description: "One line on what its tools are for." },
  tools: [],     // defineTool(...)
  sections: [],  // section(...)
  hooks: [],     // hook(...)
});
```

`namespace` groups the extension's tools: the `codemode` section lists it in one line, and a script's `api("my_extension")` shows its tools' declarations.

## Tools

```ts
import { defineTool } from "@earendil-works/pi-durable";
import { num, obj, opt, str } from "@earendil-works/pi-schema";

defineTool({
  name: "word_count",
  description: "Count the words of a text. Fails on an empty text.",
  parameters: obj({ text: str({ description: "The text to count." }) }),
  structuredOutputSchema: obj({ words: opt(num()), error: opt(str()) }),
  replay: "safe",
  async execute(args, api, context) {
    return { output: [{ type: "text", text: "..." }], structuredOutput: { words: 3 } };
  },
});
```

- `name`: unique among the harness's tools.
- `description`: its first sentence must stand alone, since indexes and searches show only that. Put formats, IDs and units in the parameters' descriptions.
- `parameters`: a JSON Schema, built with `@earendil-works/pi-schema` (`obj`, `str`, `num`, `bool`, `arr`, `opt`, ...). The harness validates the arguments before `execute` runs.
- `structuredOutputSchema`: what a script calling the tool gets. Without it, a script gets the text.
- `output` is what the model sees. `isError: true`, or a thrown error, makes the result an error.
- For a tool that scripts call, return failures as a value (`structuredOutput: { error }` with `isError: true`, and `error` in the schema), so a script can check `error` instead of failing.
- `callers`: `["model"]`, `["tools"]` (scripts only), or both, which is the default.
- `replay: "safe"` only when running the call twice is harmless: after a restart, such a call runs again; any other call ends with an `interrupted` error.

## Prompt sections

```ts
import { section } from "@earendil-works/pi-durable";

section("my-rules", () => "The text."); // rendered as <my-rules>...</my-rules>; undefined leaves it out
section("my-rules", () => "The text.", { tag: false }); // without the tags
```

Every time a section's text changes, it is sent again to every conversation that continues. Compute the text once, when the extension loads, never from the clock or anything else that changes per request.

## Hooks

```ts
import { hook, ToolTask } from "@earendil-works/pi-durable";

hook(ToolTask, {
  beforeTool: (call) => (call.name === "bash" && isDangerous(call.arguments) ? { block: "Why it is blocked" } : undefined),
  afterTool: (call, result) => undefined, // or a changed result
});
```

## Settings

An extension reads its own settings, by convention from `.hpi/<name>.json`, found from its own file:

```ts
import { fileURLToPath } from "node:url";
const SETTINGS = fileURLToPath(new URL("../../my-extension.json", import.meta.url)); // from .hpi/extensions/<name>/index.ts
```

Read them when the extension loads; a reload imports it again and reads them again. A file with secrets gets mode 0600.

## Changing an extension conversations already use

Conversations store extension, tool and task names, and continue after every reload and restart:

- Never rename an extension, a tool, or a task; add a new one instead.
- A changed tool declaration or section is sent to every conversation that continues; change them when it matters.
- A tool call that already started finishes with its old code.
- Each reload keeps the old code in memory until the daemon restarts.

## Reference

Pi Durable's README is the full API: tools, sections, hooks, tasks, an extension's own state, code mode. Find it with:

```bash
node -p "require('path').dirname(require.resolve('@earendil-works/pi-durable/package.json', { paths: ['<this folder>'] })) + '/README.md'"
```
