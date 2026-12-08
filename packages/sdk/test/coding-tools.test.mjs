import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Runtime } from "../dist/daemon/harness.js";

/**
 * A workspace whose local `probe` tool calls a tool as a nested call, as a code mode script does, and keeps what a
 * program gets: `globalThis.probes`.
 */
async function workspace(t, config) {
  const cwd = await mkdtemp(join(tmpdir(), "hpi-coding-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, ".hpi", "extensions"), { recursive: true });
  if (config) await writeFile(join(cwd, ".hpi", "config.json"), JSON.stringify(config));
  await writeFile(join(cwd, ".hpi", "extensions", "probe.mjs"), `
    export default { name: "probe", tools: [{ name: "probe", description: "probe",
      parameters: { type: "object", properties: { id: { type: "number" }, tool: { type: "string" }, args: { type: "object" } } },
      async execute({ id, tool, args }, api, context) {
        const result = await api.executeTool(tool, args, context);
        (globalThis.probes ??= [])[id] = ({ isError: result.isError, value: result.structuredOutput,
          errors: (result.diagnostics ?? []).filter((d) => d.severity === "error").map((d) => d.message) });
        return { output: [{ type: "text", text: "probed" }] };
      } }] };
  `);
  return cwd;
}

/** Runs one model turn that calls each of `calls` ([name, args]); returns the tool results the model then sees. */
async function turn(t, cwd, calls) {
  globalThis.probes = [];
  let probe = 0;
  calls = calls.map(([name, args]) => [name, name === "probe" ? { id: probe++, ...args } : args]);
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  let seen;
  faux.setResponses([
    fauxAssistantMessage(calls.map(([name, args], i) => fauxToolCall(name, args, { id: `call-${i}` })), { stopReason: "toolUse" }),
    (ctx) => { seen = ctx.messages.filter((m) => m.role === "toolResult"); return fauxAssistantMessage("done"); },
  ]);
  const spec = { cwd, desired: "running" };
  const runtime = await Runtime.open(join(cwd, "session.sqlite"), spec, models);
  t.after(() => runtime.close());
  const conversation = await runtime.create(spec, { model: "faux/faux-1" });
  await runtime.send(conversation.id, "go", { requestId: `r${Math.random()}`, wait: true });
  const text = (result) => result.content.filter((c) => c.type === "text").map((c) => c.text).join("");
  return { model: seen.map((result) => ({ isError: result.isError, text: text(result) })), scripts: globalThis.probes };
}

const lines = (n, width = 0) => Array.from({ length: n }, (_, i) => `line ${i + 1}${"x".repeat(width)}`).join("\n") + "\n";

test("read: the model gets upstream's page, a script gets the whole file", async (t) => {
  const cwd = await workspace(t);
  const big = lines(3000);
  await writeFile(join(cwd, "big.txt"), big);
  const wide = lines(600, 200); // cut by bytes, not lines
  await writeFile(join(cwd, "wide.txt"), wide);
  const crlf = "﻿first\r\n" + lines(2500).replaceAll("\n", "\r\n");
  await writeFile(join(cwd, "crlf.txt"), crlf);
  const { model, scripts } = await turn(t, cwd, [
    ["read", { path: "big.txt" }],
    ["probe", { tool: "read", args: { path: "big.txt" } }],
    ["probe", { tool: "read", args: { path: "wide.txt" } }],
    ["probe", { tool: "read", args: { path: "crlf.txt" } }],
    ["probe", { tool: "read", args: { path: "big.txt", offset: 10, limit: 3 } }],
    ["probe", { tool: "read", args: { path: "big.txt", offset: 2001 } }],
  ]);
  assert.equal(model[0].isError, false);
  assert.match(model[0].text, /^line 1\n/);
  assert.match(model[0].text, /line 2000<harness>\n\[info\] Showing lines 1-2000 of 3001\. Use offset=2001 to continue\.\n<\/harness>$/);
  assert.ok(!model[0].text.includes("line 2001"));
  assert.deepEqual(scripts.map((s) => s.isError), [false, false, false, false, false]);
  assert.equal(scripts[0].value, big);
  assert.equal(scripts[1].value, wide);
  assert.equal(scripts[2].value, crlf.slice(1));
  assert.equal(scripts[3].value, "line 10\nline 11\nline 12");
  assert.equal(scripts[4].value, big.split("\n").slice(2000).join("\n"));
});

test("read: past maxScriptRead a script's call fails with the sizes, while the model still gets the page", async (t) => {
  const cwd = await workspace(t, { "coding-tools": { maxScriptRead: 51200 } });
  const big = lines(9000);
  await writeFile(join(cwd, "big.txt"), big);
  const small = lines(100);
  await writeFile(join(cwd, "small.txt"), small);
  const { model, scripts } = await turn(t, cwd, [
    ["read", { path: "big.txt" }],
    ["probe", { tool: "read", args: { path: "big.txt" } }],
    ["probe", { tool: "read", args: { path: "small.txt" } }],
    ["probe", { tool: "read", args: { path: "big.txt", offset: 8000 } }],
  ]);
  assert.equal(model[0].isError, false);
  assert.match(model[0].text, /Showing lines 1-/);
  assert.equal(scripts[0].isError, true);
  assert.equal(scripts[0].value, undefined);
  assert.deepEqual(scripts[0].errors, [`big.txt is ${Math.ceil(Buffer.byteLength(big) / 1024)} KB, more than the 50 KB read gives a script at once. Read it in parts with offset and limit.`]);
  assert.equal(scripts[1].value, small);
  assert.equal(scripts[2].isError, false);
  assert.match(scripts[2].value, /^line 8000\n/);
});

test("read: a line longer than a page is still given whole to a script", async (t) => {
  const cwd = await workspace(t);
  const long = "a".repeat(80 * 1024);
  const first = `${long}\nshort\n`;
  const later = `${lines(10)}${long}\nend`;
  await writeFile(join(cwd, "first.txt"), first);
  await writeFile(join(cwd, "later.txt"), later);
  const { model, scripts } = await turn(t, cwd, [
    ["read", { path: "first.txt" }],
    ["probe", { tool: "read", args: { path: "first.txt" } }],
    ["probe", { tool: "read", args: { path: "later.txt" } }],
  ]);
  assert.ok(model[0].text.length < long.length);
  assert.equal(scripts[0].value, first);
  assert.equal(scripts[1].value, later);
});

/** A PNG of `width` x `height` gray pixels. */
function png(width, height) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (bytes) => { let c = 0xffffffff; for (const b of bytes) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 0;
  const rows = Buffer.alloc((width + 1) * height, 0x80);
  for (let y = 0; y < height; y++) rows[y * (width + 1)] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

/** A 24-bit BMP of `width` x `height`. */
function bmp(width, height) {
  const row = Math.ceil((width * 3) / 4) * 4;
  const data = Buffer.alloc(54 + row * height);
  data.fill(0x40, 54);
  data.write("BM", 0); data.writeUInt32LE(data.length, 2); data.writeUInt32LE(54, 10); data.writeUInt32LE(40, 14);
  data.writeInt32LE(width, 18); data.writeInt32LE(height, 22); data.writeUInt16LE(1, 26); data.writeUInt16LE(24, 28);
  data.writeUInt32LE(row * height, 34);
  return data;
}

test("read prepares images with pi-images: BMP becomes PNG, an oversized image shrinks", async (t) => {
  const cwd = await workspace(t);
  await writeFile(join(cwd, "small.bmp"), bmp(4, 3));
  await writeFile(join(cwd, "huge.png"), png(3000, 20));
  const { scripts } = await turn(t, cwd, [
    ["probe", { tool: "read", args: { path: "small.bmp" } }],
    ["probe", { tool: "read", args: { path: "huge.png" } }],
  ]);
  assert.equal(scripts[0].isError, false);
  assert.equal(scripts[0].value.type, "image");
  assert.equal(scripts[0].value.mimeType, "image/png");
  assert.equal(scripts[1].isError, false);
  const shrunk = Buffer.from(scripts[1].value.data, "base64");
  assert.ok(shrunk.readUInt32BE(16) <= 2000, `width ${shrunk.readUInt32BE(16)}`);
});

test("coding-tools brings upstream's tools, works in the workspace, and follows callers", async (t) => {
  const cwd = await workspace(t);
  await writeFile(join(cwd, "note.txt"), "hello world\n");
  const { model } = await turn(t, cwd, [
    ["edit", { path: "note.txt", edits: [{ oldText: "world", newText: "there" }] }],
    ["write", { path: "new.txt", content: "fresh\n" }],
    ["bash", { command: "pwd && cat note.txt new.txt" }],
  ]);
  assert.deepEqual(model.map((m) => m.isError), [false, false, false]);
  assert.equal(await readFile(join(cwd, "note.txt"), "utf8"), "hello there\n");
  assert.match(model[2].text, new RegExp(`${cwd}\\nhello there\\nfresh`));

  const open = async (config) => {
    if (config) await writeFile(join(cwd, ".hpi", "config.json"), JSON.stringify(config));
    const models = createModels();
    models.setProvider(fauxProvider().provider);
    const spec = { cwd, desired: "running" };
    const runtime = await Runtime.open(join(cwd, "session.sqlite"), spec, models);
    t.after(() => runtime.close());
    const created = await runtime.create(spec, { model: "faux/faux-1" });
    return (await runtime.conversation(created.id)).agent(context);
  };
  const names = (tools) => tools.map((tool) => tool.name).filter((name) => name !== "probe" && !name.startsWith("codemode") && !name.startsWith("pi.codemode."));
  let agent = await open();
  assert.deepEqual(new Set(names(agent.tools)), new Set(["read", "write", "edit", "bash"]));
  assert.match(agent.tools.find((tool) => tool.name === "read").description, /Scripts receive the whole file, up to 1 MB\.$/);
  agent = await open({ "coding-tools": { callers: ["tools"], maxScriptRead: 5 * 1024 * 1024 } });
  assert.deepEqual(names(agent.tools), []);
  assert.deepEqual(new Set(names(agent.callable)), new Set(["read", "write", "edit", "bash"]));
  assert.match(agent.callable.find((tool) => tool.name === "read").description, /up to 5 MB\.$/);
  for (const bad of [{ maxScriptRead: 1000 }, { maxScriptRead: "1MB" }, { callers: [] }]) {
    await writeFile(join(cwd, ".hpi", "config.json"), JSON.stringify({ "coding-tools": bad }));
    const models = createModels();
    await assert.rejects(Runtime.open(join(cwd, "session.sqlite"), { cwd, desired: "running" }, models),
      (error) => error.code === "invalid_config" && error.message.includes("coding-tools."));
  }
});

test("a local extension named coding-tools replaces the built-in one", async (t) => {
  const cwd = await workspace(t);
  await writeFile(join(cwd, ".hpi", "extensions", "coding.mjs"), `export default { name: "coding-tools" };`);
  const models = createModels();
  models.setProvider(fauxProvider().provider);
  const spec = { cwd, desired: "running" };
  const runtime = await Runtime.open(join(cwd, "session.sqlite"), spec, models);
  t.after(() => runtime.close());
  const created = await runtime.create(spec, { model: "faux/faux-1" });
  const agent = await (await runtime.conversation(created.id)).agent(context);
  assert.deepEqual(agent.tools.map((tool) => tool.name), ["codemode", "probe"]);
});
