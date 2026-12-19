import { THINKING_LEVELS } from "./types.js";
import type { ErrorInfo, ExtensionSelection, ThinkingLevel } from "./types.js";
/** The daemon's default listen address. Clients on the same machine find the address in the runtime directory. */
export const DEFAULT_LISTEN = "127.0.0.1:24744";
/** The largest request body the daemon reads. A message is at most 1 MB. */
export const MAX_BODY_BYTES = 32 * 1024 * 1024;
/** The largest activity one event or page item carries. */
export const MAX_EVENT_BYTES = 32 * 1024 * 1024;
/** The response header naming the daemon instance; a request that names another instance gets `daemon_restarted`. */
export const INSTANCE_HEADER = "hpi-instance";
/**
 * One HTTP route per command, named like the CLI command. Targets go in the query (`harness`, `conversation`,
 * `workspace`); a `GET` also takes its options there, and a `POST` takes them in a JSON body. `stream` routes answer
 * with server-sent events.
 */
export type Route = {
  method: "GET" | "POST";
  path: string;
  query: readonly string[];
  body: readonly string[];
  stream?: true;
};
const get = (path: string, query: readonly string[] = []): Route => ({ method: "GET", path, query, body: [] });
const post = (path: string, query: readonly string[], body: readonly string[] = [], stream?: true): Route => ({
  method: "POST",
  path,
  query,
  body,
  ...(stream ? { stream } : {}),
});
export const ROUTES = {
  health: get("/v1/health"),
  "daemon.restart": post("/v1/daemon/restart", []),
  "daemon.stop": post("/v1/daemon/stop", []),
  "daemon.token": post("/v1/daemon/token", [], ["rotate"]),
  "harness.list": get("/v1/harness/list"),
  "harness.start": post("/v1/harness/start", [], ["ref", "name", "baseDir"]),
  "harness.stop": post("/v1/harness/stop", ["harness"]),
  "harness.destroy": post("/v1/harness/destroy", ["harness"]),
  "harness.reload": post("/v1/harness/reload", ["harness"]),
  "conversation.list": get("/v1/conversation/list", ["harness", "limit", "cursor"]),
  "conversation.create": post("/v1/conversation/create", ["harness"], ["model", "thinkingLevel", "fork", "at", "extensions", "requestId"]),
  "conversation.configure": post("/v1/conversation/configure", ["harness", "conversation"], ["extensions", "model", "thinkingLevel"]),
  send: post("/v1/send", ["harness", "conversation"], ["message", "requestId", "whenBusy", "whenIdle", "wait"]),
  watch: get("/v1/watch", ["harness", "conversation", "tree", "from", "follow"]),
  status: get("/v1/status", ["harness", "conversation", "tree", "wait"]),
  compact: post("/v1/compact", ["harness", "conversation"], ["instructions", "wait"]),
  abort: post("/v1/abort", ["harness", "conversation"], ["background"]),
  "models.list": get("/v1/models", ["harness", "provider"]),
  "auth.list": get("/v1/auth/list", ["harness"]),
  "auth.login": post("/v1/auth/login", ["harness"], ["provider", "account"], true),
  "auth.logout": post("/v1/auth/logout", ["harness"], ["provider"]),
  "auth.answer": post("/v1/auth/answer", [], ["loginId", "promptId", "answer"]),
  "auth.cancel": post("/v1/auth/cancel", [], ["loginId"]),
  "mcp.list": get("/v1/mcp/list", ["harness"]),
  "mcp.add": post("/v1/mcp/add", ["harness"], ["name", "server", "login", "device"], true),
  "mcp.login": post("/v1/mcp/login", ["harness"], ["name", "device"], true),
  "mcp.logout": post("/v1/mcp/logout", ["harness"], ["name"]),
  "mcp.describe": post("/v1/mcp/describe", ["harness"], ["name", "description"]),
  "mcp.remove": post("/v1/mcp/remove", ["harness"], ["name"]),
  "mcp.reconnect": post("/v1/mcp/reconnect", ["harness"], ["name"]),
} as const satisfies Record<string, Route>;
export type Command = keyof typeof ROUTES;
/** Query parameters that name a command argument differently: the CLI's `-h` and `-c`. */
export const QUERY_ARGUMENTS: Record<string, string> = { harness: "ref", conversation: "conversationId" };
const INTEGER_QUERY = new Set(["conversation", "limit"]);
const BOOLEAN_QUERY = new Set(["tree", "follow"]);
/** A query parameter's value as its command argument: integers and booleans are parsed strictly. */
export function queryValue(name: string, value: string): unknown {
  if (INTEGER_QUERY.has(name)) {
    if (!/^[1-9][0-9]{0,15}$/.test(value)) throw new HpiError("invalid_request", `Invalid ${name}`);
    return Number(value);
  }
  if (BOOLEAN_QUERY.has(name)) {
    if (value !== "true" && value !== "false") throw new HpiError("invalid_request", `${name} must be true or false`);
    return value === "true";
  }
  return value;
}
/** The HTTP status of an error. The error's code is what counts; the status follows it. */
export function statusFor(code: string): number {
  if (code === "invalid_request" || code === "invalid_cursor" || code.startsWith("invalid_")) return 400;
  if (code === "unauthorized") return 401;
  if (code === "forbidden_host" || code === "forbidden_origin") return 403;
  if (code.endsWith("_not_found")) return 404;
  if (code === "method_not_allowed") return 405;
  if (code === "request_too_large") return 413;
  if (code.endsWith("_limit")) return 429;
  if (code === "not_supported") return 501;
  if (
    [
      "conversation_busy",
      "conversation_idle",
      "harness_stopped",
      "name_conflict",
      "daemon_restarted",
      "auth_in_progress",
      "subscription_in_use",
      "daemon_restarting",
      "token_not_required",
    ].includes(code)
  )
    return 409;
  return 500;
}
export class HpiError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "HpiError";
  }
  toJSON(): ErrorInfo {
    return {
      code: this.code,
      message: this.message,
      ...(this.details === undefined ? {} : { details: this.details }),
    };
  }
}
export function errorInfo(error: unknown): ErrorInfo {
  if (error instanceof HpiError) return error.toJSON();
  const name = error instanceof Error ? error.name : "";
  const codes: Record<string, string> = {
    ConversationBusy: "conversation_busy",
    ConversationIdle: "conversation_idle",
    ReadOnlySession: "harness_stopped",
    SessionFailed: "storage_failed",
  };
  return {
    code: codes[name] ?? "operation_failed",
    message: error instanceof Error ? error.message : "Operation failed",
  };
}
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new HpiError("invalid_request", "Expected an object");
  return value as Record<string, unknown>;
}
export function textField(value: unknown, name: string, max = 65536): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > max ||
    value.includes("\0")
  )
    throw new HpiError("invalid_request", `Invalid ${name}`);
  return value;
}
export function thinkingLevelField(value: unknown): ThinkingLevel {
  if (!(THINKING_LEVELS as readonly unknown[]).includes(value))
    throw new HpiError(
      "invalid_thinking_level",
      `Unknown thinking level ${JSON.stringify(value)}. Use one of: ${THINKING_LEVELS.join(", ")}.`,
    );
  return value as ThinkingLevel;
}
export function idField(value: unknown, name = "conversationId"): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1)
    throw new HpiError("invalid_request", `Invalid ${name}`);
  return value as number;
}
export function optionalBoolean(value: unknown, name: string): boolean {
  if (value !== undefined && typeof value !== "boolean")
    throw new HpiError("invalid_request", `Invalid ${name}`);
  return value === true;
}
export function extensionNames(value: unknown, name: string): string[] {
  if (!Array.isArray(value))
    throw new HpiError(
      "invalid_request",
      `${name} must be an array of extension names`,
    );
  return [
    ...new Set(
      value.map((item) => textField(item, `${name} extension name`, 1024)),
    ),
  ];
}
export function extensionSelection(
  value: unknown,
): ExtensionSelection | null | undefined {
  if (value === undefined || value === null) return value;
  const selection = record(value);
  for (const key of Object.keys(selection))
    if (key !== "add" && key !== "remove")
      throw new HpiError(
        "invalid_request",
        `Unsupported extension selection field ${key}`,
      );
  return {
    ...(selection.add === undefined
      ? {}
      : { add: extensionNames(selection.add, "add") }),
    ...(selection.remove === undefined
      ? {}
      : { remove: extensionNames(selection.remove, "remove") }),
  };
}
