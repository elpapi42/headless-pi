import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  currentDirectory,
  explicitTarget,
  resolveHarness,
  resolveConversation,
} from "../dist/targets.js";
import { failure } from "../dist/output.js";

async function directory(t) {
  const previous = process.cwd();
  const root = await mkdtemp(join(tmpdir(), "pid-cli-targets-"));
  t.after(async () => {
    process.chdir(previous);
    await rm(root, { recursive: true, force: true });
  });
  process.chdir(root);
  return await realpath(root);
}

test("explicit targets bypass context and conflicting duplicates fail", async (t) => {
  const cwd = await directory(t);
  await rm(cwd, { recursive: true });
  const client = {
    harnesses: { list: () => assert.fail("Explicit targets must not list harnesses") },
    conversations: { list: () => assert.fail("Explicit targets must not list conversations") },
  };
  assert.equal(await resolveHarness(client, "remote", "watch"), "remote");
  assert.equal(await resolveConversation(client, "remote", 42, "abort"), 42);
  assert.equal(explicitTarget("worker", "worker", "harness"), "worker");
  assert.equal(explicitTarget(undefined, 42, "conversation"), 42);
  assert.throws(() => explicitTarget("one", "two", "harness"), { code: "invalid_argument" });
  assert.throws(() => explicitTarget(1, 2, "conversation"), { code: "invalid_argument" });
  await assert.rejects(currentDirectory(), { code: "invalid_cwd" });
});

test("directory inference uses canonical exact matches, includes stopped harnesses, and rejects ambiguity", async (t) => {
  const root = await directory(t);
  const cwd = join(root, "project");
  await mkdir(cwd);
  const alias = join(root, "alias");
  await symlink(cwd, alias);
  process.chdir(alias);
  assert.equal(await currentDirectory(), cwd);
  const harness = { id: "abc123", cwd, name: "worker", desired: "stopped", actual: "stopped" };
  let items = [harness];
  const client = { harnesses: { list: async () => items } };
  assert.equal(await resolveHarness(client, undefined, "harness stop"), harness.id);
  items = [harness, { ...harness, id: "def456", name: "other" }];
  await assert.rejects(resolveHarness(client, undefined, "harness destroy"), (error) => {
    assert.equal(error.code, "harness_ambiguous");
    assert.deepEqual(error.details.candidates.map((item) => item.id), ["abc123", "def456"]);
    assert.match(error.message, /pid harness destroy -H abc123/);
    return true;
  });
  await mkdir(join(cwd, "child"));
  process.chdir(join(cwd, "child"));
  await assert.rejects(resolveHarness(client, undefined, "watch"), { code: "harness_context_missing" });
  assert.equal(await resolveHarness(client, undefined, "harness start", true), join(cwd, "child"));
});

test("conversation inference reads at most two records, follows pagination, and reports zero or multiple", async () => {
  let pages = [{ items: [] }];
  const requests = [];
  const client = { conversations: { list: async (harness, options) => {
    requests.push({ harness, ...options });
    return pages.shift();
  } } };
  await assert.rejects(resolveConversation(client, "worker", undefined, "send 'Hello'"), (error) => {
    assert.equal(error.code, "conversation_context_missing");
    assert.deepEqual(error.details.candidates, []);
    assert.match(error.details.example, /pid conversation create -H worker --model/);
    return true;
  });
  pages = [{ items: [{ id: 2 }] }];
  assert.equal(await resolveConversation(client, "worker", undefined, "abort"), 2);
  pages = [{ items: [{ id: 2 }], next: "next-page" }, { items: [{ id: 8 }], next: "more" }];
  await assert.rejects(resolveConversation(client, "worker", undefined, "compact"), (error) => {
    assert.equal(error.code, "conversation_ambiguous");
    assert.deepEqual(error.details.candidates, [2, 8]);
    assert.equal(error.details.more, true);
    assert.match(error.details.example, /pid compact -H worker -c 2/);
    return true;
  });
  assert.deepEqual(requests.slice(-2), [
    { harness: "worker", limit: 2 },
    { harness: "worker", limit: 1, cursor: "next-page" },
  ]);
  pages = [{ items: [{ id: 2 }], next: "empty-page" }, { items: [] }];
  assert.equal(await resolveConversation(client, "worker", undefined, "abort"), 2);
});

test("contextual errors keep structured candidates and sanitize human terminal output", async (t) => {
  const cwd = await directory(t);
  const unsafe = "worker\u001b[31m\u001b]52;c;secret\u0007";
  const client = { harnesses: { list: async () => [
    { id: "abc123", cwd, name: unsafe }, { id: "def456", cwd },
  ] } };
  await assert.rejects(resolveHarness(client, undefined, "watch"), (error) => {
    assert.equal(error.details.candidates[0].name, unsafe);
    assert.ok(!failure(error.toJSON()).includes("\u001b"));
    return true;
  });
});
