import type {
  Storage,
  StorageWrite,
  EntryRecord,
  Cursor,
  Seq,
  TaskId,
  DocumentId,
  JsonObject,
} from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { apply } from "@earendil-works/chord/delta";
import type { ActivityData } from "../types.js";
import { entryActivities, toolResultActivities } from "./activities.js";
import { ActivityStore, type CapturedItem } from "./activity-store.js";
const OUTBOX = "hpi.activity.outbox";
// Documents written before the rename from PID. Recovery still drains them; nothing new is written under this kind.
const LEGACY_OUTBOX = "pid.activity.outbox";
function references(entry: EntryRecord): CapturedItem[] {
  return entryActivities(entry).map((_, offset) => ({
    recordId: entry.id,
    offset,
    value: { conversationId: entry.conversationId, entryId: entry.id },
  }));
}
/**
 * What a stored commit changed about which conversations work: those whose run started or ended, and whether a
 * conversation was written, which can add one to an ownership tree.
 */
export type StatusChange = { conversations: number[]; created: boolean };
/** Public Storage adapter. Supplemental payloads share the source's SQLite transaction before LMDB indexing. */
export class ActivityCapture {
  constructor(
    readonly raw: Storage,
    readonly store: ActivityStore,
    readonly harness: string,
    private publish: (items: ActivityData[]) => void = () => {},
    /** Called after a commit that started or ended a run, or wrote a conversation, is stored. */
    private changed: (change: StatusChange) => void = () => {},
  ) {}
  private async retire(id: DocumentId): Promise<void> {
    const result = await this.raw.commit(
      [[{ type: "document.retire", id }]],
      () => {},
      context,
    );
    if (result.stored !== 1)
      throw new Error("Activity outbox retirement was refused");
  }
  async recover(): Promise<void> {
    this.store.meta(this.harness);
    let cursor: Cursor | undefined;
    for (const kind of [LEGACY_OUTBOX, OUTBOX]) {
      cursor = undefined;
      do {
        const page = await this.raw.scanDocuments(
          { scope: { kind: "session" }, kind, at: "current" },
          64,
          cursor,
          context,
        );
        for (const record of page.items) {
          const doc = await this.raw.document(record.id, "current", context);
          if (!doc || !Array.isArray(doc.value.items))
            throw new Error("Invalid activity outbox");
          await this.store.ingest(
            this.harness,
            record.createdAt,
            doc.value.items as unknown as CapturedItem[],
          );
          // Durable removes the retired payload, but retains a small document lifecycle record.
          await this.retire(record.id);
        }
        cursor = page.next;
      } while (cursor);
    }
    cursor = undefined;
    do {
      const page = await this.raw.scanConversations(
        { order: "ascending" },
        64,
        cursor,
        context,
      );
      for (const conversation of page.items) {
        let entries: Cursor | undefined;
        const minEntryId = (this.store.entryHigh(
          this.harness,
          conversation.id,
        ) + 1) as EntryRecord["id"];
        do {
          const page = await this.raw.scanEntries(
            { conversationId: conversation.id, order: "ascending", minEntryId },
            64,
            entries,
            context,
          );
          for (const entry of page.items) {
            // Native scans include inherited entries. Index only their original owner, once.
            if (entry.conversationId !== conversation.id) continue;
            const stored = await this.raw.entry(entry.id, context);
            if (!stored)
              throw new Error("Missing native entry during history recovery");
            await this.store.ingest(
              this.harness,
              stored.commitSeq,
              references(entry),
              [[entry.conversationId, entry.id]],
            );
          }
          entries = page.next;
        } while (entries);
      }
      cursor = page.next;
    } while (cursor);
  }
  private async extras(
    writes: readonly StorageWrite[],
    status: StatusChange,
  ): Promise<CapturedItem[]> {
    const items: CapturedItem[] = [];
    const tasks = new Map(
      writes.filter((w) => w.type === "task").map((w) => [w.value.id, w.value]),
    );
    const task = async (id: TaskId<any>) =>
      tasks.get(id) ?? (await this.raw.task(id, context));
    const results = new Set<number>();
    for (const write of writes) {
      if (write.type === "conversation") status.created = true;
      // A copied live document is not read here; its conversation is checked again.
      if (
        write.type === "document.copy" &&
        write.record.kind === "pi.live" &&
        write.record.scope.kind === "conversation"
      )
        status.conversations.push(write.record.scope.conversationId);
      if (write.type !== "document.create" && write.type !== "document.change")
        continue;
      const previous =
        write.type === "document.change"
          ? await this.raw.document(write.id, "current", context)
          : undefined;
      const record =
        write.type === "document.create" ? write.record : previous?.record;
      if (
        !record ||
        (record.kind !== "pi.live" && record.kind !== "pi.tool.nested-call")
      )
        continue;
      const value: any =
        write.content.kind === "base"
          ? write.content.value
          : apply(structuredClone(previous?.value), write.content.ops);
      if (record.kind === "pi.live" && record.scope.kind === "conversation") {
        // A conversation is busy exactly while its live document has a run.
        if (Boolean(value.run) !== Boolean(previous?.value.run))
          status.conversations.push(record.scope.conversationId);
        for (const [offset, key] of [
          "runFailure",
          "compactionFailure",
        ].entries()) {
          const failure = value[key];
          if (
            !failure ||
            JSON.stringify(failure) === JSON.stringify(previous?.value[key])
          )
            continue;
          items.push({
            recordId: record.id,
            offset,
            value: {
              type: "error",
              conversationId: record.scope.conversationId,
              ...(failure.taskId ? { taskId: failure.taskId } : {}),
              code: key === "runFailure" ? failure.reason : "compaction_failed",
              message:
                key === "runFailure"
                  ? (failure.detail ?? failure.reason)
                  : failure.error,
            },
          });
        }
      }
      if (
        record.kind === "pi.tool.nested-call" &&
        value.result &&
        !previous?.value.result
      ) {
        const nested = await task(value.taskId);
        const input = nested?.input as any;
        if (!nested || input?.kind !== "nested")
          throw new Error("Nested activity has no tool task");
        results.add(nested.id);
        toolResultActivities(
          nested.conversationId,
          input.call.id,
          value.result.structuredOutput,
          value.result.isError,
          value.result.diagnostics,
          value.result.details,
        ).forEach((value, offset) =>
          items.push({ recordId: record.id, offset, value }),
        );
      }
    }
    for (const current of tasks.values()) {
      const input = current.input as any;
      if (current.kind !== "pi.tool" || input?.kind !== "nested") continue;
      const previous = await this.raw.task(current.id, context);
      if (
        !previous &&
        current.state.status !== "terminal" &&
        current.state.status !== "completing"
      )
        items.push({
          recordId: current.id,
          offset: 0,
          value: {
            type: "tool_call",
            conversationId: current.conversationId,
            callId: input.call.id,
            name: input.call.name,
            arguments: input.call.arguments,
            parentCallId: input.parentCallId,
          },
        });
      if (
        current.state.status === "terminal" &&
        previous?.state.status !== "terminal" &&
        current.state.outcome.status !== "completed" &&
        !results.has(current.id)
      ) {
        const doc = await this.raw.findDocument(
          {
            kind: "pi.tool.nested-call",
            scope: { kind: "task", taskId: input.parent },
            key: input.key,
          },
          "current",
          context,
        );
        if (
          doc &&
          (await this.raw.document(doc.id, "current", context))?.value.result
        )
          continue;
        items.push({
          recordId: current.id,
          offset: 0,
          value: {
            type: "tool_result",
            conversationId: current.conversationId,
            callId: input.call.id,
            error: {
              code: current.state.outcome.status,
              message: "Nested tool did not complete",
            },
          },
        });
      }
    }
    return items;
  }
  wrap(): Storage {
    const commit: Storage["commit"] = async (batches, receive, ctx) => {
      const receipts: Seq[] = [];
      try {
        // Keep each ordinary batch atomic. Reading the previous stored state avoids shadow-state divergence on refusal.
        for (const writes of batches) {
          const status: StatusChange = { conversations: [], created: false };
          const extras = await this.extras(writes, status);
          const outbox = extras.length
            ? await this.raw.mintId<DocumentId>()
            : undefined;
          const augmented: readonly StorageWrite[] =
            outbox === undefined
              ? writes
              : [
                  ...writes,
                  {
                    type: "document.create",
                    record: {
                      id: outbox,
                      kind: OUTBOX,
                      scope: { kind: "session" },
                      key: String(outbox),
                    },
                    content: {
                      kind: "base",
                      version: 1,
                      value: { items: extras } as unknown as JsonObject,
                    },
                  },
                ];
          let seq: Seq | undefined;
          const result = await this.raw.commit(
            [augmented],
            (_, value) => {
              seq = value;
              receipts.push(value);
            },
            ctx,
          );
          if (result.kind === "refused")
            return {
              kind: "refused",
              stored: receipts.length,
              refused: result.refused,
            };
          const entries = writes
            .filter((w) => w.type === "entry")
            .map((w) => w.value);
          await this.store.ingest(
            this.harness,
            seq!,
            [...entries.flatMap(references), ...extras],
            entries.map((e) => [e.conversationId, e.id]),
          );
          if (outbox !== undefined) await this.retire(outbox);
          const ordered = [
            ...entries.flatMap((entry) =>
              entryActivities(entry).map((value, offset) => ({
                recordId: entry.id,
                offset,
                value,
              })),
            ),
            ...extras,
          ].sort((a, b) => a.recordId - b.recordId || a.offset - b.offset);
          this.publish(ordered.map((item) => item.value as ActivityData));
          if (status.created || status.conversations.length) this.changed(status);
        }
        return { kind: "stored", stored: receipts.length };
      } finally {
        receipts.forEach((seq, index) => receive(index, seq));
      }
    };
    return new Proxy(this.raw, {
      get: (target, key) =>
        key === "commit"
          ? commit
          : typeof Reflect.get(target, key) === "function"
            ? Reflect.get(target, key).bind(target)
            : Reflect.get(target, key),
    });
  }
}
