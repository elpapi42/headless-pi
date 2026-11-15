import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { createModels } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

test(
  "Durable's public storage boundary atomically retains an entry and a recoverable outbox after SIGKILL",
  { timeout: 10000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "hpi-capture-proof-"));
    const file = join(directory, "session.sqlite");
    let storage;
    let child;
    try {
      storage = await openNodeSqliteStorage(file);
      const harness = await Harness.open(
        storage,
        { models: createModels(), registry: createRegistry() },
        context,
      );
      const conversation = await harness.createConversation(
        { ownership: { kind: "ownerless" } },
        context,
      );
      await harness.close(context);
      storage = undefined;
      child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';
import {BACKGROUND_CONTEXT as context} from '@earendil-works/chord/context';
const storage=await openNodeSqliteStorage(process.env.HPI_CAPTURE_FILE);
const entryId=await storage.mintId();
const outboxId=await storage.mintId();
let commit;
await storage.commit([[
 {type:'entry',value:{id:entryId,conversationId:Number(process.env.HPI_CAPTURE_CONVERSATION),kind:'hpi.proof',model:[{role:'user',content:'durable entry',timestamp:0}]}},
 {type:'document.create',record:{id:outboxId,kind:'hpi.activity.outbox',scope:{kind:'session'},key:String(outboxId)},content:{kind:'base',version:1,value:{entryId}}}
]],(_,seq)=>{commit=seq},context);
console.log(JSON.stringify({entryId,outboxId,commit}));
setInterval(()=>{},1000);
`,
        ],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            HPI_CAPTURE_FILE: file,
            HPI_CAPTURE_CONVERSATION: String(conversation.id),
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      const receipt = await new Promise((resolve, reject) => {
        let output = "";
        child.stdout.on("data", (chunk) => {
          output += chunk;
          if (output.includes("\n")) resolve(JSON.parse(output.trim()));
        });
        child.once("exit", () =>
          reject(new Error(stderr || "Child exited before storage receipt")),
        );
        child.once("error", reject);
      });
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
      storage = await openNodeSqliteStorage(file);
      const entry = await storage.entry(receipt.entryId, context);
      const outbox = await storage.document(
        receipt.outboxId,
        "current",
        context,
      );
      assert.equal(entry.entry.model[0].content, "durable entry");
      assert.equal(entry.commitSeq, receipt.commit);
      assert.equal(outbox.record.createdAt, receipt.commit);
      assert.equal(outbox.value.entryId, receipt.entryId);
      const rejectedId = await storage.mintId();
      const rejected = await storage.commit(
        [
          [
            { type: "entry", value: entry.entry },
            {
              type: "document.create",
              record: {
                id: rejectedId,
                kind: "hpi.activity.outbox",
                scope: { kind: "session" },
                key: String(rejectedId),
              },
              content: {
                kind: "base",
                version: 1,
                value: { entryId: receipt.entryId },
              },
            },
          ],
        ],
        () => assert.fail("Refused batch must not receive a commit sequence"),
        context,
      );
      assert.equal(rejected.stored, 0);
      assert.equal(
        await storage.document(rejectedId, "current", context),
        undefined,
      );
      await storage.commit(
        [[{ type: "document.retire", id: receipt.outboxId }]],
        () => {},
        context,
      );
      assert.equal(
        await storage.document(receipt.outboxId, "current", context),
        undefined,
      );
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
      await storage?.close(context);
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  "Headless Pi recovers supplemental payload and entry references after SIGKILL between SQLite and LMDB",
  { timeout: 10000 },
  async () => {
    const { ActivityStore } = await import("../dist/daemon/activity-store.js");
    const { ActivityCapture } = await import(
      "../dist/daemon/activity-capture.js"
    );
    const { historyPage } = await import("../dist/daemon/history.js");
    const directory = await mkdtemp(join(tmpdir(), "hpi-outbox-crash-"));
    const file = join(directory, "session.sqlite");
    let storage, child, history;
    try {
      storage = await openNodeSqliteStorage(file);
      const harness = await Harness.open(
        storage,
        { models: createModels(), registry: createRegistry() },
        context,
      );
      const conversation = await harness.createConversation(
        { ownership: { kind: "ownerless" } },
        context,
      );
      await harness.close(context);
      storage = undefined;
      child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
import {openNodeSqliteStorage} from '@earendil-works/pi-durable/storage/sqlite/node';
import {BACKGROUND_CONTEXT as context} from '@earendil-works/chord/context';
import {ActivityStore} from './packages/sdk/dist/daemon/activity-store.js';
import {ActivityCapture} from './packages/sdk/dist/daemon/activity-capture.js';
const raw=await openNodeSqliteStorage(process.env.HPI_CAPTURE_FILE);
const history=ActivityStore.open(process.env.HPI_CAPTURE_FILE+'.activity');
const capture=new ActivityCapture(raw,history.store,'crash1');
await capture.recover();
const entry=await raw.mintId(); const document=await raw.mintId();
setInterval(()=>{},1000);
history.store.ingest=async(harness,seq,items)=>{
 console.log(JSON.stringify({entry,document,seq,items}));
 await new Promise(()=>{});
};
await capture.wrap().commit([[
 {type:'entry',value:{id:entry,conversationId:Number(process.env.HPI_CAPTURE_CONVERSATION),kind:'hpi.test',model:[{role:'assistant',content:[{type:'thinking',thinking:'reasoning'},{type:'text',text:'response'}],timestamp:0}]}},
 {type:'document.create',record:{id:document,kind:'pi.live',key:'crash-proof',scope:{kind:'conversation',conversationId:Number(process.env.HPI_CAPTURE_CONVERSATION)},history:'latest',fork:'initial'},content:{kind:'base',version:1,value:{runFailure:{reason:'generation_failed',detail:'retained error'}}}}
]],()=>{},context);
setInterval(()=>{},1000);
`,
        ],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            HPI_CAPTURE_FILE: file,
            HPI_CAPTURE_CONVERSATION: String(conversation.id),
          },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      let stderr = "";
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const receipt = await new Promise((resolve, reject) => {
        let output = "";
        child.stdout.on("data", (chunk) => {
          output += chunk;
          if (output.includes("\n")) resolve(JSON.parse(output.trim()));
        });
        child.once("exit", () =>
          reject(new Error(stderr || "Child exited before crash boundary")),
        );
        child.once("error", reject);
      });
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
      storage = await openNodeSqliteStorage(file);
      history = ActivityStore.open(file + ".activity");
      const capture = new ActivityCapture(storage, history.store, "crash1");
      assert.equal(history.store.meta("crash1").high, 0);
      await capture.recover();
      const read = () =>
        historyPage(
          storage,
          history.store,
          "crash1",
          undefined,
          undefined,
          [0, 0, -1],
          history.store.meta("crash1").high,
        );
      const page = await read();
      assert.deepEqual(
        page.items.map((e) => e.type),
        ["thinking", "assistant_message", "error"],
      );
      assert.equal(page.items.at(-1).message, "retained error");
      assert.deepEqual(
        page.items.map((e) =>
          JSON.parse(Buffer.from(e.cursor, "base64url").toString()).slice(4),
        ),
        [
          [receipt.seq, receipt.entry, 0],
          [receipt.seq, receipt.entry, 1],
          [receipt.seq, receipt.document, 0],
        ],
      );
      await capture.recover();
      assert.deepEqual(
        (await read()).items,
        page.items,
        "recovery is idempotent",
      );
      assert.deepEqual(
        (
          await storage.scanDocuments(
            {
              scope: { kind: "session" },
              kind: "hpi.activity.outbox",
              at: "current",
            },
            64,
            undefined,
            context,
          )
        ).items,
        [],
      );
      const failId = await storage.mintId();
      const refused = await capture.wrap().commit(
        [
          [
            {
              type: "entry",
              value: (await storage.entry(receipt.entry, context)).entry,
            },
            {
              type: "document.create",
              record: {
                id: failId,
                kind: "pi.live",
                key: "refused-proof",
                scope: {
                  kind: "conversation",
                  conversationId: conversation.id,
                },
                history: "latest",
                fork: "initial",
              },
              content: {
                kind: "base",
                version: 1,
                value: { runFailure: { reason: "must_not_emit" } },
              },
            },
          ],
        ],
        () => assert.fail("Refused capture cannot receive a sequence"),
        context,
      );
      assert.equal(refused.stored, 0);
      assert.deepEqual((await read()).items, page.items);
      assert.deepEqual(
        (
          await storage.scanDocuments(
            {
              scope: { kind: "session" },
              kind: "hpi.activity.outbox",
              at: "current",
            },
            64,
            undefined,
            context,
          )
        ).items,
        [],
      );
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGKILL");
        await exited;
      }
      await storage?.close(context);
      await history?.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
