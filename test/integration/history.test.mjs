import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  createModels,
  fauxProvider,
  fauxAssistantMessage,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { connect } from "../../packages/sdk/dist/index.js";
import { Server } from "../../packages/sdk/dist/daemon/server.js";
const execute = promisify(execFile);
const cli = new URL("../../packages/cli/dist/main.js", import.meta.url)
  .pathname;
async function all(client, harness, options = {}) {
  const stream = await client.watch(harness, {
    from: "start",
    follow: false,
    ...options,
  });
  const items = [];
  for await (const item of stream) items.push(item);
  return items;
}
async function eventually(predicate) {
  for (let i = 0; i < 500; i++) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("Condition did not become true");
}
test(
  "watch replays and resumes exact committed activity, snapshots, forks, stopped history, restart, and destroy",
  { timeout: 30000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "pid-history-"));
    const previous = process.env.XDG_RUNTIME_DIR;
    process.env.XDG_RUNTIME_DIR = join(directory, "run");
    const project = join(directory, "project");
    await mkdir(join(project, ".pid", "extensions"), { recursive: true });
    await writeFile(
      join(project, ".pid", "extensions", "nested.mjs"),
      `export default {name:"nested",tools:[
  {name:"outer",description:"Nested",parameters:{type:"object"},execute:async(args,api,context)=>{await api.executeTool("inner",{},context,{key:"inner"});return {output:[{type:"text",text:"outer result"}]}}},
  {name:"inner",description:"Image",parameters:{type:"object"},callers:["tools"],execute:async()=>({output:[{type:"image",mimeType:"image/png",data:"aW1hZ2U="},{type:"text",text:"nested result"}]})}
  ]};`,
    );
    const models = createModels();
    const faux = fauxProvider();
    models.setProvider(faux.provider);
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxThinking("reasoning"),
          { type: "text", text: "working" },
          fauxToolCall("outer", {}, { id: "outer-call" }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("done"),
    ]);
    const stateDir = join(directory, "state");
    let server, client, live;
    try {
      server = await Server.open(stateDir, { models });
      client = await connect();
      const harness = await client.harnesses.start(project, {
        name: "history",
      });
      const conversation = await client.conversations.create(harness.id, {
        model: "faux/faux-1",
      });
      live = await client.watch(harness.id);
      const events = [];
      const reading = (async () => {
        for await (const event of live) events.push(event);
      })();
      await client.send(harness.id, conversation.id, "hello", { wait: true });
      await eventually(() => events.at(-1)?.text === "done");
      await live.close();
      await reading;
      const replay = await all(client, harness.id);
      assert.deepEqual(
        replay,
        events,
        "live and historical activity, ordering, and cursors match",
      );
      assert.equal(new Set(replay.map((e) => e.cursor)).size, replay.length);
      const call = replay.find((e) => e.parentCallId);
      assert.equal(call.callId, "outer-call/inner");
      assert.equal(call.entryId, undefined);
      assert.equal(
        replay.find(
          (e) => e.type === "tool_result" && e.callId === "outer-call",
        ).entryId > 0,
        true,
      );
      const thinking = replay.find((e) => e.type === "thinking");
      assert.equal(
        replay[replay.indexOf(thinking) + 1].entryId,
        thinking.entryId,
      );
      assert.deepEqual(
        await all(client, harness.id, { from: thinking.cursor }),
        replay.slice(replay.indexOf(thinking) + 1),
      );
      assert.deepEqual(await all(client, harness.id, { from: "now" }), []);
      assert.equal(
        client.streams.size,
        0,
        "finite reads release SDK subscriptions",
      );
      const filtered = await all(client, harness.id, {
        conversationId: conversation.id,
      });
      await assert.rejects(
        client.watch(harness.id, {
          from: filtered[0].cursor,
          follow: false,
        }),
        (e) => e.code === "invalid_cursor",
      );
      await assert.rejects(
        client.watch(harness.id, { from: "invalid", follow: false }),
        (e) => e.code === "invalid_cursor",
      );
      for (const from of [null,1,{after:replay[0].cursor},["start"],{}])
        await assert.rejects(client.watch(harness.id,{from,follow:false}),error=>error.code==="invalid_request");
      const snapshot = await client.watch(harness.id, {
        from: "start",
        follow: false,
      });
      const runtime = server.reconciler.runtime(harness.id);
      const fork = await client.conversations.create(harness.id, {
        fork: conversation.id,
      });
      await runtime.native.commit(async (tx) => {
        await tx.appendEntry(conversation.id, {
          kind: "test",
          model: [{ role: "user", content: "parent after fork", timestamp: 0 }],
        });
        await tx.appendEntry(fork.id, {
          kind: "test",
          model: [{ role: "user", content: "fork own", timestamp: 0 }],
        });
      }, context);
      const frozen = [];
      for await (const item of snapshot) frozen.push(item);
      assert.deepEqual(
        frozen,
        replay,
        "finite replay stops at attachment boundary",
      );
      const forkReplay = await all(client, harness.id, {
        conversationId: fork.id,
      });
      assert.ok(forkReplay.every((e) => e.conversationId === fork.id));
      assert.ok(forkReplay.some((e) => e.text === "hello"));
      assert.equal(forkReplay.at(-1).text, "fork own");
      assert.ok(
        !forkReplay.some(
          (e) => e.text === "parent after fork" || e.callId === call.callId,
        ),
        "fork inherits transcript, not parent operational extras or later entries",
      );
      const combined = await all(client, harness.id);
      assert.equal(
        combined.filter((e) => e.text === "hello").length,
        1,
        "harness view does not duplicate inherited entries",
      );
      const joined = await client.watch(harness.id, { from: "start" });
      const iterator = joined[Symbol.asyncIterator]();
      const received = [];
      for (let i = 0; i < combined.length; i++)
        received.push((await iterator.next()).value);
      await runtime.native.commit(
        (tx) =>
          tx.appendEntry(conversation.id, {
            kind: "test",
            model: [{ role: "user", content: "after replay", timestamp: 0 }],
          }),
        context,
      );
      received.push((await iterator.next()).value);
      assert.equal(received.at(-1).text, "after replay");
      assert.equal(
        new Set(received.map((e) => e.cursor)).size,
        received.length,
      );
      await joined.close();
      await client.harnesses.stop(harness.id);
      // A broken extension proves history reads do not import or run project extensions.
      await writeFile(
        join(project, ".pid", "extensions", "broken.mjs"),
        "throw new Error('must not load')",
      );
      const stopped = await all(client, harness.id);
      assert.equal(stopped.at(-1).text, "after replay");
      assert.equal(faux.state.callCount, 2);
      const listed = await execute(
        process.execPath,
        [
          cli,
          "watch",
          "-h",
          harness.id,
          "--from",
          "start",
          "--no-follow",
          "--json",
        ],
        { cwd: directory, env: process.env },
      );
      assert.deepEqual(
        listed.stdout.trim().split("\n").map(JSON.parse),
        stopped,
      );
      assert.equal(listed.stderr, "");
      const resumed = await execute(
        process.execPath,
        [
          cli,
          "watch",
          "-h",
          harness.id,
          "--from",
          stopped.at(-2).cursor,
          "--no-follow",
          "--json",
        ],
        { env: process.env },
      );
      assert.deepEqual(
        resumed.stdout.trim().split("\n").map(JSON.parse),
        stopped.slice(-1),
      );
      await assert.rejects(
        execute(
          process.execPath,
          [
            cli,
            "watch",
            "-h",
            harness.id,
            "--from",
            "start",
            "--after",
            stopped[0].cursor,
            "--no-follow",
            "--json",
          ],
          { env: process.env },
        ),
      );
      await client.close();
      client = undefined;
      await server.close();
      server = undefined;
      server = await Server.open(stateDir, { models });
      client = await connect();
      assert.deepEqual(
        await all(client, harness.id),
        stopped,
        "cursors and supplemental payloads survive daemon restart",
      );
      const token = stopped[0].cursor;
      await client.harnesses.destroy(harness.id);
      assert.equal(server.store.history.meta(harness.id).high, 0);
      assert.throws(
        () => server.store.history.decode(harness.id, undefined, token),
        (e) => e.code === "invalid_cursor",
      );
      assert.deepEqual(
        [
          ...server.store.history.scan(
            harness.id,
            undefined,
            [0, 0, -1],
            Number.MAX_SAFE_INTEGER - 1,
          ),
        ],
        [],
      );
    } finally {
      await live?.close();
      await client?.close();
      await server?.close();
      if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = previous;
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  "standalone generation failures persist without watchers and unrelated commits do not duplicate errors",
  { timeout: 10000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "pid-history-errors-"));
    const previous = process.env.XDG_RUNTIME_DIR;
    process.env.XDG_RUNTIME_DIR = join(directory, "run");
    const project = join(directory, "project");
    await mkdir(project);
    const models = createModels();
    const faux = fauxProvider();
    models.setProvider(faux.provider);
    faux.setResponses([
      () => {
        throw new Error("deterministic generation failure");
      },
    ]);
    let server, client;
    try {
      server = await Server.open(join(directory, "state"), { models });
      client = await connect();
      const harness = await client.harnesses.start(project);
      const conversation = await client.conversations.create(harness.id, {
        model: "faux/faux-1",
      });
      await client.send(harness.id, conversation.id, "fail", { wait: true });
      const initial = await all(client, harness.id);
      assert.equal(initial.filter((e) => e.type === "error").length, 1);
      const runtime = server.reconciler.runtime(harness.id);
      await runtime.native.commit(
        (tx) =>
          tx.appendEntry(conversation.id, {
            kind: "test",
            model: [{ role: "user", content: "unrelated", timestamp: 0 }],
          }),
        context,
      );
      const after = await all(client, harness.id);
      assert.equal(after.filter((e) => e.type === "error").length, 1);
      assert.deepEqual(after.slice(0, initial.length), initial);
      await client.harnesses.stop(harness.id);
      assert.deepEqual(await all(client, harness.id), after);
    } finally {
      await client?.close();
      await server?.close();
      if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = previous;
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  "concurrent watch admission respects limits, lifecycle races reject following stopped harnesses, and destroy ends snapshots",
  { timeout: 10000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "pid-watch-admission-"));
    const previous = process.env.XDG_RUNTIME_DIR;
    process.env.XDG_RUNTIME_DIR = join(directory, "run");
    const project = join(directory, "project");
    await mkdir(project);
    let server, client, release;
    try {
      server = await Server.open(join(directory, "state"), {
        models: createModels(),
      });
      client = await connect();
      const harness = await client.harnesses.start(project);
      for (let i = 0; i < 127; i++) await client.watch(harness.id);
      const admission = await Promise.allSettled([
        client.watch(harness.id),
        client.watch(harness.id),
      ]);
      assert.equal(admission.filter((r) => r.status === "fulfilled").length, 1);
      assert.equal(
        admission.find((r) => r.status === "rejected").reason.code,
        "subscription_limit",
      );
      for (const stream of [...client.streams.values()]) await stream.close();
      const original = server.reconciler.read.bind(server.reconciler);
      let entered;
      const started = new Promise((resolve) => (entered = resolve));
      const gate = new Promise((resolve) => (release = resolve));
      server.reconciler.read = async (...args) => {
        entered();
        await gate;
        return original(...args);
      };
      const watching = client.watch(harness.id);
      const rejected = assert.rejects(
        watching,
        (e) => e.code === "harness_stopped",
      );
      await started;
      await client.harnesses.stop(harness.id);
      release();
      await rejected;
      server.reconciler.read = original;
      const finite = await client.watch(harness.id, {
        from: "start",
        follow: false,
      });
      await client.harnesses.destroy(harness.id);
      await assert.rejects(
        finite[Symbol.asyncIterator]().next(),
        (e) => e.code === "harness_destroyed",
      );
    } finally {
      release?.();
      await client?.close();
      await server?.close();
      if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = previous;
      await rm(directory, { recursive: true, force: true });
    }
  },
);
