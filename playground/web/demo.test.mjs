import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { connect } from "@elpapi42/headless-pi-sdk";

test("isolated demo supports tools and compaction and removes its data on repeated shutdown signals", { timeout: 15000 }, async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./demo.mjs", import.meta.url))], {
    env: { ...process.env, PORT: "0" }, stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  let output = "";
  let errors = "";
  let directory;
  let client;
  const previous = process.env.XDG_RUNTIME_DIR;
  child.stderr.on("data", (chunk) => { errors += chunk; });
  try {
    const ready = await new Promise((resolve, reject) => {
      child.stdout.on("data", (chunk) => {
        output += chunk;
        const url = output.match(/Headless Pi isolated demo: (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
        const project = output.match(/Extra project directory: (.+)\n/)?.[1];
        if (url && project) resolve({url,project});
      });
      child.once("error", reject);
      child.once("exit", () => reject(new Error("Demo exited before readiness: " + errors)));
    });
    directory = dirname(ready.project);
    assert.ok(directory.startsWith(join(tmpdir(), "hpi-web-demo-")));
    process.env.XDG_RUNTIME_DIR = join(directory, "run");
    client = await connect();
    const harness = (await client.harnesses.list())[0];
    const conversation = (await client.conversations.list(harness.id)).items[0];
    assert.equal((await client.send(harness.id, conversation.id, "Inspect the project", {wait:true})).settlement.status, "done");
    const compact = await fetch(ready.url + "/api/compact", {
      method:"POST", headers:{Origin:ready.url,"Content-Type":"application/json"},
      body:JSON.stringify({harness:harness.id,conversation:conversation.id}),
    });
    assert.equal(compact.status, 200);
    assert.equal((await compact.json()).outcome.status, "completed");
    await client.close(); client = undefined;
    child.kill("SIGINT");
    child.kill("SIGTERM");
    const [code, signal] = await exited;
    assert.equal(code, 0, errors);
    assert.equal(signal, null);
    await assert.rejects(access(directory), {code:"ENOENT"});
  } finally {
    await client?.close();
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = previous;
    if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; }
    if (directory?.startsWith(join(tmpdir(), "hpi-web-demo-"))) await rm(directory, {recursive:true,force:true});
  }
});
