import { once } from "node:events";
import { stripVTControlCharacters } from "node:util";
import type {
  McpServerInfo,
  Activity,
  AuthEvent,
  CompactReceipt,
  ConversationPage,
  CredentialInfo,
  ErrorInfo,
  HarnessInfo,
  HarnessReload,
  ModelInfo,
  SendReceipt,
  Status,
} from "@elpapi42/headless-pi-sdk";

/** Agent and project text must not control the user's terminal. JSON keeps the original data. */
export function plain(value: unknown): string {
  return stripVTControlCharacters(String(value)).replace(
    /[\x00-\x08\x0b-\x1f\x7f]/g,
    "",
  );
}
function cell(value: unknown): string {
  return plain(value).replace(/[\n\t]/g, " ");
}
export async function line(
  value: string,
  stream: NodeJS.WritableStream = process.stdout,
): Promise<void> {
  if (!stream.write(value + "\n")) await once(stream, "drain");
}
export function table(headers: string[], rows: unknown[][]): string {
  const values = [headers, ...rows.map((row) => row.map(cell))];
  const widths = headers.map((_, index) =>
    Math.max(...values.map((row) => row[index]?.length ?? 0)),
  );
  return values
    .map((row) =>
      row
        .map((value, index) =>
          index === row.length - 1 ? value : value.padEnd(widths[index]!),
        )
        .join("  "),
    )
    .join("\n");
}
export function harnessList(items: HarnessInfo[]): string {
  if (!items.length) return "No harnesses. Start one with: hpi harness start";
  const errors = items.some((item) => item.error);
  return table(
    [
      "ID",
      "NAME",
      "DESIRED",
      "ACTUAL",
      "DIRECTORY",
      ...(errors ? ["ERROR"] : []),
    ],
    items.map((item) => [
      item.id,
      item.name ?? "-",
      item.desired,
      item.actual,
      item.cwd,
      ...(errors ? [item.error?.message ?? "-"] : []),
    ]),
  );
}
export function harnessResult(
  action: "start" | "stop" | "destroy",
  item: HarnessInfo,
): string {
  if (action === "destroy")
    return `Harness ${plain(item.id)} destroyed. The project directory and shared credentials were preserved.`;
  return `Harness ${plain(item.id)}${item.name ? ` (${plain(item.name)})` : ""} is ${plain(item.actual)} in ${plain(item.cwd)}.`;
}
export function harnessReload(result: HarnessReload): string {
  return `Harness ${plain(result.id)} reloaded. Extensions: ${result.extensions.map(plain).join(", ") || "none"}.`;
}
export function shellArgument(value: string): string {
  return /^[a-zA-Z0-9_./:-]+$/.test(value)
    ? value
    : "'" + value.replace(/'/g, "'\\''") + "'";
}
export function conversations(page: ConversationPage, ref: string): string {
  const rows = page.items.map((item) => [
    item.id,
    item.model ?? "-",
    item.thinkingLevel ?? "-",
    item.parent
      ? `${item.parent.conversationId} at entry ${item.parent.at}`
      : "-",
    item.owner
      ? `${item.owner.conversationId} (task ${item.owner.taskId})`
      : "-",
  ]);
  const body = rows.length
    ? table(["ID", "MODEL", "THINKING", "FORKED FROM", "OWNED BY"], rows)
    : "No conversations. Create one with --model <provider/model>.";
  return (
    body +
    (page.next
      ? `\nMore: hpi conversation list -h ${plain(shellArgument(ref))} --cursor ${plain(shellArgument(page.next))}`
      : "")
  );
}
export function credentials(items: CredentialInfo[]): string {
  if (!items.length)
    return "This harness has no saved credentials. Sign in with: hpi auth login <provider> (-h <id|name> for another harness)";
  return table(
    ["PROVIDER", "TYPE"],
    items.map((item) => [
      item.provider,
      item.type === "oauth" ? "OAuth" : "API key",
    ]),
  );
}
const MCP_STATUS: Record<string, string> = {
  connecting: "connecting",
  connected: "connected",
  "needs-login": "needs sign-in",
  "needs-key": "needs credentials",
  failed: "failed",
  disabled: "disabled",
};
const MCP_AUTH: Record<McpServerInfo["auth"], string> = {
  none: "none",
  headers: "headers",
  "headers-command": "headers command",
  oauth: "OAuth",
  "client-credentials": "client credentials",
};
export function mcpServers(items: McpServerInfo[]): string {
  if (!items.length)
    return "No MCP servers. Add one with: hpi mcp add <name> <url>";
  return table(
    ["NAME", "TARGET", "AUTH", "STATUS", "TOOLS"],
    items.map((item) => [
      item.name,
      item.target,
      MCP_AUTH[item.auth] + (item.auth === "oauth" || item.auth === "client-credentials" ? (item.signedIn ? " (signed in)" : "") : ""),
      item.enabled ? (item.status ? MCP_STATUS[item.status] ?? item.status : "not running") : "disabled",
      item.tools ?? "",
    ]),
  );
}
export function mcpServer(item: McpServerInfo, done: string): string {
  const status = item.status === "connected"
    ? `connected${item.title ? ` to ${plain(item.title)}` : ""}, ${item.tools} ${item.tools === 1 ? "tool" : "tools"}`
    : item.status
      ? MCP_STATUS[item.status] ?? item.status
      : "not tested";
  const about = item.description ? `\n${plain(item.description)}` : "";
  return `${done} MCP server ${plain(item.name)}: ${status}.${about}${item.error ? `\n${plain(item.error)}` : ""}`;
}
export function models(items: ModelInfo[]): string {
  if (!items.length)
    return "This harness has no models. Sign in to a provider with: hpi auth login <provider> (-h <id|name> for another harness)";
  return table(
    ["MODEL", "NAME", "CONTEXT", "MAX OUTPUT", "REASONING", "INPUT"],
    items.map((item) => [
      item.model,
      item.name,
      item.contextWindow,
      item.maxTokens,
      item.reasoning ? "yes" : "no",
      item.input.join(", "),
    ]),
  );
}
export function sent(
  receipt: SendReceipt,
  harness: string,
  conversation: number,
): string {
  const identity = `Submission ${receipt.submissionId} (request ${plain(receipt.requestId)})`;
  if (!receipt.settlement)
    return `${identity} accepted. Use hpi watch -h ${plain(shellArgument(harness))} -c ${conversation} to see live activity.`;
  if (receipt.settlement.status === "done") return `${identity} completed.`;
  const detail = (receipt.settlement as { detail?: unknown }).detail;
  const said = typeof detail === "string" && detail ? ` (${plain(detail)})` : "";
  // pi-ai's words for a provider the harness has no sign-in for.
  const provider = typeof detail === "string" ? /^Provider is not configured: (\S+)$/.exec(detail)?.[1] : undefined;
  const hint = provider
    ? ` Sign the harness in with: hpi auth login ${plain(shellArgument(provider))} -h ${plain(shellArgument(harness))}`
    : "";
  return `${identity} ended without an answer: ${plain(receipt.settlement.reason)}${said}.${hint}`;
}
/** A conversation's status in words: `idle`, or `idle, its last run ended without an answer: <reason> (<detail>)`. */
function state(item: Status["conversations"][number]): string {
  if (!item.failure) return item.state;
  const detail = item.failure.detail && item.failure.detail !== item.failure.reason ? ` (${plain(item.failure.detail)})` : "";
  return `${item.state}, its last run ended without an answer: ${plain(item.failure.reason)}${detail}`;
}
export function status(value: Status, harness: string, tree: boolean): string {
  const [root, ...owned] = value.conversations;
  if (!tree) return `Conversation ${root!.id} on harness ${plain(harness)}: ${state(root!)}`;
  const head = `Conversation ${root!.id} and the conversations it owns, on harness ${plain(harness)}: ${value.state}`;
  return [head, table(["CONVERSATION", "STATUS"], [root!, ...owned].map((item) => [item.id, state(item)]))].join("\n");
}
export function compacted(receipt: CompactReceipt): string {
  if (!receipt.outcome) return `Compaction task ${receipt.taskId} accepted.`;
  if (receipt.outcome.status !== "completed")
    return `Compaction task ${receipt.taskId} ${plain(receipt.outcome.status)}: ${plain(receipt.outcome.error?.message ?? receipt.outcome.reason ?? "no summary was placed")}.`;
  if (receipt.settlement?.status === "unanswered")
    return `Compaction task ${receipt.taskId} completed, but its summary was not placed: ${plain(receipt.settlement.reason)}.`;
  return `Compaction task ${receipt.taskId} completed${receipt.settlement ? " and its summary was placed" : ""}.`;
}
export function activity(item: Activity): string {
  const prefix = `[conversation ${item.conversationId}]`;
  switch (item.type) {
    case "thinking":
      return `${prefix} Thinking\n${plain(item.text)}`;
    case "user_message":
      return `${prefix} User\n${plain(item.text)}`;
    case "assistant_message":
      return `${prefix} Assistant\n${plain(item.text)}`;
    case "tool_call":
      return `${prefix} Tool call: ${plain(item.name)} (${plain(item.callId)})${item.parentCallId ? `, parent ${plain(item.parentCallId)}` : ""}\n${plain(JSON.stringify(item.arguments))}`;
    case "tool_result":
      return `${prefix} Tool result: ${plain(item.callId)}${item.error ? `, error ${plain(item.error.code)}: ${plain(item.error.message)}` : ""}${item.truncated ? " [truncated]" : ""}${item.text ? `\n${plain(item.text)}` : ""}`;
    case "image":
      return `${prefix} Image from ${item.source}: ${plain(item.mimeType)}, ${Buffer.byteLength(item.base64, "base64")} bytes${item.callId ? ` (tool ${plain(item.callId)})` : ""}. Use --json for image data.`;
    case "error":
      return `${prefix} Error [${plain(item.code)}]${item.taskId ? ` in task ${item.taskId}` : ""}: ${plain(item.message)}`;
  }
}
export function authEvent(event: AuthEvent): string {
  switch (event.type) {
    case "auth_url":
      return `Open this URL in your browser:\n${plain(event.url)}${event.instructions ? `\n${plain(event.instructions)}` : ""}`;
    case "device_code":
      return `Open ${plain(event.verificationUri)} and enter code ${plain(event.userCode)}.`;
    default:
      return (
        plain(event.message) +
        (event.links
          ?.map(
            (link) =>
              `\n${link.label ? plain(link.label) + ": " : ""}${plain(link.url)}`,
          )
          .join("") ?? "")
      );
  }
}
export function failure(detail: ErrorInfo): string {
  const hints: Record<string, string> = {
    daemon_unavailable: "Start the daemon with: hpi daemon start. For a daemon on another machine, set HPI_URL or pass --url.",
    unauthorized:
      "Set HPI_TOKEN or pass --token. On the daemon's machine, hpi daemon token shows it.",
    insecure_listen: "Add --require-token, or --insecure to allow it.",
    not_supported: "Run the command on the daemon's machine, for example over SSH.",
    local_only: "Run it on that machine, for example over SSH. To start this machine's daemon, unset HPI_URL and drop --url.",
    connection_lost:
      "Reconnect to the daemon. Accepted work can still be running.",
    daemon_restarted:
      "Run the command again to reconnect. Use the same request ID when retrying a message.",
    harness_not_found: "List registered harnesses with: hpi harness list",
    harness_stopped: "Start the harness with: hpi harness start <id|name>",
    harness_destroying:
      "Deletion is pending. Inspect the harness with: hpi harness list",
    reconcile_failed:
      "Desired state remains saved. Inspect progress with: hpi harness list",
    model_required:
      "Use --model <provider/model>, or --fork <conversation> to inherit a model.",
    invalid_argument: "Run hpi <command> --help for usage and examples.",
    unknown_command: "Run hpi --help to see available commands.",
    activity_overflow:
      "Subscribe again with hpi watch. Activity has no replay.",
    auth_failed: "Check the provider and try hpi auth login <provider> again.",
    credential_not_found: "List the harness's saved credentials with: hpi auth list (-h <id|name> for another harness)",
  };
  const request =
    detail.code === "delivery_uncertain" &&
    detail.details &&
    typeof detail.details === "object" &&
    "requestId" in detail.details
      ? `\nRequest ID: ${plain(detail.details.requestId)}. Retry the same message with --request-id and this ID.`
      : "";
  // A rotation that could not be confirmed has still replaced the token: show it, or it is lost.
  const token =
    detail.code === "daemon_not_ready" && detail.details && typeof detail.details === "object" && "token" in detail.details
      ? `\nThe token was replaced. The new token:\n${plain(detail.details.token)}`
      : "";
  return `Error [${plain(detail.code)}]: ${plain(detail.message)}${request}${token}${hints[detail.code] ? `\n${hints[detail.code]}` : ""}`;
}
