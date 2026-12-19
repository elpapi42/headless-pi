import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { Server } from "../../packages/sdk/dist/daemon/server.js";
import { connect, THINKING_LEVELS } from "../../packages/sdk/dist/index.js";

const execute = promisify(execFile);
const cli = new URL("../../packages/cli/dist/main.js", import.meta.url).pathname;

test("a conversation carries a thinking level: set at creation or in place, sent with each request, inherited by forks", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "hpi-thinking-level-"));
  const previous = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = join(directory, "run");
  const project = join(directory, "project");
  await mkdir(project, { recursive: true });
  const models = createModels();
  const faux = fauxProvider({ models: [{ id: "one", reasoning: true }, { id: "two", reasoning: true }] });
  models.setProvider(faux.provider);
  /** The model and the level each request was sent with. */
  const seen = [];
  const answer = (reply) => (_context, options, _state, model) => {
    seen.push({ model: model.id, reasoning: options?.reasoning });
    return fauxAssistantMessage(reply);
  };
  const ask = async (client, harness, id) => {
    faux.setResponses([answer("ok")]);
    await client.send(harness, id, "Hello.", { wait: true });
    return seen.at(-1);
  };
  const run = (...args) => execute(process.execPath, [cli, ...args], { cwd: project, env: process.env, timeout: 10000 });
  let server;
  let client;
  try {
    server = await Server.open(join(directory, "state"), { models });
    client = await connect();
    const harness = await client.harnesses.start(project, { name: "worker" });
    assert.deepEqual([...THINKING_LEVELS], ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

    // Without the option nothing changes: no level in the summary, none sent.
    const plain = await client.conversations.create(harness.id, { model: "faux/one" });
    assert.equal(plain.thinkingLevel, undefined);
    assert.deepEqual(await ask(client, harness.id, plain.id), { model: "one", reasoning: undefined });

    // An unknown level is refused when creating, forking and configuring, and names the levels.
    const refused = (e) => e.code === "invalid_thinking_level" && /off, minimal, low, medium, high, xhigh, max/.test(e.message);
    await assert.rejects(client.conversations.create(harness.id, { model: "faux/one", thinkingLevel: "extreme" }), refused);
    await assert.rejects(client.conversations.create(harness.id, { fork: plain.id, thinkingLevel: "" }), refused);
    await assert.rejects(client.conversations.configure(harness.id, plain.id, { thinkingLevel: 3 }), refused);
    assert.equal((await client.conversations.list(harness.id)).items.length, 1, "a refused creation creates nothing");

    // At creation: the summary says it, and the first request carries it.
    const high = await client.conversations.create(harness.id, { model: "faux/one", thinkingLevel: "high" });
    assert.equal(high.thinkingLevel, "high");
    assert.equal(high.model, "faux/one");
    assert.deepEqual(await ask(client, harness.id, high.id), { model: "one", reasoning: "high" });

    // In place: same id, the model stays, and the next request uses the new level.
    const lowered = await client.conversations.configure(harness.id, high.id, { thinkingLevel: "low" });
    assert.deepEqual([lowered.id, lowered.model, lowered.thinkingLevel], [high.id, "faux/one", "low"]);
    assert.deepEqual(await ask(client, harness.id, high.id), { model: "one", reasoning: "low" });
    // A model change leaves the level, and a level change leaves the model.
    const moved = await client.conversations.configure(harness.id, high.id, { model: "faux/two" });
    assert.deepEqual([moved.model, moved.thinkingLevel], ["faux/two", "low"]);
    assert.deepEqual(await ask(client, harness.id, high.id), { model: "two", reasoning: "low" });
    // "off" is a level like the others: nothing is sent.
    assert.equal((await client.conversations.configure(harness.id, high.id, { thinkingLevel: "off" })).thinkingLevel, "off");
    assert.deepEqual(await ask(client, harness.id, high.id), { model: "two", reasoning: undefined });
    await client.conversations.configure(harness.id, high.id, { thinkingLevel: "medium" });
    assert.deepEqual(await ask(client, harness.id, high.id), { model: "two", reasoning: "medium" });

    // A fork keeps the level its parent had at the fork point, or takes its own.
    const fork = await client.conversations.create(harness.id, { fork: high.id });
    assert.deepEqual([fork.model, fork.thinkingLevel], ["faux/two", "medium"]);
    assert.deepEqual(await ask(client, harness.id, fork.id), { model: "two", reasoning: "medium" });
    const louder = await client.conversations.create(harness.id, { fork: high.id, thinkingLevel: "max" });
    assert.equal(louder.thinkingLevel, "max");
    assert.equal((await client.conversations.create(harness.id, { fork: plain.id })).thinkingLevel, undefined);

    // The level is part of a creation request: the same request finds its conversation, another level conflicts.
    const first = await client.conversations.create(harness.id, { model: "faux/one", thinkingLevel: "high", requestId: "r-1" });
    assert.equal((await client.conversations.create(harness.id, { model: "faux/one", thinkingLevel: "high", requestId: "r-1" })).id, first.id);
    await assert.rejects(client.conversations.create(harness.id, { model: "faux/one", thinkingLevel: "low", requestId: "r-1" }), (e) => e.code === "request_id_conflict");
    await assert.rejects(client.conversations.create(harness.id, { model: "faux/one", requestId: "r-1" }), (e) => e.code === "request_id_conflict");
    // A request made without a level still finds its conversation, as before the option existed.
    const old = await client.conversations.create(harness.id, { model: "faux/one", requestId: "r-2" });
    assert.equal((await client.conversations.create(harness.id, { model: "faux/one", requestId: "r-2" })).id, old.id);

    // The list shows each conversation's level.
    const listed = new Map((await client.conversations.list(harness.id)).items.map((item) => [item.id, item.thinkingLevel]));
    assert.equal(listed.get(plain.id), undefined);
    assert.equal(listed.get(high.id), "medium");
    assert.equal(listed.get(louder.id), "max");

    // The CLI: --thinking on create and configure, the level in the output and in the list.
    const made = JSON.parse((await run("conversation", "create", "--model", "faux/one", "--thinking", "xhigh", "--json")).stdout);
    assert.equal(made.thinkingLevel, "xhigh");
    assert.match((await run("conversation", "create", "--model", "faux/one", "--thinking", "low")).stdout, /Model: faux\/one\nThinking: low\n/);
    assert.doesNotMatch((await run("conversation", "create", "--model", "faux/one")).stdout, /Thinking/);
    const configured = await run("conversation", "configure", "-c", String(made.id), "--thinking", "high");
    assert.match(configured.stdout, /Model: faux\/one \(unchanged\)\.\nThinking: high\.\n/);
    assert.deepEqual(await ask(client, harness.id, made.id), { model: "one", reasoning: "high" });
    const untouched = await run("conversation", "configure", "-c", String(made.id));
    assert.match(untouched.stdout, /Thinking: high \(unchanged\)\./);
    assert.match((await run("conversation", "configure", "-c", String(plain.id))).stdout, /Thinking: not set \(unchanged\)\./);
    const table = (await run("conversation", "list")).stdout;
    assert.match(table, /ID\s+MODEL\s+THINKING\s+FORKED FROM\s+OWNED BY/);
    assert.match(table, new RegExp(`^${made.id}\\s+faux/one\\s+high\\s`, "m"));
    assert.match(table, new RegExp(`^${plain.id}\\s+faux/one\\s+-\\s`, "m"));
    await assert.rejects(run("conversation", "create", "--model", "faux/one", "--thinking", "extreme"), (e) => /Expected one of: off, minimal, low, medium, high, xhigh, max\./.test(e.stderr));
    await assert.rejects(run("conversation", "configure", "-c", String(made.id), "--thinking", "extreme"), (e) => /Expected one of/.test(e.stderr));
  } finally {
    await client?.close();
    await server?.close();
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
