import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { AgentDoc } from "@earendil-works/pi-durable";
import { Runtime } from "../dist/daemon/harness.js";
import { Config } from "../dist/daemon/config.js";

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), "hpi-selection-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const directory = join(cwd, ".hpi");
  await mkdir(join(directory, "extensions"), { recursive: true });
  for (const [file, name] of [["a", "alpha"], ["b", "beta"], ["c", "optional"]]) {
    await writeFile(join(directory, "extensions", `${file}.mjs`), `
      import { section } from "@earendil-works/pi-durable";
      export default { name: "${name}", sections: [section("${name}", () => "${name}")],
        tools: [{ name: "${name}", description: "${name}", parameters: {type: "object"},
          execute: async () => ({ output: [{type: "text", text: "${name}"}] }) }] };
    `);
  }
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  faux.setResponses(Array.from({ length: 10 }, () => fauxAssistantMessage("done")));
  const spec = { cwd, desired: "running" };
  const file = join(cwd, "session.sqlite");
  return {
    spec, models, file,
    config: (value) => writeFile(join(directory, "config.json"), value),
    defaults: (names) => writeFile(join(directory, "config.json"), JSON.stringify({defaultExtensions: names})),
  };
}

const BUILTINS = ["system-prompt", "workspace-agents", "skills", "coding-tools", "codemode", "mcp", "harness"];
const BUILTIN_TOOLS = ["skill", "read", "write", "edit", "bash", "codemode"];
const BUILTIN_SECTIONS = ["system", "agents", "skills", "coding-tools", "codemode", "mcp", "harness"];

/** The local extensions a conversation selects; built-in extensions come first when selected, and have no tools. */
async function selected(runtime, id) {
  const agent = await (await runtime.conversation(id)).agent(context);
  const all = agent.extensions.map((extension) => extension.name);
  const names = all.filter((name) => !BUILTINS.includes(name));
  assert.deepEqual(all.filter((name) => BUILTINS.includes(name)), all.slice(0, all.length - names.length));
  assert.deepEqual(agent.tools.map((tool) => tool.name).filter((name) => !BUILTIN_TOOLS.includes(name)), names);
  assert.equal(agent.sections.filter((section) => !BUILTIN_SECTIONS.includes(section.key)).length, names.length);
  return names;
}

async function promptSection(runtime, id, key) {
  const agent = await (await runtime.conversation(id)).agent(context);
  const found = agent.sections.find((section) => section.key === key);
  return found && { tag: found.tag, text: await found.render({}, context) };
}
const systemSection = (runtime, id) => promptSection(runtime, id, "system");

test("defaults use registered names and order, while conversation policies replace, reset, persist and follow defaults", async (t) => {
  const f = await fixture(t);
  let runtime;
  try {
    runtime = await Runtime.open(f.file, f.spec, f.models);
    const inherited = await runtime.create(f.spec, {model: "faux/faux-1"});
    assert.deepEqual(await selected(runtime, inherited.id), ["alpha", "beta", "optional"]);
    await runtime.close();
    runtime = undefined;
    await f.defaults(["beta", "alpha", "beta"]);
    runtime = await Runtime.open(f.file, f.spec, f.models);
    assert.deepEqual(await selected(runtime, inherited.id), ["beta", "alpha"]);
    const edited = await runtime.create(f.spec, {
      model: "faux/faux-1", extensions: {add: ["optional", "optional", "beta"], remove: ["alpha"]},
    });
    assert.deepEqual(await selected(runtime, edited.id), ["beta", "optional"]);
    const stored = () => runtime.native.snapshot(AgentDoc, edited.id, context);
    await runtime.configure(edited.id, {extensions: {remove: ["beta"]}});
    assert.deepEqual(await selected(runtime, edited.id), ["alpha"]);
    assert.deepEqual((await stored()).extensions, {remove: ["beta"]});
    await runtime.configure(edited.id, {});
    assert.deepEqual(await selected(runtime, edited.id), ["alpha"]);
    await runtime.configure(edited.id, {extensions: {add: ["optional"], remove: ["optional"]}});
    assert.deepEqual(await selected(runtime, edited.id), ["beta", "alpha"]);
    await runtime.configure(edited.id, {extensions: null});
    assert.equal((await stored()).extensions, undefined);
    await runtime.configure(edited.id, {extensions: {add: ["optional"], remove: ["beta"]}});
    await runtime.send(edited.id, "create a fork point", {requestId: "fork", wait: true});
    const at = await runtime.native.commit((tx) => tx.latestEntryId(edited.id), context);
    await runtime.configure(edited.id, {extensions: {remove: ["alpha"]}});
    const fork = await runtime.create(f.spec, {fork: edited.id, at});
    assert.deepEqual(await selected(runtime, fork.id), ["alpha", "optional"]);
    const overridden = await runtime.create(f.spec, {fork: edited.id, at, extensions: {remove: ["alpha", "beta"]}});
    assert.deepEqual(await selected(runtime, overridden.id), []);
    await f.defaults(["beta"]);
    assert.deepEqual(await selected(runtime, inherited.id), ["beta", "alpha"]);
    await runtime.close();
    runtime = undefined;
    runtime = await Runtime.open(f.file, f.spec, f.models);
    assert.deepEqual(await selected(runtime, inherited.id), ["beta"]);
    assert.deepEqual(await selected(runtime, edited.id), ["beta"]);
    assert.deepEqual(await selected(runtime, fork.id), ["optional"]);
    assert.deepEqual(await selected(runtime, overridden.id), []);
    await f.defaults([]);
    await runtime.close();
    runtime = undefined;
    runtime = await Runtime.open(f.file, f.spec, f.models);
    assert.deepEqual(await selected(runtime, inherited.id), []);
    assert.deepEqual(await selected(runtime, fork.id), ["optional"]);
    const optedIn = await runtime.create(f.spec, {model: "faux/faux-1", extensions: {add: ["alpha"]}});
    assert.deepEqual(await selected(runtime, optedIn.id), ["alpha"]);
  } finally {
    await runtime?.close();
  }
});

test("invalid config fails startup with its path, without affecting stopped metadata reads", async (t) => {
  const f = await fixture(t);
  const runtime = await Runtime.open(f.file, f.spec, f.models);
  await runtime.create(f.spec, {model: "faux/faux-1"});
  await runtime.close();
  for (const value of ["{", "null", "[]", '{"defaultExtensions":null}', '{"defaultExtensions":"alpha"}',
    '{"defaultExtensions":[""]}', '{"defaultExtensions":[42]}', '{"defaultExtensions":["missing"]}']) {
    await f.config(value);
    await assert.rejects(Runtime.open(f.file, f.spec, f.models), (error) => {
      assert.ok(["invalid_config", "unknown_extension"].includes(error.code));
      assert.ok(error.message.includes(join(f.spec.cwd, ".hpi", "config.json")));
      return true;
    });
  }
  await rm(join(f.spec.cwd, ".hpi", "config.json"));
  await mkdir(join(f.spec.cwd, ".hpi", "config.json"));
  await assert.rejects(Runtime.open(f.file, f.spec, f.models), (error) => error.code === "invalid_config");
  const stopped = await Runtime.open(f.file, f.spec, f.models, {readOnly: true});
  try { assert.equal((await stopped.list()).items.length, 1); }
  finally { await stopped.close(); }
  await rm(join(f.spec.cwd, ".hpi", "config.json"), {recursive: true});
  await f.config("{}");
  const reopened = await Runtime.open(f.file, f.spec, f.models);
  try { assert.deepEqual(await selected(reopened, (await reopened.list()).items[0].id), ["alpha", "beta", "optional"]); }
  finally { await reopened.close(); }
});

test("config keys nothing reads are ignored, including plain values and unknown sections", async (t) => {
  const f = await fixture(t);
  await f.config(JSON.stringify({
    defaultExtensions: ["alpha", "alpha"], extensions: [], theme: "dark", retries: 3, flag: null,
    someone: { anything: 1 },
  }));
  const runtime = await Runtime.open(f.file, f.spec, f.models);
  try {
    const conversation = await runtime.create(f.spec, {model: "faux/faux-1"});
    assert.deepEqual(await selected(runtime, conversation.id), ["alpha"]);
  } finally {
    await runtime.close();
  }
});

test("Config validates only what is read and names the file and key path", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "hpi-config-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const missing = await Config.read(cwd);
  assert.equal(missing.names("defaultExtensions"), undefined);
  assert.equal(missing.section("tool").integer("limit"), undefined);
  await mkdir(join(cwd, ".hpi"));
  const file = join(cwd, ".hpi", "config.json");
  await writeFile(file, JSON.stringify({
    tool: { limit: 4, on: true, label: "x", extra: [1], deep: { level: -1 } },
    scalar: 5, other: "text",
  }));
  const config = await Config.read(cwd);
  const tool = config.section("tool");
  assert.equal(tool.integer("limit", 1, 8), 4);
  assert.equal(tool.boolean("on"), true);
  assert.equal(tool.string("label"), "x");
  assert.equal(tool.boolean("absent"), undefined);
  assert.equal(config.section("absent").string("anything"), undefined);
  const rejects = (read, path) => assert.throws(read, (error) => {
    assert.equal(error.code, "invalid_config");
    assert.ok(error.message.includes(file), error.message);
    assert.ok(error.message.includes(`${path} must be`), error.message);
    return true;
  });
  config.section("scalar").section("deeper");
  const notObject = (read, path) => assert.throws(read, (error) => {
    assert.equal(error.code, "invalid_config");
    assert.ok(error.message.includes(file) && error.message.includes(`${path} must be an object`), error.message);
    return true;
  });
  notObject(() => config.section("scalar").integer("limit"), "scalar");
  notObject(() => config.section("other").section("deeper").boolean("on"), "other");
  rejects(() => tool.integer("limit", 5), "tool.limit");
  rejects(() => tool.string("on"), "tool.on");
  rejects(() => tool.boolean("label"), "tool.label");
  rejects(() => tool.names("extra"), "tool.extra");
  rejects(() => tool.section("deep").integer("level"), "tool.deep.level");
  await writeFile(file, JSON.stringify({ a: { callers: ["tools"] }, b: { callers: ["model", "tools", "model"] },
    c: { callers: [] }, d: { callers: ["x"] }, e: { callers: "tools" }, f: { callers: [1] }, g: {} }));
  const callers = await Config.read(cwd);
  assert.deepEqual(callers.section("a").callers("callers"), ["tools"]);
  assert.deepEqual(callers.section("b").callers("callers"), ["model", "tools"]);
  assert.equal(callers.section("g").callers("callers"), undefined);
  for (const key of ["c", "d", "e", "f"])
    assert.throws(() => callers.section(key).callers("callers"), (error) => {
      assert.equal(error.code, "invalid_config");
      assert.ok(error.message.includes(file), error.message);
      assert.ok(error.message.includes(`${key}.callers must be a non-empty array of "model" and "tools"`), error.message);
      return true;
    });
});

test("system-prompt is a built-in extension: SYSTEM.md as the untagged system section, nothing when missing or empty", async (t) => {
  const f = await fixture(t);
  const file = join(f.spec.cwd, ".hpi", "SYSTEM.md");
  const open = async () => {
    const runtime = await Runtime.open(f.file, f.spec, f.models);
    t.after(() => runtime.close());
    const conversation = await runtime.create(f.spec, {model: "faux/faux-1"});
    const agent = await (await runtime.conversation(conversation.id)).agent(context);
    assert.deepEqual(agent.extensions.map((extension) => extension.name), ["system-prompt", "workspace-agents", "skills", "coding-tools", "codemode", "mcp", "harness", "alpha", "beta", "optional"]);
    return systemSection(runtime, conversation.id);
  };
  assert.deepEqual(await open(), {tag: false, text: undefined});
  const prompt = "  You are a careful assistant.\n\n# Rules\n- Be brief.\n";
  await writeFile(file, prompt);
  assert.deepEqual(await open(), {tag: false, text: prompt});
  for (const empty of ["", " \n\t\n"]) {
    await writeFile(file, empty);
    assert.deepEqual(await open(), {tag: false, text: undefined});
  }
  await rm(file);
  await mkdir(file);
  assert.deepEqual(await open(), {tag: false, text: undefined});
  await rm(file, {recursive: true});
  await f.config(JSON.stringify({"system-prompt": 5}));
  await writeFile(file, prompt);
  assert.deepEqual(await open(), {tag: false, text: prompt});
});

test("built-in extensions follow selection, and a local extension with the same name replaces one in place", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.spec.cwd, ".hpi", "SYSTEM.md"), "built-in prompt");
  await f.defaults(["alpha"]);
  let runtime = await Runtime.open(f.file, f.spec, f.models);
  try {
    const off = await runtime.create(f.spec, {model: "faux/faux-1"});
    assert.equal(await systemSection(runtime, off.id), undefined);
    const added = await runtime.create(f.spec, {model: "faux/faux-1", extensions: {add: ["system-prompt"]}});
    assert.deepEqual(await systemSection(runtime, added.id), {tag: false, text: "built-in prompt"});
  } finally {
    await runtime.close();
  }
  await f.config("{}");
  await writeFile(join(f.spec.cwd, ".hpi", "extensions", "z.mjs"), `
    import { section } from "@earendil-works/pi-durable";
    export default { name: "system-prompt", sections: [section("system", () => "local prompt", { tag: false })] };
  `);
  runtime = await Runtime.open(f.file, f.spec, f.models);
  try {
    const conversation = await runtime.create(f.spec, {model: "faux/faux-1"});
    const agent = await (await runtime.conversation(conversation.id)).agent(context);
    assert.deepEqual(agent.extensions.map((extension) => extension.name), ["system-prompt", "workspace-agents", "skills", "coding-tools", "codemode", "mcp", "harness", "alpha", "beta", "optional"]);
    assert.deepEqual(await systemSection(runtime, conversation.id), {tag: false, text: "local prompt"});
    const removed = await runtime.create(f.spec, {model: "faux/faux-1", extensions: {remove: ["system-prompt"]}});
    assert.equal(await systemSection(runtime, removed.id), undefined);
  } finally {
    await runtime.close();
  }
});

test("workspace-agents is a built-in extension: the workspace's AGENTS.md as the tagged agents section, nothing when missing or empty", async (t) => {
  const f = await fixture(t);
  const file = join(f.spec.cwd, "AGENTS.md");
  const open = async () => {
    const runtime = await Runtime.open(f.file, f.spec, f.models);
    t.after(() => runtime.close());
    const conversation = await runtime.create(f.spec, {model: "faux/faux-1"});
    return promptSection(runtime, conversation.id, "agents");
  };
  assert.deepEqual(await open(), {tag: undefined, text: undefined});
  const instructions = "# Conventions\n\nRun the tests before you commit.\n";
  await writeFile(file, instructions);
  assert.deepEqual(await open(), {tag: undefined, text: instructions});
  for (const empty of ["", "\n  \n"]) {
    await writeFile(file, empty);
    assert.deepEqual(await open(), {tag: undefined, text: undefined});
  }
  await rm(file);
  await mkdir(file);
  assert.deepEqual(await open(), {tag: undefined, text: undefined});
  await rm(file, {recursive: true});
  await writeFile(join(f.spec.cwd, ".hpi", "AGENTS.md"), "not the workspace's");
  await f.config(JSON.stringify({"workspace-agents": "anything"}));
  assert.deepEqual(await open(), {tag: undefined, text: undefined});
  await writeFile(file, instructions);
  const runtime = await Runtime.open(f.file, f.spec, f.models);
  t.after(() => runtime.close());
  const removed = await runtime.create(f.spec, {model: "faux/faux-1", extensions: {remove: ["workspace-agents"]}});
  assert.equal(await promptSection(runtime, removed.id, "agents"), undefined);
});
