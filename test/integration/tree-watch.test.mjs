import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { connect } from "../../packages/sdk/dist/index.js";
import { Server } from "../../packages/sdk/dist/daemon/server.js";

const execute = promisify(execFile);
const cli = new URL("../../packages/cli/dist/main.js", import.meta.url).pathname;

async function replay(client, harness, options = {}) {
  const stream = await client.watch(harness, { from: "start", follow: false, ...options });
  const result = [];
  for await (const item of stream) result.push(item);
  return result;
}

test("tree watch discovers live descendants, preserves ownership and source IDs, and resumes after restart", { timeout: 30000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "pid-tree-watch-"));
  const previous = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = join(directory, "run");
  const project = join(directory, "project");
  const extensions = join(project, ".pid", "extensions");
  await mkdir(extensions, { recursive: true });
  const extension = join(extensions, "owner.mjs");
  await writeFile(extension, `
    import { defineTask } from "@earendil-works/pi-durable";
    export const Owner = defineTask({
      name: "test.owner", version: 1, initial: () => ({phase: "finish"}),
      phases: {finish: (_task, runtime, context) => runtime.commit(() => ({status: "terminal", outcome: {status: "completed", result: null}}), context)},
      abort: (_task, runtime, context) => runtime.commit(() => ({status: "terminal", outcome: {status: "aborted"}}), context),
    });
    export default {name: "owner", tasks: [Owner]};
  `);
  const models = createModels();
  const faux = fauxProvider();
  models.setProvider(faux.provider);
  const stateDir = join(directory, "state");
  let server, client, live;
  try {
    server = await Server.open(stateDir, { models });
    client = await connect();
    const harness = await client.harnesses.start(project);
    const runtime = server.reconciler.runtime(harness.id);
    const { Owner } = await import(pathToFileURL(extension).href);
    const append = (id, texts) => runtime.native.commit((tx) => tx.appendEntry(id, {
      kind: "test", model: [{ role: "assistant", content: texts.map((text) => ({type: "text", text})), timestamp: 0 }],
    }), context);
    const owned = async (parent, fork) => {
      const result = await runtime.native.commit(async (tx) => {
        const taskId = await tx.createTask(Owner, {}, {
          ownership: {kind: "conversation"}, conversationId: parent, background: true,
        });
        const ownership = {kind: "task", taskId};
        const conversation = fork
          ? await tx.forkConversation(fork.conversationId, fork.at, {ownership})
          : await tx.createConversation({ownership});
        return {id: conversation.id, taskId};
      }, context);
      const outcome = await runtime.native.waitForTask(result.taskId, context);
      assert.equal(outcome.state.status, "terminal");
      return result;
    };

    const outside = await client.conversations.create(harness.id, {model: "faux/faux-1"});
    const seed = await append(outside.id, ["outside ancestor"]);
    const root = await client.conversations.create(harness.id, {fork: outside.id, at: seed.id});
    await append(root.id, ["root part one", "root part two"]);
    const child = await owned(root.id);
    const grandchild = await owned(child.id);
    const ownedFork = await owned(root.id, {conversationId: outside.id, at: seed.id});
    const unrelatedFork = await client.conversations.create(harness.id, {fork: root.id});
    const unrelatedChild = await owned(outside.id);
    await append(child.id, ["child"]);
    await append(grandchild.id, ["grandchild"]);
    await append(ownedFork.id, ["owned fork"]);
    await append(unrelatedFork.id, ["unrelated fork"]);
    await append(unrelatedChild.id, ["unrelated child"]);

    const summaries = (await client.conversations.list(harness.id)).items;
    assert.deepEqual(summaries.find((item) => item.id === child.id).owner, {conversationId: root.id, taskId: child.taskId});
    assert.deepEqual(summaries.find((item) => item.id === grandchild.id).owner, {conversationId: child.id, taskId: grandchild.taskId});
    assert.equal(summaries.find((item) => item.id === root.id).owner, undefined);
    const forkSummary = summaries.find((item) => item.id === ownedFork.id);
    assert.equal(forkSummary.parent.conversationId, outside.id);
    assert.equal(forkSummary.owner.conversationId, root.id);

    const scope = {conversationId: root.id, tree: true};
    const initial = await replay(client, harness.id, scope);
    assert.deepEqual(initial.map((item) => item.text), ["root part one", "root part two", "child", "grandchild", "owned fork"]);
    assert.deepEqual(initial.map((item) => item.conversationId), [root.id, root.id, child.id, grandchild.id, ownedFork.id]);
    const plain = await replay(client, harness.id, {conversationId: root.id});
    assert.deepEqual(plain.map((item) => item.text), ["outside ancestor", "root part one", "root part two"]);
    assert.ok(plain.every((item) => item.conversationId === root.id));
    assert.deepEqual(await replay(client, harness.id, {...scope, from: initial[0].cursor}), initial.slice(1));
    assert.deepEqual((await replay(client, harness.id, {conversationId: child.id, tree: true})).map((item) => item.text), ["child", "grandchild"]);
    assert.deepEqual(await replay(client, harness.id, {...scope, from: "now"}), []);
    for (const [options, code] of [
      [{tree: true}, "invalid_request"],
      [{...scope, conversationId: 999999}, "conversation_not_found"],
      [{...scope, tree: "true"}, "invalid_request"],
      [{...scope, tree: null}, "invalid_request"],
      [{...scope, from: plain[0].cursor}, "invalid_cursor"],
      [{conversationId: root.id, from: initial[0].cursor}, "invalid_cursor"],
      [{...scope, conversationId: child.id, from: initial[0].cursor}, "invalid_cursor"],
    ]) {
      await assert.rejects(client.watch(harness.id, {...options, follow: false}), {code});
    }

    const frozen = await client.watch(harness.id, {...scope, from: "start", follow: false});
    const late = await owned(root.id);
    await append(late.id, ["after snapshot"]);
    const frozenItems = [];
    for await (const item of frozen) frozenItems.push(item);
    assert.deepEqual(frozenItems, initial);

    live = await client.watch(harness.id, scope);
    const newest = await owned(late.id);
    const messages = Array.from({length: 70}, (_, index) => `live ${index}`);
    await append(newest.id, messages);
    await append(outside.id, ["unrelated live activity"]);
    const iterator = live[Symbol.asyncIterator]();
    const received = [];
    for (const _ of messages) received.push((await iterator.next()).value);
    assert.deepEqual(received.map((item) => item.text), messages);
    assert.ok(received.every((item) => item.conversationId === newest.id));
    await live.close();
    live = undefined;
    const everything = await replay(client, harness.id, scope);
    assert.deepEqual(everything.slice(-messages.length), received);
    assert.equal(new Set(everything.map((item) => item.cursor)).size, everything.length);
    assert.deepEqual(await replay(client, harness.id, {...scope, from: received[32].cursor}), received.slice(33));

    const joined = await client.watch(harness.id, {...scope, from: "start"});
    live = joined;
    const replaying = joined[Symbol.asyncIterator]();
    const joinedItems = [(await replaying.next()).value];
    const duringReplay = await owned(newest.id);
    await append(duringReplay.id, ["child created during replay"]);
    for (let index = 1; index < everything.length + 1; index++)
      joinedItems.push((await replaying.next()).value);
    assert.deepEqual(joinedItems.slice(0, -1), everything);
    assert.equal(joinedItems.at(-1).text, "child created during replay");
    assert.equal(joinedItems.at(-1).conversationId, duringReplay.id);
    await joined.close();
    live = undefined;
    everything.push(joinedItems.at(-1));

    await client.harnesses.stop(harness.id);
    await writeFile(join(extensions, "broken.mjs"), "throw new Error('metadata must not load extensions')");
    assert.deepEqual(await replay(client, harness.id, scope), everything);
    assert.deepEqual((await client.conversations.list(harness.id)).items.find((item) => item.id === child.id).owner,
      {conversationId: root.id, taskId: child.taskId});
    const args = [cli, "watch", "-h", harness.id, "-c", String(root.id), "--tree", "--from", "start", "--no-follow"];
    const json = await execute(process.execPath, [...args, "--json"], {env: process.env});
    assert.deepEqual(json.stdout.trim().split("\n").map(JSON.parse), everything);
    assert.equal(json.stderr, "");
    const human = await execute(process.execPath, args, {env: process.env});
    assert.match(human.stderr, /ownership tree/);
    assert.ok(human.stdout.includes(`[conversation ${newest.id}]`));
    assert.ok(!human.stdout.includes("unrelated live activity"));
    const metadata = await execute(process.execPath, [cli, "conversation", "list", "-h", harness.id], {env: process.env});
    assert.match(metadata.stdout, /OWNED BY/);

    await client.close();
    client = undefined;
    await server.close();
    server = await Server.open(stateDir, {models});
    client = await connect();
    assert.deepEqual(await replay(client, harness.id, {...scope, from: initial[1].cursor}), everything.slice(2));
    assert.equal(faux.state.callCount, 0, "metadata and replay never execute the model");
    assert.equal(client.streams.size, 0);
  } finally {
    await live?.close();
    await client?.close();
    await server?.close();
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previous;
    await rm(directory, {recursive: true, force: true});
  }
});
