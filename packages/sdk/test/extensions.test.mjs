import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createModels,
  fauxProvider,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { discoverExtensions } from "../dist/daemon/extensions.js";
import { Runtime } from "../dist/daemon/harness.js";
import { Activities } from "../dist/daemon/activities.js";

async function project(t) {
  const cwd = await mkdtemp(join(tmpdir(), "hpi-extensions-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const root = join(cwd, ".hpi", "extensions");
  async function write(path, content = "") {
    const file = join(root, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
    return file;
  }
  return { cwd, root, write };
}

test("discovery preserves direct modules, skips declarations, and accepts a missing root", async (t) => {
  const { root, write } = await project(t);
  assert.deepEqual(await discoverExtensions(root), []);
  const expected = [];
  for (const name of ["z.ts", "a.js", "b.mjs", "c.mts"])
    expected.push(await write(name));
  for (const name of ["ignored.d.ts", "ignored.d.mts", "README.md", "ignored.cjs"])
    await write(name);
  await write("unselected/helpers.ts");
  await write("unselected/deeper/index.ts");
  assert.deepEqual(await discoverExtensions(root), expected.sort());
});

test("folder discovery uses index precedence and never scans helper modules", async (t) => {
  const { root, write } = await project(t);
  const expected = [];
  const suffixes = ["ts", "js", "mts", "mjs"];
  for (let index = 0; index < suffixes.length; index++) {
    const folder = `folder-${index}`;
    for (const suffix of suffixes.slice(index))
      await write(`${folder}/index.${suffix}`);
    expected.push(join(root, folder, `index.${suffixes[index]}`));
    await write(`${folder}/helpers.ts`);
    await write(`${folder}/nested/index.ts`);
  }
  assert.deepEqual(await discoverExtensions(root), expected.sort());
});

test("manifest entries replace index discovery, resolve relative paths, and sort and deduplicate", async (t) => {
  const { root, write } = await project(t);
  await write("package/package.json", JSON.stringify({
    pi: { extensions: ["./src/z.mjs", "./src/../src/a.ts", "./src/a.ts"] },
  }));
  const a = await write("package/src/a.ts");
  const z = await write("package/src/z.mjs");
  await write("package/index.ts");
  await write("package/src/helper.ts");
  assert.deepEqual(await discoverExtensions(root), [a, z]);
});

test("an absent declaration allows index fallback and an empty declaration disables it", async (t) => {
  const { root, write } = await project(t);
  await write("ordinary/package.json", JSON.stringify({ name: "ordinary" }));
  const ordinary = await write("ordinary/index.mjs");
  await write("other/package.json", JSON.stringify({ pi: {} }));
  const other = await write("other/index.js");
  await write("disabled/package.json", JSON.stringify({ pi: { extensions: [] } }));
  await write("disabled/index.ts");
  assert.deepEqual(await discoverExtensions(root), [ordinary, other].sort());
});

test("symlinked files and folders work and aliases of one entry point load once", async (t) => {
  const { cwd, root, write } = await project(t);
  const direct = await write("a.mjs");
  await symlink(direct, join(root, "z.mjs"));
  const outside = join(cwd, "local-repository");
  await mkdir(outside);
  await writeFile(join(outside, "index.mjs"), "");
  await symlink(outside, join(root, "b-repository"));
  await symlink(outside, join(root, "c-repository"));
  assert.deepEqual(await discoverExtensions(root), [
    direct,
    join(root, "b-repository", "index.mjs"),
  ]);
});

test("broken extension symlinks fail with their local path", async (t) => {
  const { root, write } = await project(t);
  await write("valid.mjs");
  const broken = join(root, "broken.mjs");
  await symlink(join(root, "missing.mjs"), broken);
  await assert.rejects(discoverExtensions(root), (error) => {
    assert.equal(error.code, "invalid_extension");
    assert.ok(error.message.includes(broken));
    return true;
  });
});

test("native packages absent from the SDK resolve from the extension's own dependencies", async (t) => {
  const { cwd, write } = await project(t);
  const dependency = join(cwd, "node_modules", "@earendil-works", "local-extension-fixture");
  await mkdir(dependency, { recursive: true });
  await writeFile(join(dependency, "package.json"), JSON.stringify({ type: "module", exports: "./index.mjs" }));
  await writeFile(join(dependency, "index.mjs"), `export const localExtension = {name:'local-dependency'};`);
  await write("local.mjs", `import {localExtension} from '@earendil-works/local-extension-fixture'; export default localExtension;`);
  const runtime = await Runtime.open(join(cwd, "session.sqlite"), { cwd, desired: "running" }, createModels());
  try { assert.equal(runtime.registry.snapshot().extension("local-dependency").name, "local-dependency"); }
  finally { await runtime.close(); }
});

test("invalid manifests and entry points fail with the affected path instead of index fallback", async (t) => {
  const cases = [
    ["invalid JSON", "{", "package.json"],
    ["invalid root", "[]", "package.json"],
    ["invalid pi", '{"pi":null}', "package.json"],
    ["invalid declaration", '{"pi":{"extensions":"./index.ts"}}', "package.json"],
    ["invalid entry type", '{"pi":{"extensions":[null]}}', "package.json"],
    ["empty path", '{"pi":{"extensions":[""]}}', "package.json"],
    ["absolute path", '{"pi":{"extensions":["/tmp/extension.mjs"]}}', "package.json"],
    ["declaration file", '{"pi":{"extensions":["./entry.d.mts"]}}', "package.json"],
    ["missing entry", '{"pi":{"extensions":["./missing.mjs"]}}', "missing.mjs"],
    ["directory entry", '{"pi":{"extensions":["./directory.ts"]}}', "directory.ts"],
  ];
  for (const [name, manifest, affected] of cases) {
    await t.test(name, async (t) => {
      const { root, write } = await project(t);
      await write("package/package.json", manifest);
      await write("package/index.ts");
      await mkdir(join(root, "package", "directory.ts"));
      await assert.rejects(discoverExtensions(root), (error) => {
        assert.equal(error.code, "invalid_extension");
        assert.ok(error.message.includes(join(root, "package", affected)));
        return true;
      });
    });
  }
});

test("native runtime executes tools from files, folder imports, and manifest export arrays", async (t) => {
  const { cwd, write } = await project(t);
  const tool = (name) => `({ name: "${name}", description: "Echo input", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, execute: async (args) => ({ output: [{ type: "text", text: args.text }] }) })`;
  await write("direct.mjs", `export default { name: "direct", tools: [${tool("direct_echo")}] };`);
  await write("folder/index.ts", `import { extension } from "./helper.ts"; export default extension;`);
  await write("folder/helper.ts", `import { defineExtension } from "@earendil-works/pi-durable"; export const extension = defineExtension({ name: "folder", tools: [${tool("folder_echo")}] });`);
  await write("package/package.json", JSON.stringify({ type: "module", pi: { extensions: ["./src/main.mjs"] } }));
  await write("package/src/main.mjs", `export default [{ name: "package", tools: [${tool("package_echo")}] }, { name: "extra" }];`);
  await write("package/index.ts", `throw new Error("The manifest must override index.ts");`);
  await write("folder/unused.ts", `throw new Error("Helpers must not be discovered");`);
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall("direct_echo", { text: "direct result" }, { id: "direct" }),
        fauxToolCall("folder_echo", { text: "folder result" }, { id: "folder" }),
        fauxToolCall("package_echo", { text: "package result" }, { id: "package" }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Done"),
  ]);
  const events = [];
  const activities = new Activities(
    (event) => events.push(event),
    () => assert.fail("unexpected overflow"),
  );
  const spec = { cwd, desired: "running" };
  const runtime = await Runtime.open(join(cwd, "session.sqlite"), spec, models, {
    activities,
  });
  try {
    const conversation = await runtime.create(spec, { model: "faux/faux-1" });
    const result = await runtime.send(conversation.id, "Use all three tools", {
      requestId: "extensions",
      wait: true,
    });
    assert.equal(result.settlement.status, "done");
    assert.deepEqual(
      events
        .filter((event) => event.type === "tool_result")
        .map((event) => event.text)
        .sort(),
      ["direct result", "folder result", "package result"],
    );
  } finally {
    await runtime.close();
  }
});

test("startup leaves out an extension that fails to import or export, and logs it with the entry-point path", async (t) => {
  for (const [name, source] of [
    ["import", 'import "./missing-helper.mjs"; export default { name: "bad" };'],
    ["export", "export default function () {};"],
  ]) {
    await t.test(name, async (t) => {
      const { cwd, write } = await project(t);
      const entry = await write("package/index.mjs", source);
      await write("good.mjs", 'export default { name: "good" };');
      const logged = [];
      const original = process.stderr.write;
      process.stderr.write = (chunk, ...rest) => {
        if (String(chunk).includes('"warning"')) logged.push(JSON.parse(String(chunk)).warning);
        else return original.call(process.stderr, chunk, ...rest);
        return true;
      };
      let runtime;
      try {
        const models = createModels();
        models.setProvider(fauxProvider().provider);
        runtime = await Runtime.open(join(cwd, "session.sqlite"), { cwd, desired: "running" }, models);
      } finally {
        process.stderr.write = original;
      }
      try {
        const created = await runtime.create({ cwd, desired: "running" }, { model: "faux/faux-1" });
        const agent = await (await runtime.conversation(created.id)).agent((await import("@earendil-works/chord/context")).BACKGROUND_CONTEXT);
        assert.ok(agent.extensions.some((extension) => extension.name === "good"));
        assert.ok(!agent.extensions.some((extension) => extension.name === "bad"));
        assert.equal(logged.length, 1);
        assert.equal(logged[0].code, "invalid_extension");
        assert.ok(logged[0].message.includes(entry));
        assert.equal(logged[0].harness, cwd);
      } finally {
        await runtime.close();
      }
    });
  }
});

test("read-only metadata opens do not discover or import extensions", async (t) => {
  const { cwd, write } = await project(t);
  const file = join(cwd, "session.sqlite");
  const spec = { cwd, desired: "running" };
  const models = createModels();
  const runtime = await Runtime.open(file, spec, models);
  await runtime.close();
  await write("broken/package.json", "{");
  const readOnly = await Runtime.open(file, spec, models, { readOnly: true });
  try {
    assert.deepEqual((await readOnly.list()).items, []);
  } finally {
    await readOnly.close();
  }
});
