import { randomUUID } from "node:crypto";
import { open } from "lmdb";
import type { RootDatabase, Database } from "lmdb";
import type { ActivityData } from "../types.js";
export type EntryRef = { conversationId: number; entryId: number };
import { HpiError } from "../protocol.js";

export type Position = [number, number, number];
export type HistoryItem = EntryRef | ActivityData;
export type CapturedItem = {
  recordId: number;
  offset: number;
  value: HistoryItem;
};
type Key = [string, ...number[]];
type Meta = { epoch: string; high: number };
export const ZERO: Position = [0, 0, -1];
export const boundary = (commit: number): Position => [
  commit,
  Number.MAX_SAFE_INTEGER,
  Number.MAX_SAFE_INTEGER,
];
export function compare(a: Position, b: Position): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}
export class ActivityStore {
  private items: Database<HistoryItem, Key>;
  private conversations: Database<null, Key>;
  private metadata: Database<Meta, string>;
  private entries: Database<number, [string, number]>;
  constructor(private root: RootDatabase) {
    this.items = root.openDB("activity", {
      encoding: "json",
      compression: true,
    });
    this.conversations = root.openDB("activityConversations", {
      encoding: "json",
    });
    this.metadata = root.openDB("activityMeta", { encoding: "json" });
    this.entries = root.openDB("activityEntries", { encoding: "json" });
  }
  static open(path: string): { store: ActivityStore; close(): Promise<void> } {
    const root = open({ path, maxDbs: 4 });
    return { store: new ActivityStore(root), close: () => root.close() };
  }
  meta(harness: string): Meta {
    let meta = this.metadata.get(harness);
    if (!meta) {
      meta = { epoch: randomUUID(), high: 0 };
      this.metadata.putSync(harness, meta);
    }
    return meta;
  }
  entryHigh(harness: string, conversation: number): number {
    return this.entries.get([harness, conversation]) ?? 0;
  }
  async ingest(
    harness: string,
    commit: number,
    items: CapturedItem[],
    entries: [number, number][] = [],
  ): Promise<void> {
    this.meta(harness);
    await this.root.transaction(() => {
      for (const item of items) {
        const key: Key = [harness, commit, item.recordId, item.offset];
        const existing = this.items.get(key);
        if (existing && JSON.stringify(existing) !== JSON.stringify(item.value))
          throw new HpiError(
            "history_conflict",
            "Activity normalization changed at an existing position",
          );
        this.items.putSync(key, item.value);
        this.conversations.putSync(
          [
            harness,
            item.value.conversationId,
            commit,
            item.recordId,
            item.offset,
          ],
          null,
        );
      }
      for (const [conversation, id] of entries)
        this.entries.putSync(
          [harness, conversation],
          Math.max(id, this.entryHigh(harness, conversation)),
        );
      const meta = this.meta(harness);
      this.metadata.putSync(harness, {
        ...meta,
        high: Math.max(meta.high, commit),
      });
    });
  }
  item(harness: string, position: Position): HistoryItem | undefined {
    return this.items.get([harness, ...position]);
  }
  cursor(
    harness: string,
    conversation: number | undefined,
    position: Position,
    tree = false,
  ): string {
    return Buffer.from(
      JSON.stringify([
        tree ? 2 : 1,
        this.meta(harness).epoch,
        harness,
        conversation ?? null,
        ...(tree ? [true] : []),
        ...position,
      ]),
    ).toString("base64url");
  }
  decode(
    harness: string,
    conversation: number | undefined,
    cursor: string,
    tree = false,
  ): Position {
    try {
      if (!/^[A-Za-z0-9_-]+$/.test(cursor) || cursor.length > 2048)
        throw new Error();
      const value = JSON.parse(Buffer.from(cursor, "base64url").toString());
      const offset = tree ? 5 : 4;
      if (
        !Array.isArray(value) ||
        value.length !== offset + 3 ||
        value[0] !== (tree ? 2 : 1) ||
        value[1] !== this.meta(harness).epoch ||
        value[2] !== harness ||
        value[3] !== (conversation ?? null) ||
        (tree && (conversation === undefined || value[4] !== true)) ||
        !value
          .slice(offset)
          .every(
            (part: unknown) => Number.isSafeInteger(part) && Number(part) >= 0,
          )
      )
        throw new Error();
      const position: Position = [
        value[offset], value[offset + 1], value[offset + 2],
      ];
      if (!this.items.get([harness, ...position])) throw new Error();
      return position;
    } catch {
      throw new HpiError(
        "invalid_cursor",
        "Activity cursor is unavailable or belongs to another stream",
      );
    }
  }
  *scan(
    harness: string,
    conversation: number | undefined,
    after: Position,
    high: number,
  ): Generator<{ position: Position; value: HistoryItem }> {
    if (conversation === undefined) {
      for (const { key, value } of this.items.getRange({
        start: [harness, ...after],
        end: [harness, high + 1],
      })) {
        const position = key.slice(1) as Position;
        if (compare(position, after) > 0) yield { position, value };
      }
    } else {
      for (const { key } of this.conversations.getRange({
        start: [harness, conversation, ...after],
        end: [harness, conversation, high + 1],
      })) {
        const position = key.slice(2) as Position;
        if (compare(position, after) > 0) {
          const value = this.items.get([harness, ...position]);
          if (value) yield { position, value };
        }
      }
    }
  }
  async remove(harness: string): Promise<void> {
    // Delete bounded batches so other harnesses can still commit while a large history is destroyed.
    for (const database of [
      this.items,
      this.conversations,
      this.entries,
    ] as Database<unknown, Key>[]) {
      while (true) {
        const keys = [
          ...database.getKeys({
            start: [harness],
            end: [harness, Number.MAX_VALUE],
            limit: 256,
          }),
        ];
        if (!keys.length) break;
        await this.root.transaction(() => {
          for (const key of keys) database.removeSync(key);
        });
      }
    }
    await this.metadata.remove(harness);
  }
}
