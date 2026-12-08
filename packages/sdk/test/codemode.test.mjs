import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Runtime } from "../dist/daemon/harness.js";
import { GUIDANCE } from "../dist/daemon/builtins/codemode.js";

async function workspace(t, config) {
  const cwd = await mkdtemp(join(tmpdir(), "hpi-codemode-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, ".hpi", "skills", "notes"), { recursive: true });
  await writeFile(join(cwd, ".hpi", "skills", "notes", "SKILL.md"), "---\ndescription: Notes.\n---\nNOTES BODY\n");
  if (config) await writeFile(join(cwd, ".hpi", "config.json"), JSON.stringify(config));
  return cwd;
}

/** Opens the harness; `responses` are the faux model's turns. */
async function open(t, cwd, responses = []) {
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  faux.setResponses(responses);
  const spec = { cwd, desired: "running" };
  const runtime = await Runtime.open(join(cwd, "session.sqlite"), spec, models);
  t.after(() => runtime.close());
  const conversation = await runtime.create(spec, { model: "faux/faux-1" });
  return { runtime, conversation, agent: await (await runtime.conversation(conversation.id)).agent(context) };
}

const section = async (agent, key) => {
  const found = agent.sections.find((s) => s.key === key);
  return found && { tag: found.tag, text: await found.render({}, context) };
};

test("codemode brings upstream's tool and model calls, and guidance in place of the tool listing", async (t) => {
  const { agent } = await open(t, await workspace(t));
  const tool = agent.tools.find((s) => s.name === "codemode");
  assert.deepEqual(tool.callers, ["model"]);
  const internal = agent.callable.map((s) => s.name).filter((name) => name.startsWith("pi.codemode."));
  assert.deepEqual(internal.sort(), ["pi.codemode.models.classify", "pi.codemode.models.generateImages"]);
  // Both passages about upstream's listing section are rewritten; if upstream changes them, this fails.
  assert.ok(!tool.description.includes("`codemode` section"), tool.description);
  assert.ok(tool.description.includes("`await describeNamespace(name)`: find tools and read their declarations."));
  assert.ok(tool.description.includes("models.classify(model"));
  // What the guidance names is still upstream's.
  for (const name of ["ALL_TOOLS", "searchTools(", "describeTool(", "store(", "models.classify("])
    assert.ok(tool.description.includes(name), name);
  assert.deepEqual(await section(agent, "codemode"), { tag: undefined, text: GUIDANCE });
});

test("guidance: false removes the section, and an invalid value fails startup", async (t) => {
  const { agent } = await open(t, await workspace(t, { codemode: { guidance: false } }));
  assert.equal(await section(agent, "codemode"), undefined);
  assert.ok(agent.tools.some((s) => s.name === "codemode"));
  const cwd = await workspace(t, { codemode: { guidance: 5 } });
  await assert.rejects(Runtime.open(join(cwd, "session.sqlite"), { cwd, desired: "running" }, createModels()),
    (error) => error.code === "invalid_config" && error.message.includes("codemode.guidance must be true or false"));
});

test("a script calls the built-in tools", async (t) => {
  const cwd = await workspace(t);
  await writeFile(join(cwd, "a.txt"), "hello\n");
  const code = `
    const [text, skill] = await Promise.all([tools.read({ path: "a.txt" }), tools.skill({ name: "notes" })]);
    const models = await globalThis.models.getAvailableOfType("classifier");
    return JSON.stringify({ text, folder: skill.folder.endsWith("notes"), content: skill.content.includes("NOTES BODY"), models: models.length });
  `;
  let seen;
  const { runtime, conversation } = await open(t, cwd, [
    fauxAssistantMessage([fauxToolCall("codemode", { code }, { id: "c1" })], { stopReason: "toolUse" }),
    (ctx) => { seen = ctx.messages.filter((m) => m.role === "toolResult"); return fauxAssistantMessage("done"); },
  ]);
  await runtime.send(conversation.id, "go", { requestId: "r1", wait: true });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].isError, false, JSON.stringify(seen[0].content));
  const text = seen[0].content.filter((c) => c.type === "text").map((c) => c.text).join("");
  assert.match(text, /^Script completed\n/);
  assert.deepEqual(JSON.parse(text.slice(text.indexOf("Output:\n") + 8)), { text: "hello\n", folder: true, content: true, models: 0 });
});

test("a local extension named codemode replaces the built-in one", async (t) => {
  const cwd = await workspace(t);
  await mkdir(join(cwd, ".hpi", "extensions"), { recursive: true });
  await writeFile(join(cwd, ".hpi", "extensions", "codemode.mjs"), `export default { name: "codemode" };`);
  const { agent } = await open(t, cwd);
  assert.deepEqual(agent.extensions.map((e) => e.name), ["system-prompt", "workspace-agents", "skills", "coding-tools", "codemode", "mcp"]);
  assert.equal(agent.tools.find((s) => s.name === "codemode"), undefined);
  assert.equal(await section(agent, "codemode"), undefined);
});
