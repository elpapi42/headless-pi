import test from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Runtime } from "../dist/daemon/harness.js";
import { DOCS } from "../dist/daemon/builtins/harness.js";

/** A workspace with a harness running in it, and one conversation. */
async function workspace(t, files = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "hpi-reload-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const write = async (path, content) => {
    await mkdir(dirname(join(cwd, path)), { recursive: true });
    await writeFile(join(cwd, path), content);
  };
  for (const [path, content] of Object.entries(files)) await write(path, content);
  const models = createModels();
  models.setProvider(fauxProvider().provider);
  const spec = { cwd, desired: "running" };
  const runtime = await Runtime.open(join(cwd, "session.sqlite"), spec, models);
  t.after(() => runtime.close());
  const { id } = await runtime.create(spec, { model: "faux/faux-1" });
  const agent = async () => (await runtime.conversation(id)).agent(context);
  const section = async (key) => {
    const found = (await agent()).sections.find((item) => item.key === key);
    return found && (await found.render({}, context));
  };
  const tools = async () => (await agent()).tools.map((tool) => tool.name);
  const extensions = async () => (await agent()).extensions.map((extension) => extension.name);
  return { cwd, id, runtime, write, rm: (path) => rm(join(cwd, path), { recursive: true }), section, tools, extensions };
}

const extension = (name, text) => `
  import { defineExtension, section } from "@earendil-works/pi-durable";
  export default defineExtension({ name: "${name}", sections: [section("${name}", () => ${JSON.stringify(text)})],
    tools: [{ name: "${name.replace(/-/g, "_")}", description: "${name}", parameters: { type: "object" },
      execute: async () => ({ output: [{ type: "text", text: "${name}" }] }) }] });
`;

test("a reload installs the changed workspace in place, and a running conversation sees it", async (t) => {
  const w = await workspace(t, {
    ".hpi/SYSTEM.md": "First prompt.",
    ".hpi/extensions/alpha.mjs": extension("alpha", "alpha one"),
    // A folder whose entry imports a helper: a reload imports the helper again too.
    ".hpi/extensions/folder/index.ts": `import { text } from "./text.ts";
      import { defineExtension, section } from "@earendil-works/pi-durable";
      export default defineExtension({ name: "folder", sections: [section("folder", () => text)] });`,
    ".hpi/extensions/folder/text.ts": `export const text: string = "helper one";`,
  });
  assert.equal(await w.section("system"), "First prompt.");
  assert.equal(await w.section("alpha"), "alpha one");
  assert.equal(await w.section("folder"), "helper one");
  assert.equal(await w.section("skills"), undefined);

  await w.write(".hpi/SYSTEM.md", "Second prompt.");
  await w.write("AGENTS.md", "Workspace notes.");
  await w.write(".hpi/skills/deploy/SKILL.md", "---\ndescription: Deploy safely.\n---\nSteps.");
  await w.write(".hpi/extensions/alpha.mjs", extension("alpha", "alpha two"));
  await w.write(".hpi/extensions/folder/text.ts", `export const text: string = "helper two";`);
  await w.write(".hpi/extensions/beta.mjs", extension("beta", "beta one"));
  const result = await w.runtime.reload();

  // Installed extensions keep their places; a new one comes after them.
  assert.deepEqual(result.extensions, [
    "system-prompt", "workspace-agents", "skills", "coding-tools", "codemode", "mcp", "harness", "alpha", "folder", "beta",
  ]);
  assert.equal(await w.section("system"), "Second prompt.");
  assert.equal(await w.section("agents"), "Workspace notes.");
  assert.match(await w.section("skills"), /- deploy: Deploy safely\./);
  assert.equal(await w.section("alpha"), "alpha two");
  assert.equal(await w.section("folder"), "helper two");
  assert.equal(await w.section("beta"), "beta one");
  assert.ok((await w.tools()).includes("beta"));
  assert.ok((await w.tools()).includes("skill"));

  // A removed extension is uninstalled.
  await w.rm(".hpi/extensions/beta.mjs");
  assert.ok(!(await w.runtime.reload()).extensions.includes("beta"));
  assert.ok(!(await w.extensions()).includes("beta"));
});

test("a reload that fails changes nothing and lists every failure", async (t) => {
  const w = await workspace(t, { ".hpi/extensions/alpha.mjs": extension("alpha", "alpha one") });
  await w.write(".hpi/extensions/alpha.mjs", extension("alpha", "alpha two"));
  await w.write(".hpi/extensions/broken.mjs", "export default {");
  await w.write(".hpi/extensions/nameless.mjs", "export default 42;");
  await assert.rejects(w.runtime.reload(), (error) => {
    assert.equal(error.code, "invalid_extension");
    assert.match(error.message, /broken\.mjs/);
    assert.match(error.message, /nameless\.mjs/);
    assert.equal(error.details.errors.length, 2);
    return true;
  });
  assert.equal(await w.section("alpha"), "alpha one");

  await w.rm(".hpi/extensions/broken.mjs");
  await w.rm(".hpi/extensions/nameless.mjs");
  await w.write(".hpi/config.json", "{ not json");
  await assert.rejects(w.runtime.reload(), (error) => error.code === "invalid_config");
  await w.write(".hpi/config.json", JSON.stringify({ defaultExtensions: ["alpha", "missing"] }));
  await assert.rejects(w.runtime.reload(), (error) => error.code === "invalid_config" && /missing/.test(error.message));
  assert.equal(await w.section("alpha"), "alpha one");

  await w.write(".hpi/config.json", JSON.stringify({ defaultExtensions: ["system-prompt", "alpha"] }));
  await w.runtime.reload();
  assert.equal(await w.section("alpha"), "alpha two");
  assert.deepEqual(await w.extensions(), ["system-prompt", "alpha"]);
});

test("a reload keeps the MCP servers as they are, and replaces the other built-ins", async (t) => {
  const w = await workspace(t);
  const servers = w.runtime.services.get("mcp");
  assert.ok(servers);
  await w.write(".hpi/SYSTEM.md", "Changed.");
  await w.runtime.reload();
  assert.equal(w.runtime.services.get("mcp"), servers);
  assert.equal(await w.section("system"), "Changed.");
});

test("reloads run one at a time", async (t) => {
  const w = await workspace(t, { ".hpi/extensions/alpha.mjs": extension("alpha", "alpha one") });
  await w.write(".hpi/extensions/alpha.mjs", extension("alpha", "alpha two"));
  const results = await Promise.all([w.runtime.reload(), w.runtime.reload(), w.runtime.reload()]);
  assert.equal(results.length, 3);
  assert.equal(await w.section("alpha"), "alpha two");
});

test("startup leaves out a local extension that fails, and a default naming one that did not load", async (t) => {
  const logged = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk, ...rest) => {
    if (String(chunk).includes('"warning"')) logged.push(JSON.parse(String(chunk)).warning);
    else return original.call(process.stderr, chunk, ...rest);
    return true;
  };
  let w;
  try {
    w = await workspace(t, {
      ".hpi/extensions/alpha.mjs": extension("alpha", "alpha one"),
      ".hpi/extensions/broken/index.mjs": "export default {",
      ".hpi/config.json": JSON.stringify({ defaultExtensions: ["system-prompt", "alpha", "broken"] }),
    });
  } finally {
    process.stderr.write = original;
  }
  assert.deepEqual(await w.extensions(), ["system-prompt", "alpha"]);
  assert.deepEqual(logged.map((warning) => warning.code), ["invalid_extension", "unknown_extension"]);
  assert.match(logged[0].message, /broken/);
  // Fixed, it comes back with a reload.
  await w.write(".hpi/extensions/broken/index.mjs", extension("broken", "fixed"));
  await w.runtime.reload();
  assert.equal(await w.section("broken"), "fixed");
});

test("the harness section points at the workspace's .hpi folder and at the docs, which ship with the SDK", async (t) => {
  const w = await workspace(t);
  const text = await w.section("harness");
  assert.ok(text.includes(`\`${join(w.cwd, ".hpi")}/\``));
  assert.ok(text.includes(`\`${join(DOCS, "README.md")}\``));
  assert.match(text, /`hpi harness reload`/);
  for (const page of ["README.md", "workspace.md", "operating.md", "extensions.md"])
    assert.ok((await readFile(join(DOCS, page), "utf8")).length > 0);
  const manifest = JSON.parse(await readFile(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8"));
  assert.ok(manifest.files.includes("docs"));
});

test("the documented examples load and work", async (t) => {
  const w = await workspace(t);
  await cp(join(DOCS, "examples"), join(w.cwd, ".hpi", "extensions"), { recursive: true });
  await w.write(".hpi/house-rules.json", JSON.stringify({ rules: ["Answer in English.", "Cite sources."] }));
  const result = await w.runtime.reload();
  assert.ok(result.extensions.includes("word-count") && result.extensions.includes("house-rules"));
  assert.equal(await w.section("house-rules"), "- Answer in English.\n- Cite sources.");
  const tool = (await (await w.runtime.conversation(w.id)).agent(context)).tools.find((item) => item.name === "word_count");
  assert.deepEqual((await tool.execute({ text: "one two  three" })).structuredOutput, { words: 3 });
  assert.equal((await tool.execute({ text: " " })).isError, true);
});

test("a conversation can reload its own harness from a tool call, and its next request sees the change", async (t) => {
  const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai");
  const cwd = await mkdtemp(join(tmpdir(), "hpi-reload-self-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, ".hpi", "extensions"), { recursive: true });
  await writeFile(join(cwd, ".hpi", "SYSTEM.md"), "Before.");
  // The tool stands for `hpi harness reload` run from the conversation's own bash.
  await writeFile(join(cwd, ".hpi", "extensions", "self.mjs"), `
    export default { name: "self", tools: [{ name: "reload_self", description: "Reload", parameters: { type: "object" },
      execute: async () => { const result = await globalThis.reloadSelf(); return { output: [{ type: "text", text: result.extensions.join(",") }] }; } }] };
  `);
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  const prompts = [];
  faux.setResponses([
    (context) => {
      prompts.push(context.systemPrompt ?? JSON.stringify(context.messages.filter((m) => m.role === "system")));
      return fauxAssistantMessage([fauxToolCall("reload_self", {}, { id: "r" })], { stopReason: "toolUse" });
    },
    (context) => {
      prompts.push(JSON.stringify(context));
      return fauxAssistantMessage("Done");
    },
  ]);
  const spec = { cwd, desired: "running" };
  const runtime = await Runtime.open(join(cwd, "session.sqlite"), spec, models);
  t.after(() => runtime.close());
  globalThis.reloadSelf = async () => {
    await writeFile(join(cwd, ".hpi", "SYSTEM.md"), "After.");
    return runtime.reload();
  };
  t.after(() => delete globalThis.reloadSelf);
  const { id } = await runtime.create(spec, { model: "faux/faux-1" });
  const result = await runtime.send(id, "Reload yourself", { requestId: "self", wait: true });
  assert.equal(result.settlement.status, "done");
  assert.ok(!prompts[0].includes("After."));
  assert.ok(prompts[1].includes("After."));
});
