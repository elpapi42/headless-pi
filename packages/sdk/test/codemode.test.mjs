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
  return found && { tag: found.tag, text: await found.render({ agent }, context) };
};

const scriptsOnly = { "coding-tools": { callers: ["tools"] }, skills: { callers: ["tools"] } };

test("codemode is upstream's: its tool, its section of tools and namespaces, api(), and guidance after it", async (t) => {
  const { agent } = await open(t, await workspace(t, scriptsOnly));
  const tool = agent.tools.find((s) => s.name === "codemode");
  assert.deepEqual(tool.callers, ["model"]);
  const internal = agent.callable.map((s) => s.name).filter((name) => name.startsWith("pi.codemode."));
  assert.deepEqual(internal.sort(), ["pi.codemode.models.classify", "pi.codemode.models.generateImages"]);
  // Upstream's description, unchanged: it points at the `codemode` section and at api().
  assert.ok(tool.description.includes("the tools and namespaces in the `codemode` section"), tool.description);
  assert.ok(tool.description.includes("`return await api(...)`"), tool.description);
  assert.ok(tool.description.includes("models.classify(model"));
  // Upstream's section names the tools scripts can call, without declarations (inlineBudget 0).
  const listing = await section(agent, "codemode");
  assert.match(listing.text, /^Tools scripts can call: skill, read, write, edit, bash$/m);
  assert.ok(!listing.text.includes("tools.read("), listing.text);
  assert.deepEqual(await section(agent, "codemode-guidance"), { tag: undefined, text: GUIDANCE });
  const keys = agent.sections.map((s) => s.key);
  assert.equal(keys.indexOf("codemode-guidance"), keys.indexOf("codemode") + 1);
  for (const name of ["api()", "tools.<name>(args)"]) assert.ok(GUIDANCE.includes(name), name);
  for (const name of ["ALL_TOOLS", "searchTools", "describeTool"]) assert.ok(!GUIDANCE.includes(name), name);
});

test("inlineBudget declares tools in upstream's section", async (t) => {
  const { agent } = await open(t, await workspace(t, { ...scriptsOnly, codemode: { inlineBudget: 4000 } }));
  const text = (await section(agent, "codemode")).text;
  assert.ok(text.includes("### `read`"), text);
});

test("guidance: false removes the guidance section only, and an invalid value fails startup", async (t) => {
  const { agent } = await open(t, await workspace(t, { codemode: { guidance: false } }));
  assert.equal(await section(agent, "codemode-guidance"), undefined);
  assert.ok(await section(agent, "codemode"));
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
  assert.equal(await section(agent, "codemode-guidance"), undefined);
});
