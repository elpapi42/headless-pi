import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActivityStore, ZERO } from "../dist/daemon/activity-store.js";
import { historyPage, visibility } from "../dist/daemon/history.js";
import { MAX_FRAME_BYTES } from "../dist/protocol.js";

test("tree history follows persisted ownership, preserves source IDs, and scopes cursors", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hpi-tree-pages-"));
  const history = ActivityStore.open(directory);
  const records = [
    { id: 1 },
    { id: 2, parent: { conversationId: 1, at: 10 } },
    { id: 3, owner: { conversationId: 2, taskId: 20 } },
    { id: 4, owner: { conversationId: 3, taskId: 30 }, parent: { conversationId: 1, at: 10 } },
    { id: 5, parent: { conversationId: 2, at: 21 } },
    { id: 6, owner: { conversationId: 2, taskId: 40 } },
  ];
  const storage = {
    conversation: async (id) => records.find((record) => record.id === id),
    scanConversations: async (query, _limit, cursor) => {
      const matches = records.filter((record) => record.owner?.conversationId === query.ownerConversationId);
      const offset = cursor?.offset ?? 0;
      return { items: matches.slice(offset, offset + 1), ...(offset + 1 < matches.length ? { next: { offset: offset + 1 } } : {}) };
    },
  };
  try {
    await history.store.ingest("tree01", 1, records.map((record) => ({
      recordId: record.id, offset: 0,
      value: { type: "error", conversationId: record.id, code: "test", message: String(record.id) },
    })));
    const rules = await visibility(storage, 2, true);
    const page = await historyPage(storage, history.store, "tree01", 2, rules, ZERO, 1, true);
    assert.deepEqual(page.items.map((item) => item.conversationId), [2, 3, 4, 6]);
    assert.equal(new Set(page.items.map((item) => item.cursor)).size, 4);
    const cursor = page.items[1].cursor;
    const after = history.store.decode("tree01", 2, cursor, true);
    const resumed = await historyPage(storage, history.store, "tree01", 2, rules, after, 1, true);
    assert.deepEqual(resumed.items, page.items.slice(2));
    for (const [root, tree] of [[2, false], [3, true], [undefined, false]]) {
      assert.throws(() => history.store.decode("tree01", root, cursor, tree), { code: "invalid_cursor" });
    }
    const legacy = history.store.cursor("tree01", 2, after);
    assert.equal(JSON.parse(Buffer.from(legacy, "base64url"))[0], 1);
    assert.deepEqual(history.store.decode("tree01", 2, legacy), after);
    assert.throws(() => history.store.decode("tree01", 2, legacy, true), { code: "invalid_cursor" });
    await assert.rejects(visibility(storage, undefined, true), { code: "invalid_request" });
    await assert.rejects(visibility(storage, 999, true), { code: "conversation_not_found" });
    records.push({ id: 7, owner: { conversationId: 4, taskId: 50 } });
    assert.ok((await visibility(storage, 2, true)).some((rule) => rule.conversationId === 7));
    records[0].owner = { conversationId: 4, taskId: 60 };
    records[1].owner = { conversationId: 1, taskId: 70 };
    await assert.rejects(visibility(storage, 2, true), { code: "history_corrupt" });
  } finally {
    await history.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("history bounds payload pages, resumes within an entry, rejects oversized activities, and removes only one harness", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hpi-history-pages-"));
  const history = ActivityStore.open(directory);
  try {
    const entry = {
      id: 10,
      conversationId: 2,
      kind: "test",
      model: [
        {
          role: "assistant",
          content: Array.from({ length: 40 }, (_, i) => ({
            type: "text",
            text: String(i) + "x".repeat(96 * 1024),
          })),
          timestamp: 0,
        },
      ],
    };
    await history.store.ingest(
      "aaa111",
      4,
      entry.model[0].content.map((_, offset) => ({
        recordId: 10,
        offset,
        value: { conversationId: 2, entryId: 10 },
      })),
    );
    const storage = { entry: async () => ({ entry, commitSeq: 4 }) };
    const items = [];
    let after = ZERO;
    while (true) {
      const page = await historyPage(
        storage,
        history.store,
        "aaa111",
        undefined,
        undefined,
        after,
        4,
      );
      assert.ok(page.items.length <= 32);
      assert.ok(Buffer.byteLength(JSON.stringify(page.items)) <= 1024 * 1024);
      items.push(...page.items);
      after = page.after;
      if (page.exhausted) break;
    }
    assert.equal(items.length, 40);
    assert.deepEqual(
      items.map((e) => e.index),
      Array.from({ length: 40 }, (_, i) => i),
    );
    assert.equal(new Set(items.map((e) => e.cursor)).size, 40);
    await history.store.ingest(
      "bbb222",
      5,
      Array.from({ length: 12 }, (_, offset) => ({
        recordId: 20,
        offset,
        value: {
          type: "error",
          conversationId: 3,
          code: "test",
          message: "x".repeat(400 * 1024),
        },
      })),
    );
    const supplemental = await historyPage(
      {},
      history.store,
      "bbb222",
      undefined,
      undefined,
      ZERO,
      5,
    );
    assert.equal(supplemental.items.length, 2);
    const token = supplemental.items[0].cursor;
    assert.throws(
      () => history.store.decode("aaa111", undefined, token),
      (e) => e.code === "invalid_cursor",
    );
    assert.throws(
      () => history.store.decode("bbb222", 3, token),
      (e) => e.code === "invalid_cursor",
    );
    await history.store.ingest("large1", 6, [
      {
        recordId: 30,
        offset: 0,
        value: {
          type: "error",
          conversationId: 4,
          code: "test",
          message: "x".repeat(MAX_FRAME_BYTES),
        },
      },
    ]);
    await assert.rejects(
      historyPage({}, history.store, "large1", undefined, undefined, ZERO, 6),
      (e) => e.code === "activity_too_large",
    );
    await history.store.remove("aaa111");
    assert.deepEqual([...history.store.scan("aaa111", undefined, ZERO, 6)], []);
    assert.equal(history.store.decode("bbb222", undefined, token)[0], 5);
    assert.equal([...history.store.scan("bbb222", 3, ZERO, 6)].length, 12);
  } finally {
    await history.close();
    await rm(directory, { recursive: true, force: true });
  }
});
