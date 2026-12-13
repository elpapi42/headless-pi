import type { ConversationId, Storage } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ConversationStatus, Status } from "../types.js";
import { visibility } from "./history.js";
/**
 * Whether a conversation works, read from stored state: it is busy exactly while its `pi.live` document has a `run`,
 * which is what refuses a `send` with `whenBusy: "reject"`. With `tree`, also every conversation it owns, at any
 * depth, as `watch` finds them; a fork that is not owned is not part of it.
 */
export async function conversationStatus(storage: Storage, conversationId: number, tree: boolean): Promise<Status> {
  // Also refuses a conversation that does not exist.
  const [root, ...owned] = (await visibility(storage, conversationId, tree))!.map((rule) => rule.conversationId);
  const ids = tree ? [root!, ...owned.sort((a, b) => a - b)] : [conversationId];
  const conversations: ConversationStatus[] = [];
  for (const id of ids) {
    const record = await storage.findDocument(
      { kind: "pi.live", scope: { kind: "conversation", conversationId: id as ConversationId } },
      "current",
      context,
    );
    const live = record ? ((await storage.document(record.id, "current", context))?.value as any) : undefined;
    const failure = live?.runFailure;
    conversations.push({
      id,
      state: live?.run ? "busy" : "idle",
      ...(!live?.run && failure
        ? { failure: { reason: failure.reason, ...(failure.detail === undefined ? {} : { detail: failure.detail }) } }
        : {}),
    });
  }
  return { state: conversations.some((item) => item.state === "busy") ? "busy" : "idle", conversations };
}
