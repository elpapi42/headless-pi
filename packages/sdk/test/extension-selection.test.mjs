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

async function selected(runtime, id) {
  const agent = await (await runtime.conversation(id)).agent(context);
  const names = agent.extensions.map((extension) => extension.name);
  assert.deepEqual(agent.tools.map((tool) => tool.name), names);
  assert.equal(agent.sections.length, names.length);
  return names;
}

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
  rejects(() => config.section("scalar"), "scalar");
  rejects(() => config.section("other"), "other");
  rejects(() => tool.integer("limit", 5), "tool.limit");
  rejects(() => tool.string("on"), "tool.on");
  rejects(() => tool.boolean("label"), "tool.label");
  rejects(() => tool.names("extra"), "tool.extra");
  rejects(() => tool.section("deep").integer("level"), "tool.deep.level");
});
