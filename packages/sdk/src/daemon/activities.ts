import type { EntryRecord } from "@earendil-works/pi-durable";
import type { ActivityData, ErrorInfo } from "../types.js";

export function toolResultActivities(
  conversationId: number,
  callId: string,
  content: unknown,
  isError: boolean,
  diagnostics: any[] = [],
  details?: any,
  entryId?: number,
): ActivityData[] {
  const parts: any[] =
    typeof content === "string"
      ? [{ type: "text", text: content }]
      : Array.isArray(content)
        ? content
        : content &&
            typeof content === "object" &&
            (content as any).type === "image"
          ? [content]
          : content === undefined
            ? []
            : [{ type: "text", text: JSON.stringify(content) }];
  const result: ActivityData[] = [];
  const texts: string[] = [];
  for (const [index, part] of parts.entries()) {
    if (part?.type === "text" && typeof part.text === "string")
      texts.push(part.text);
    if (
      part?.type === "image" &&
      typeof part.data === "string" &&
      typeof part.mimeType === "string"
    )
      result.push({
        type: "image",
        conversationId,
        callId,
        index,
        source: "tool",
        mimeType: part.mimeType,
        base64: part.data,
        ...(entryId === undefined ? {} : { entryId }),
      });
  }
  const diagnostic = diagnostics.find((value) => value?.severity === "error");
  const error: ErrorInfo | undefined = isError
    ? {
        code: diagnostic?.code ?? "tool_failed",
        message: diagnostic?.message ?? "Tool call failed",
      }
    : undefined;
  result.push({
    type: "tool_result",
    conversationId,
    callId,
    ...(texts.length ? { text: texts.join("\n") } : {}),
    ...(error ? { error } : {}),
    ...(diagnostics.some(
      (value) =>
        typeof value?.code === "string" && value.code.includes("truncat"),
    ) || details?.truncated === true
      ? { truncated: true as const }
      : {}),
    ...(entryId === undefined ? {} : { entryId }),
  });
  return result;
}

/** Pure projection shared by history reads and live capture. Offsets count its returned activities. */
export function entryActivities(entry: EntryRecord): ActivityData[] {
  if (entry.kind === "pi.system" || entry.kind === "pi.compaction") return [];
  const activities: ActivityData[] = [];
  let index = 0;
  for (const message of entry.model ?? []) {
    if (message.role === "system") continue;
    if (message.role === "toolResult") {
      const data = entry.data as any;
      activities.push(
        ...toolResultActivities(
          entry.conversationId,
          message.toolCallId,
          message.content,
          message.isError,
          data?.diagnostics,
          message.details,
          entry.id,
        ),
      );
      continue;
    }
    const content =
      typeof message.content === "string"
        ? [{ type: "text" as const, text: message.content }]
        : message.content;
    for (const part of content) {
      const position = index++;
      const source = {
        conversationId: entry.conversationId,
        entryId: entry.id,
        index: position,
      };
      if (part.type === "text" && part.text)
        activities.push({
          ...source,
          type: message.role === "user" ? "user_message" : "assistant_message",
          text: part.text,
        });
      else if (part.type === "thinking" && !part.redacted && part.thinking)
        activities.push({ ...source, type: "thinking", text: part.thinking });
      else if (part.type === "image")
        activities.push({
          ...source,
          type: "image",
          source: message.role === "user" ? "user" : "assistant",
          mimeType: part.mimeType,
          base64: part.data,
        });
      else if (part.type === "toolCall")
        activities.push({
          ...source,
          type: "tool_call",
          callId: part.id,
          name: part.name,
          arguments: part.arguments,
        });
    }
  }
  return activities;
}

/** Optional in-process observer used by native runtime consumers. Persistence happens before publish. */
export class Activities {
  private closed = false;
  constructor(
    private emit: (activity: ActivityData) => void,
    _overflow?: () => void,
  ) {}
  publish(items: ActivityData[]): void {
    if (!this.closed) for (const item of items) this.emit(item);
  }
  close(): void {
    this.closed = true;
  }
}
