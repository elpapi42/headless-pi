import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { defineDocFamily } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { Server } from "../../packages/sdk/dist/daemon/server.js";
import { connect } from "../../packages/sdk/dist/index.js";

async function eventually(predicate, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail("Condition did not become true");
}

test("creation receipts survive lost replies, concurrent clients, and daemon restart", { timeout: 30000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "hpi-create-request-"));
  const previous = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = join(dir, "run");
  const models = createModels(); models.setProvider(fauxProvider().provider);
  await mkdir(join(dir, "project"));
  let server, a, b;
  try {
    server = await Server.open(join(dir, "state"), { models });
    a = await connect(); b = await connect();
    const h = await a.harnesses.start(join(dir, "project"));
    const options = { model: "faux/faux-1", requestId: "linear:issue-1" };
    const [one, two] = await Promise.all([a.conversations.create(h.id, options), b.conversations.create(h.id, options)]);
    assert.equal(one.id, two.id);
    await assert.rejects(a.conversations.create(h.id, { ...options, model: "faux/other" }), e => e.code === "request_id_conflict");
    await assert.rejects(a.conversations.create(h.id, { ...options, extensions: null }), e => e.code === "invalid_request");
    const runtime = server.reconciler.runtime(h.id);
    const summary = runtime.summary.bind(runtime);
    let fail = true;
    runtime.summary = async id => { if (fail) { fail = false; throw new Error("lost creation response"); } return summary(id); };
    await assert.rejects(a.conversations.create(h.id, { ...options, requestId: "lost" }));
    const recovered = await a.conversations.create(h.id, { ...options, requestId: "lost" });
    assert.equal((await a.conversations.list(h.id)).items.length, 2);
    await a.close(); await b.close(); await server.close();
    server = await Server.open(join(dir, "state"), { models }); a = await connect();
    // The restarted daemon starts the harness in the background; a request before then is refused as not ready.
    await eventually(async () => (await a.harnesses.list())[0].actual === "running");
    assert.equal((await a.conversations.create(h.id, options)).id, one.id);
    assert.equal((await a.conversations.create(h.id, { ...options, requestId: "lost" })).id, recovered.id);
    assert.equal((await a.conversations.list(h.id)).items.length, 2);
    // A receipt saved under the kind used before the rename from PID still identifies its conversation.
    const legacy = defineDocFamily({ kind: "pid.conversation.create", scope: "session", version: 1, family: true,
      initial: () => ({ fingerprint: "", conversationId: 0 }), checkpointWhen: () => true });
    const key = createHash("sha256").update("old").digest("hex");
    await server.reconciler.runtime(h.id).native.commit(async tx => {
      const receipt = await tx.doc(legacy, key, null); receipt.fingerprint = "before the rename"; receipt.conversationId = one.id;
    }, BACKGROUND_CONTEXT);
    await assert.rejects(a.conversations.create(h.id, { ...options, requestId: "old" }), e => e.code === "request_id_conflict");
    assert.equal((await a.conversations.list(h.id)).items.length, 2);
    const unkeyed = await a.conversations.create(h.id, { model: "faux/faux-1" });
    assert.notEqual(unkeyed.id, one.id);
  } finally {
    await a?.close(); await b?.close(); await server?.close();
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
