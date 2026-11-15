import type {
  Storage,
  ConversationId,
  Cursor,
  EntryId,
} from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Activity } from "../types.js";
import { HpiError, MAX_FRAME_BYTES } from "../protocol.js";
import {
  ActivityStore,
  type Position,
  type HistoryItem,
  compare,
} from "./activity-store.js";
import { entryActivities } from "./activities.js";
type Rule = { conversationId: number; max: number; extras: boolean };
export async function visibility(
  storage: Storage,
  conversationId?: number,
  tree = false,
): Promise<Rule[] | undefined> {
  if (conversationId === undefined) {
    if (tree)
      throw new HpiError(
        "invalid_request",
        "Tree watching requires a conversationId",
      );
    return;
  }
  if (tree) {
    if (!(await storage.conversation(conversationId as ConversationId, context)))
      throw new HpiError(
        "conversation_not_found",
        "Conversation does not exist in this harness",
      );
    const rules: Rule[] = [
      { conversationId, max: Number.MAX_SAFE_INTEGER, extras: true },
    ];
    const seen = new Set([conversationId]);
    for (let index = 0; index < rules.length; index++) {
      let cursor: Cursor | undefined;
      do {
        const page = await storage.scanConversations(
          { ownerConversationId: rules[index]!.conversationId as ConversationId },
          256,
          cursor,
          context,
        );
        for (const child of page.items) {
          if (seen.has(child.id))
            throw new HpiError(
              "history_corrupt",
              "Conversation ownership contains a cycle",
            );
          seen.add(child.id);
          rules.push({
            conversationId: child.id,
            max: Number.MAX_SAFE_INTEGER,
            extras: true,
          });
        }
        cursor = page.next;
      } while (cursor !== undefined);
    }
    return rules;
  }
  const rules: Rule[] = [];
  let current: number | undefined = conversationId;
  let max = Number.MAX_SAFE_INTEGER;
  while (current !== undefined) {
    if (rules.some((r) => r.conversationId === current))
      throw new HpiError(
        "history_corrupt",
        "Conversation ancestry contains a cycle",
      );
    const conversation = await storage.conversation(
      current as ConversationId,
      context,
    );
    if (!conversation)
      throw new HpiError(
        "conversation_not_found",
        "Conversation does not exist in this harness",
      );
    rules.push({
      conversationId: current,
      max,
      extras: current === conversationId,
    });
    max = Math.min(max, conversation.parent?.at ?? max);
    current = conversation.parent?.conversationId;
  }
  return rules;
}
export function visible(item: HistoryItem, rules: Rule[] | undefined): boolean {
  return (
    !rules ||
    rules.some(
      (rule) =>
        rule.conversationId === item.conversationId &&
        ("type" in item ? rule.extras : item.entryId <= rule.max),
    )
  );
}
export async function historyPage(
  storage: Storage,
  store: ActivityStore,
  harness: string,
  conversationId: number | undefined,
  rules: Rule[] | undefined,
  after: Position,
  high: number,
  tree = false,
): Promise<{ items: Activity[]; after: Position; exhausted: boolean }> {
  // Copy a bounded metadata page, then release every LMDB iterator before asynchronous SQLite or network work.
  const scans = (rules ?? [undefined]).map((rule) =>
    store.scan(harness, rule?.conversationId, after, high),
  );
  const heads = scans.map((scan) => scan.next());
  const selected: { position: Position; value: HistoryItem }[] = [];
  let exhausted = false;
  let supplementalBytes = 0;
  try {
    while (selected.length < 32) {
      let index = -1;
      heads.forEach((head, i) => {
        if (
          !head.done &&
          (index === -1 ||
            compare(head.value.position, heads[index]!.value!.position) < 0)
        )
          index = i;
      });
      if (index === -1) {
        exhausted = true;
        break;
      }
      const item = heads[index]!.value!;
      heads[index] = scans[index]!.next();
      if (visible(item.value, rules)) {
        const size =
          "type" in item.value
            ? Buffer.byteLength(JSON.stringify(item.value))
            : 0;
        if (selected.length && supplementalBytes + size > 1024 * 1024) break;
        supplementalBytes += size;
        selected.push(item);
      }
    }
  } finally {
    for (const scan of scans) scan.return(undefined);
  }
  const items: Activity[] = [];
  let position = after;
  let bytes = 0;
  const entries = new Map<number, ReturnType<typeof entryActivities>>();
  for (const item of selected) {
    let data;
    if ("type" in item.value) data = item.value;
    else {
      let activities = entries.get(item.value.entryId);
      if (!activities) {
        const stored = await storage.entry(
          item.value.entryId as EntryId,
          context,
        );
        if (!stored)
          throw new HpiError("history_corrupt", "Activity entry is missing");
        activities = entryActivities(stored.entry);
        entries.set(item.value.entryId, activities);
      }
      data = activities[item.position[2]];
      if (!data)
        throw new HpiError(
          "history_corrupt",
          "Activity entry offset is missing",
        );
    }
    const activity: Activity = {
      ...data,
      ...(conversationId === undefined || tree ? {} : { conversationId }),
      cursor: store.cursor(harness, conversationId, item.position, tree),
    };
    const size = Buffer.byteLength(JSON.stringify(activity));
    if (size > MAX_FRAME_BYTES - 16384)
      throw new HpiError(
        "activity_too_large",
        "Stored activity exceeds the transport frame limit",
      );
    if (items.length && bytes + size > 1024 * 1024) {
      exhausted = false;
      break;
    }
    items.push(activity);
    bytes += size;
    position = item.position;
  }
  return { items, after: position, exhausted };
}
