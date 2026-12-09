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
  const root = await mkdtemp(join(tmpdir(), "hpi-cli-targets-"));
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
  const client = { local: true, harnesses: { list: async () => items } };
  assert.equal(await resolveHarness(client, undefined, "harness stop"), harness.id);
  items = [harness, { ...harness, id: "def456", name: "other" }];
  await assert.rejects(resolveHarness(client, undefined, "harness destroy"), (error) => {
    assert.equal(error.code, "harness_ambiguous");
    assert.deepEqual(error.details.candidates.map((item) => item.id), ["abc123", "def456"]);
    assert.match(error.message, /hpi harness destroy abc123/);
    return true;
  });
  await mkdir(join(cwd, "child"));
  process.chdir(join(cwd, "child"));
  await assert.rejects(resolveHarness(client, undefined, "watch"), { code: "harness_context_missing" });
  assert.equal(await resolveHarness(client, undefined, "harness start", true), join(cwd, "child"));
});

test("a daemon that is not this machine's own takes no harness from the current directory", async (t) => {
  const cwd = await directory(t);
  const previous = process.env.HPI_HARNESS;
  delete process.env.HPI_HARNESS;
  t.after(() => (previous === undefined ? delete process.env.HPI_HARNESS : (process.env.HPI_HARNESS = previous)));
  // A harness registered at this very path on the other machine is not the current directory's harness.
  const items = [
    { id: "abc123", cwd, name: "worker", desired: "running", actual: "running" },
    { id: "def456", cwd: "/srv/other", desired: "running", actual: "running" },
  ];
  const remote = { local: false, harnesses: { list: async () => items } };
  await assert.rejects(resolveHarness(remote, undefined, "send <message>"), (error) => {
    assert.equal(error.code, "harness_required");
    assert.deepEqual(error.details.candidates.map((item) => item.id), ["abc123", "def456"]);
    assert.match(error.message, /abc123 \(worker\), def456/);
    assert.match(error.message, /hpi send <message> -h worker/);
    assert.match(error.message, /HPI_HARNESS/);
    assert.doesNotMatch(error.message, /absolute path/);
    return true;
  });
  // Starting never sends this machine's directory to the other one.
  await assert.rejects(resolveHarness(remote, undefined, "harness start", true), (error) => {
    assert.equal(error.code, "harness_required");
    assert.match(error.message, /hpi harness start worker/);
    assert.match(error.message, /absolute path on the daemon's machine/);
    return true;
  });
  await assert.rejects(resolveHarness({ local: false, harnesses: { list: async () => [] } }, undefined, "mcp list"), (error) => {
    assert.match(error.message, /It has no harnesses\./);
    assert.match(error.message, /hpi mcp list -h <id\|name>/);
    return true;
  });
  // An explicit harness needs nothing else, and HPI_HARNESS is the default for both kinds of daemon.
  assert.equal(await resolveHarness(remote, "def456", "watch"), "def456");
  process.env.HPI_HARNESS = " worker ";
  const unlisted = { local: false, harnesses: { list: () => assert.fail("HPI_HARNESS must not list harnesses") } };
  assert.equal(await resolveHarness(unlisted, undefined, "watch"), "worker");
  assert.equal(await resolveHarness({ ...unlisted, local: true }, undefined, "auth list"), "worker");
  assert.equal(await resolveHarness(unlisted, "def456", "watch"), "def456");
  process.env.HPI_HARNESS = "  ";
  await assert.rejects(resolveHarness(remote, undefined, "watch"), { code: "harness_required" });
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
    assert.match(error.details.example, /hpi conversation create -h worker --model/);
    return true;
  });
  pages = [{ items: [{ id: 2 }] }];
  assert.equal(await resolveConversation(client, "worker", undefined, "abort"), 2);
  pages = [{ items: [{ id: 2 }], next: "next-page" }, { items: [{ id: 8 }], next: "more" }];
  await assert.rejects(resolveConversation(client, "worker", undefined, "compact"), (error) => {
    assert.equal(error.code, "conversation_ambiguous");
    assert.deepEqual(error.details.candidates, [2, 8]);
    assert.equal(error.details.more, true);
    assert.match(error.details.example, /hpi compact -h worker -c 2/);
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
