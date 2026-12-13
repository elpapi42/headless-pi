import { randomUUID } from "node:crypto";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import type { ClientRequest, IncomingMessage } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { localDaemon } from "./paths.js";
import { validToken } from "./security.js";
import type { RedirectListener, SignInOutcome } from "./signin-callback.js";
import { HpiError, INSTANCE_HEADER, QUERY_ARGUMENTS, ROUTES } from "./protocol.js";
import type { Command } from "./protocol.js";
import type {
  Activity,
  ActivitySubscription,
  AuthInteraction,
  AuthPrompt,
  Client,
  DaemonInfo,
  ErrorInfo,
} from "./types.js";
/** Commands that change nothing: a failed request is safe to retry. */
const READS = new Set<Command>(["health", "harness.list", "conversation.list", "auth.list", "models.list", "mcp.list", "watch", "status"]);
/** Network errors raised before a request could reach the daemon. */
const UNREACHED = new Set(["ECONNREFUSED", "ENOENT", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);
const QUEUE_HIGH = 256;
const QUEUE_LOW = 64;
type ServerEvent = { event: string; id?: string; data: unknown };
/** Reads server-sent events from a response until it ends. */
async function* events(response: IncomingMessage): AsyncGenerator<ServerEvent> {
  response.setEncoding("utf8");
  let buffer = "";
  for await (const chunk of response as AsyncIterable<string>) {
    buffer += chunk.replace(/\r\n?/g, "\n");
    let end: number;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      let event = "message";
      let id: string | undefined;
      const data: string[] = [];
      for (const line of block.split("\n")) {
        if (!line || line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "event") event = value;
        else if (field === "id") id = value;
        else if (field === "data") data.push(value);
      }
      if (!data.length) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.join("\n"));
      } catch {
        throw new HpiError("protocol_mismatch", "Invalid event from the daemon");
      }
      yield { event, ...(id === undefined ? {} : { id }), data: parsed };
    }
  }
}
function errorFrom(info: unknown): HpiError {
  const value = (info ?? {}) as Partial<ErrorInfo>;
  return new HpiError(
    typeof value.code === "string" ? value.code : "operation_failed",
    typeof value.message === "string" ? value.message : "Operation failed",
    value.details,
  );
}
async function readJson(response: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of response as AsyncIterable<Buffer>) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    throw new HpiError("protocol_mismatch", "Invalid response from the daemon");
  }
}
/** An activity stream: `GET /v1/watch` as server-sent events, resumed after a dropped connection. */
class Subscription implements ActivitySubscription {
  private queue: Activity[] = [];
  private waiter?: () => void;
  private ended = false;
  private failure?: Error;
  private consumed = false;
  private request?: ClientRequest;
  private cursor?: string;
  /** Resolves when a full queue drained: the stream is not read meanwhile, so TCP slows the daemon down. */
  private drained?: () => void;
  constructor(
    private readonly connect: (resume?: string) => Promise<{ request: ClientRequest; response: IncomingMessage }>,
    private readonly recover: () => Promise<boolean>,
    private readonly forget: (subscription: Subscription) => void,
  ) {}
  async start(): Promise<void> {
    const { request, response } = await this.connect();
    this.attach(request, response);
  }
  private attach(request: ClientRequest, response: IncomingMessage): void {
    this.request = request;
    void this.pump(response);
  }
  private async pump(response: IncomingMessage): Promise<void> {
    try {
      for await (const item of events(response)) {
        if (this.ended) return;
        if (item.event === "activity") {
          this.cursor = item.id ?? this.cursor;
          this.queue.push(item.data as Activity);
          this.wake();
          if (this.queue.length >= QUEUE_HIGH)
            await new Promise<void>((resolve) => {
              this.drained = resolve;
            });
        } else if (item.event === "end") {
          const error = (item.data as { error?: ErrorInfo } | null)?.error;
          this.end(error ? errorFrom(error) : undefined);
          return;
        }
      }
    } catch {
      /* A dropped connection is handled below. */
    }
    if (this.ended) return;
    // The connection dropped without an `end`: resume after the last activity while the daemon is the same one.
    try {
      if (!(await this.recover())) return;
      const { request, response: next } = await this.connect(this.cursor);
      if (this.ended) {
        request.destroy();
        return;
      }
      this.attach(request, next);
    } catch (error) {
      this.end(error instanceof Error ? error : new HpiError("connection_lost", "Activity stream lost"));
    }
  }
  private wake(): void {
    this.waiter?.();
    this.waiter = undefined;
  }
  end(error?: Error): void {
    if (this.ended) return;
    this.ended = true;
    this.failure = error;
    if (error) this.queue = [];
    this.request?.destroy();
    this.forget(this);
    this.wake();
    this.drained?.();
  }
  async close(): Promise<void> {
    this.end();
    this.queue = [];
  }
  private async next(): Promise<IteratorResult<Activity>> {
    while (true) {
      if (this.failure) throw this.failure;
      const activity = this.queue.shift();
      if (activity) {
        if (this.queue.length <= QUEUE_LOW && this.drained) {
          this.drained();
          this.drained = undefined;
        }
        return { value: activity, done: false };
      }
      if (this.ended) return { value: undefined, done: true };
      await new Promise<void>((resolve) => {
        this.waiter = resolve;
      });
    }
  }
  [Symbol.asyncIterator](): AsyncIterator<Activity> {
    if (this.consumed)
      throw new HpiError("subscription_in_use", "A subscription supports one iterator");
    this.consumed = true;
    return {
      next: () => this.next(),
      return: async () => {
        await this.close();
        return { done: true, value: undefined };
      },
    };
  }
}
type InFlight = {
  request: ClientRequest;
  fail: (error: Error) => void;
  /** A write that may already have been accepted when the connection is lost. */
  write?: () => HpiError;
};
export class Connection implements Client {
  private base = "";
  private agent?: HttpAgent;
  private token?: string;
  private instance?: string;
  private closed = false;
  private heartbeat?: NodeJS.Timeout;
  private pinging = false;
  /** A restart or stop that this client asked for is under way: losing the daemon is expected, not a failure. */
  private expecting = false;
  private readonly inFlight = new Set<InFlight>();
  private readonly streams = new Set<Subscription>();
  private readonly prompts = new Set<AbortController>();
  /** The daemon's address was given (`url` or `HPI_URL`), so it may be on another machine. */
  private named = false;
  /** The connected daemon is this machine's own, however its address was found. */
  local = false;
  /**
   * `url` is the daemon's address; without it, `HPI_URL`, then the address the local daemon wrote in the runtime
   * directory. `local` uses only the local daemon's address.
   *
   * `token` is the daemon's token when it requires one. Without it, the local daemon's own token (written next to
   * its address) goes to the local daemon, and `HPI_TOKEN` to a daemon that `url` or `HPI_URL` names: the local
   * token is never sent anywhere else.
   */
  constructor(
    private readonly timeoutMs = 30000,
    private readonly options: { url?: string; token?: string; local?: boolean } = {},
  ) {}
  async open(): Promise<DaemonInfo> {
    const named = this.options.local ? undefined : (this.options.url ?? (process.env.HPI_URL || undefined));
    const local = named === undefined ? await localDaemon() : undefined;
    const url = named ?? local!.url;
    this.named = named !== undefined;
    this.token = this.options.token ?? (local ? local.token : process.env.HPI_TOKEN || undefined);
    if (this.token !== undefined && !validToken(this.token))
      throw new HpiError("invalid_token", "The daemon token is not a usable token");
    let parsed: URL;
    try {
      parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error();
    } catch {
      throw new HpiError("invalid_url", `The daemon address ${url} is not an http(s) URL`);
    }
    this.base = parsed.href.replace(/\/+$/, "");
    this.agent = parsed.protocol === "https:" ? new HttpsAgent({ keepAlive: false }) : new HttpAgent({ keepAlive: false });
    const info = await this.rpc<DaemonInfo>("health", {}, Math.min(this.timeoutMs, 3000));
    this.instance = info.instanceId;
    // A daemon reached by a given address is this machine's own when it is the one that wrote the local address file.
    this.local = local !== undefined || (await localDaemon().catch(() => undefined))?.instanceId === info.instanceId;
    // An idle client still learns that the daemon stopped or restarted, and closes, as a lost connection does.
    this.heartbeat = setInterval(() => {
      if (this.pinging || this.closed || this.expecting) return;
      this.pinging = true;
      void this.rpc<DaemonInfo>("health", {}, 4000)
        .then((now) => {
          if (now.instanceId !== this.instance && !this.expecting)
            throw new HpiError("daemon_restarted", "Daemon changed; reconnect and subscribe again");
        })
        .catch((error) => {
          if (this.expecting) return;
          this.fail(
            error instanceof HpiError && error.code === "daemon_restarted"
              ? error
              : new HpiError("connection_lost", "Daemon connection lost; reconnect and subscribe again"),
          );
        })
        .finally(() => {
          this.pinging = false;
        });
    }, 2000);
    this.heartbeat.unref();
    return info;
  }
  /** The URL and body of a command's request, from its arguments. */
  private build(command: Command, args: Record<string, unknown>): { url: string; body?: string } {
    const route = ROUTES[command];
    const url = new URL(this.base + route.path);
    const used = new Set<string>();
    for (const name of route.query) {
      const key = QUERY_ARGUMENTS[name] ?? name;
      const value = args[key];
      used.add(key);
      if (value === undefined) continue;
      // The query carries text: check each value's type here, as the daemon checks a JSON body.
      const valid =
        name === "conversation" || name === "limit"
          ? Number.isSafeInteger(value) && (value as number) >= 1
          : name === "tree" || name === "follow"
            ? typeof value === "boolean"
            : typeof value === "string";
      if (!valid) throw new HpiError("invalid_request", `Invalid ${key}`);
      url.searchParams.set(name, String(value));
    }
    let body: Record<string, unknown> | undefined;
    if (route.method === "POST") {
      body = {};
      for (const key of route.body) {
        used.add(key);
        if (args[key] !== undefined) body[key] = args[key];
      }
    }
    for (const key of Object.keys(args))
      if (!used.has(key) && args[key] !== undefined)
        throw new HpiError("invalid_request", `Unsupported argument ${key}`);
    return { url: url.href, ...(body ? { body: JSON.stringify(body) } : {}) };
  }
  /** Sends a request and resolves with the response's head. Errors before an answer arrive are classified. */
  private exchange(
    command: Command,
    args: Record<string, unknown>,
    options: { timeout?: number; accept?: string; headers?: Record<string, string> } = {},
  ): Promise<{ request: ClientRequest; response: IncomingMessage }> {
    if (this.closed) return Promise.reject(new HpiError("client_closed", "The SDK client is closed"));
    const { url, body } = this.build(command, args);
    const route = ROUTES[command];
    return new Promise((resolve, reject) => {
      const send = url.startsWith("https:") ? httpsRequest : httpRequest;
      const request = send(url, {
        method: route.method,
        agent: this.agent,
        headers: {
          accept: options.accept ?? "application/json",
          ...(this.token === undefined ? {} : { authorization: `Bearer ${this.token}` }),
          ...(this.instance ? { [INSTANCE_HEADER]: this.instance } : {}),
          ...(body === undefined
            ? {}
            : { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }),
          ...options.headers,
        },
      });
      let settled = false;
      const entry: InFlight = {
        request,
        ...(READS.has(command)
          ? {}
          : { write: () => this.uncertain(command, args, "Connection lost after the request may have been accepted") }),
        fail: (error) => {
          if (settled) return;
          settled = true;
          this.inFlight.delete(entry);
          clearTimeout(timer);
          request.destroy();
          reject(error);
        },
      };
      this.inFlight.add(entry);
      const timer =
        options.timeout && options.timeout > 0
          ? setTimeout(() => entry.fail(this.uncertain(command, args, "Request timed out")), options.timeout)
          : undefined;
      request.once("error", (error: NodeJS.ErrnoException) =>
        entry.fail(
          UNREACHED.has(error.code ?? "")
            ? new HpiError("daemon_unavailable", `The daemon at ${this.base} is not reachable`)
            : this.uncertain(command, args, "Daemon delivery could not be confirmed"),
        ),
      );
      request.once("response", (response) => {
        if (settled) {
          response.destroy();
          return;
        }
        settled = true;
        this.inFlight.delete(entry);
        clearTimeout(timer);
        resolve({ request, response });
      });
      request.end(body);
    });
  }
  /** A request whose outcome is unknown: reads are safe to retry; writes may have been accepted. */
  private uncertain(command: Command, args: Record<string, unknown>, message: string): HpiError {
    if (READS.has(command)) return new HpiError("daemon_unavailable", message);
    return new HpiError(
      "delivery_uncertain",
      message,
      command === "send" || (command === "conversation.create" && args.requestId !== undefined)
        ? { requestId: args.requestId }
        : undefined,
    );
  }
  /** A response's error, which closes the client when the daemon is another instance. */
  private async failure(response: IncomingMessage): Promise<HpiError> {
    const value = (await readJson(response).catch(() => null)) as { error?: ErrorInfo } | null;
    const error = value?.error
      ? errorFrom(value.error)
      : new HpiError("protocol_mismatch", `The daemon answered with HTTP ${response.statusCode}`);
    if (error.code === "daemon_restarted" && !this.expecting) this.fail(error);
    return error;
  }
  async rpc<T>(command: Command, args: Record<string, unknown>, timeout = this.timeoutMs): Promise<T> {
    const { request, response } = await this.exchange(command, args, { timeout });
    if (response.statusCode !== 200) throw await this.failure(response);
    const entry: InFlight = { request, fail: () => response.destroy() };
    this.inFlight.add(entry);
    try {
      return (await readJson(response)) as T;
    } catch (error) {
      if (this.closed) throw new HpiError("client_closed", "The SDK client is closed");
      throw error instanceof HpiError && error.code === "protocol_mismatch"
        ? error
        : this.uncertain(command, args, "The daemon's answer was cut off");
    } finally {
      this.inFlight.delete(entry);
    }
  }
  private fail(error: unknown): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    const failure = error instanceof Error ? error : new HpiError("connection_lost", "Daemon connection lost");
    for (const entry of [...this.inFlight])
      entry.fail(entry.write && failure instanceof HpiError && failure.code !== "client_closed" ? entry.write() : failure);
    this.inFlight.clear();
    for (const stream of [...this.streams]) stream.end(failure);
    this.streams.clear();
    for (const prompt of this.prompts) prompt.abort();
    this.prompts.clear();
    this.agent?.destroy();
  }
  async close(): Promise<void> {
    if (this.closed) return;
    for (const stream of [...this.streams]) stream.end();
    this.streams.clear();
    this.fail(new HpiError("client_closed", "The SDK client is closed"));
  }
  readonly health: Client["health"] = () => this.rpc("health", {});
  /**
   * Sends a command that ends the daemon, then runs `settle` while losing the daemon is expected. The answer may be
   * lost when the daemon ends quickly; what `settle` observes decides.
   */
  private async ending<T>(command: Command, args: Record<string, unknown>, settle: (answer: unknown) => Promise<T>): Promise<T> {
    this.expecting = true;
    try {
      const answer = await this.rpc(command, args).catch((error: unknown) => {
        if (error instanceof HpiError && error.code === "delivery_uncertain" && command !== "daemon.token") return undefined;
        throw error;
      });
      const gone =
        command === "daemon.stop"
          ? new HpiError("connection_lost", "The daemon stopped")
          : new HpiError("daemon_restarted", "Daemon restarted; subscribe again");
      for (const stream of [...this.streams]) stream.end(gone);
      return await settle(answer);
    } finally {
      this.expecting = false;
    }
  }
  /** Waits for a daemon instance other than `before` that has recovered its harnesses, and continues with it. */
  private async replaced(before: string | undefined, deadline: number): Promise<DaemonInfo> {
    while (true) {
      if (this.closed) throw new HpiError("client_closed", "The SDK client is closed");
      const info = await this.rpc<DaemonInfo>("health", {}, 2000).catch(() => undefined);
      if (info && info.instanceId !== before && !info.recovering) {
        this.instance = info.instanceId;
        return info;
      }
      if (Date.now() >= deadline)
        throw new HpiError("daemon_not_ready", "The daemon was asked to restart, but no new instance became ready in time");
      await new Promise((done) => setTimeout(done, 150));
    }
  }
  readonly daemon: Client["daemon"] = {
    restart: (options = {}) => {
      const deadline = Date.now() + (options.timeoutMs ?? 60000);
      const before = this.instance;
      return this.ending("daemon.restart", {}, async () => {
        const info = await this.replaced(before, deadline);
        if (info.errors.length)
          throw new HpiError("recovery_failed", "The daemon restarted, but some harnesses failed recovery", { errors: info.errors });
        return info;
      });
    },
    stop: async (options = {}) => {
      const deadline = Date.now() + (options.timeoutMs ?? 60000);
      const result = await this.ending("daemon.stop", {}, async () => {
        // Stopped means it no longer answers: its service's removal completes on its machine.
        for (let misses = 0; misses < 3; ) {
          if (this.closed) throw new HpiError("client_closed", "The SDK client is closed");
          misses = (await this.rpc("health", {}, 2000).then(() => true, () => false)) ? 0 : misses + 1;
          if (misses < 3 && Date.now() >= deadline)
            throw new HpiError("daemon_still_running", "The daemon was asked to stop, but it still answers");
          await new Promise((done) => setTimeout(done, 150));
        }
        return { stopped: true as const };
      });
      await this.close();
      return result;
    },
    token: (options = {}) => {
      if (!options.rotate) return this.rpc("daemon.token", {});
      const deadline = Date.now() + (options.timeoutMs ?? 60000);
      const before = this.instance;
      return this.ending("daemon.token", { rotate: true }, async (answer) => {
        const result = answer as { token: string; rotated: boolean };
        this.token = result.token;
        try {
          await this.replaced(before, deadline);
        } catch (error) {
          // The new token is already saved on the daemon's machine: never lose it with the error.
          if (error instanceof HpiError && error.code === "daemon_not_ready")
            throw new HpiError(error.code, error.message, { token: result.token });
          throw error;
        }
        return result;
      });
    },
  };
  readonly harnesses: Client["harnesses"] = {
    // A relative path is relative to this process's directory, which only this machine's own daemon can see.
    start: (ref, options = {}) =>
      this.rpc("harness.start", { ref, ...options, ...(this.local ? { baseDir: process.cwd() } : {}) }),
    list: () => this.rpc("harness.list", {}),
    stop: (ref) => this.rpc("harness.stop", { ref }),
    destroy: (ref) => this.rpc("harness.destroy", { ref }),
    reload: (ref) => this.rpc("harness.reload", { ref }),
  };
  readonly conversations: Client["conversations"] = {
    create: (ref, options) => this.rpc("conversation.create", { ref, ...options }),
    configure: (ref, conversationId, options) =>
      this.rpc("conversation.configure", { ref, conversationId, ...options }),
    list: (ref, options = {}) => this.rpc("conversation.list", { ref, ...options }),
  };
  readonly send: Client["send"] = (ref, conversationId, message, options = {}) =>
    this.rpc(
      "send",
      { ref, conversationId, message, ...options, requestId: options.requestId ?? randomUUID() },
      options.wait ? 0 : undefined,
    );
  readonly compact: Client["compact"] = (ref, conversationId, options = {}) =>
    this.rpc("compact", { ref, conversationId, ...options }, options.wait ? 0 : undefined);
  readonly status: Client["status"] = (ref, conversationId, options = {}) =>
    this.rpc("status", { ref, conversationId, ...options }, options.wait ? 0 : undefined);
  readonly abort: Client["abort"] = (ref, conversationId, options = {}) =>
    this.rpc("abort", { ref, conversationId, ...options }, 0);
  readonly watch: Client["watch"] = async (ref, options = {}) => {
    const args = { ref, ...options };
    const connect = async (resume?: string) => {
      const opened = await this.exchange("watch", args, {
        accept: "text/event-stream",
        ...(resume ? { headers: { "last-event-id": resume } } : {}),
      });
      if (opened.response.statusCode !== 200) throw await this.failure(opened.response);
      return opened;
    };
    const subscription: Subscription = new Subscription(
      connect,
      async () => {
        if (this.closed) return false;
        if (this.expecting) throw new HpiError("daemon_restarted", "Daemon restarted; subscribe again");
        const info = await this.rpc<DaemonInfo>("health", {}, 4000).catch((error: unknown) => {
          // The daemon is gone: the whole client fails, as when its connection is lost.
          const lost = new HpiError("connection_lost", "Daemon connection lost; reconnect and subscribe again");
          this.fail(error instanceof HpiError && error.code === "client_closed" ? error : lost);
          throw lost;
        });
        if (info.instanceId === this.instance) return true;
        const error = new HpiError("daemon_restarted", "Daemon changed; reconnect and subscribe again");
        this.fail(error);
        throw error;
      },
      (item) => this.streams.delete(item),
    );
    this.streams.add(subscription);
    try {
      await subscription.start();
      return subscription;
    } catch (error) {
      subscription.end();
      throw error;
    }
  };
  readonly auth: Client["auth"] = {
    login: (ref, provider, interaction, options = {}) =>
      this.interactive("auth.login", { ref, provider, ...options }, interaction),
    list: (ref) => this.rpc("auth.list", { ref }),
    logout: (ref, provider) => this.rpc("auth.logout", { ref, provider }),
  };
  readonly models: Client["models"] = {
    list: (ref, options = {}) => this.rpc("models.list", { ref, ...options }),
  };
  /**
   * Runs a sign-in, whose answer is a stream of events: progress for `interaction.notify`, prompts for
   * `interaction.prompt`, then the result. Aborting `interaction.signal` closes the stream, which cancels it.
   *
   * A browser sign-in ends with a redirect to loopback, which is the browser's machine. When the daemon's address
   * was given, it may be elsewhere, so this client also listens where the sign-in link sends the browser, and
   * answers the daemon's prompt for the pasted address with the address the browser asked for.
   */
  private async interactive<T>(
    command: "auth.login" | "mcp.add" | "mcp.login",
    args: Record<string, unknown>,
    interaction: AuthInteraction,
  ): Promise<T> {
    if (interaction.signal?.aborted) throw new HpiError("auth_cancelled", "Authentication cancelled");
    const { request, response } = await this.exchange(command, args, { accept: "text/event-stream" });
    if (response.statusCode !== 200) throw await this.failure(response);
    let cancelled = false;
    const cancel = () => {
      cancelled = true;
      request.destroy();
    };
    interaction.signal?.addEventListener("abort", cancel, { once: true });
    const prompts = new Map<string, AbortController>();
    let loginId = "";
    let listener: RedirectListener | undefined;
    let outcome: SignInOutcome | undefined;
    /** The open prompt for a pasted address. */
    let paste: string | undefined;
    /** The address a browser asked for before the daemon prompted for it. */
    let caught: string | undefined;
    const answer = (promptId: string, address: string) => {
      // Withdraw the question from the person first: its answer is here.
      prompts.get(promptId)?.abort();
      void this.rpc("auth.answer", { loginId, promptId, answer: address }).catch(() => {});
    };
    const redirected = (address: string) => {
      if (paste === undefined) caught = address;
      else {
        answer(paste, address);
        paste = undefined;
      }
    };
    try {
      for await (const item of events(response)) {
        const data = item.data as Record<string, unknown>;
        if (item.event === "login") loginId = String(data.loginId);
        else if (item.event === "auth") {
          if (this.named && data.type === "auth_url" && typeof data.url === "string") {
            // Listen before the person sees the link: a fast browser must not be missed.
            await listener?.finish({ ok: false, message: "The sign-in started again" });
            caught = undefined;
            const { listenForRedirect } = await import("./signin-callback.js");
            listener = await listenForRedirect(data.url, redirected);
          }
          interaction.notify(data as never);
        } else if (item.event === "prompt.cancel") {
          const promptId = String(data.promptId);
          if (paste === promptId) paste = undefined;
          prompts.get(promptId)?.abort();
          prompts.delete(promptId);
        } else if (item.event === "prompt") {
          const promptId = String(data.promptId);
          // The prompt may come before the link, so before there is a listener.
          if (this.named && (data.prompt as AuthPrompt).type === "manual_code") {
            if (caught !== undefined) {
              answer(promptId, caught);
              caught = undefined;
              continue;
            }
            paste = promptId;
          }
          const controller = new AbortController();
          prompts.set(promptId, controller);
          this.prompts.add(controller);
          void Promise.resolve()
            .then(() => interaction.prompt({ ...(data.prompt as AuthPrompt), signal: controller.signal }))
            .then(
              (answer) => this.rpc("auth.answer", { loginId, promptId, answer }),
              () => (controller.signal.aborted ? undefined : this.rpc("auth.cancel", { loginId })),
            )
            .catch(() => {})
            .finally(() => {
              prompts.delete(promptId);
              this.prompts.delete(controller);
            });
        } else if (item.event === "result") {
          outcome = { ok: true };
          return data as T;
        } else if (item.event === "error") {
          const failure = errorFrom(data);
          outcome = { ok: false, message: failure.message };
          throw failure;
        }
      }
    } catch (error) {
      if (!(error instanceof HpiError) || error.code === "protocol_mismatch") {
        if (cancelled) throw new HpiError("auth_cancelled", "Authentication cancelled");
        if (this.closed) throw new HpiError("client_closed", "The SDK client is closed");
      }
      if (error instanceof HpiError) throw error;
      throw new HpiError("connection_lost", "The sign-in's connection to the daemon was lost");
    } finally {
      interaction.signal?.removeEventListener("abort", cancel);
      for (const controller of prompts.values()) controller.abort();
      await listener
        ?.finish(outcome ?? { ok: false, message: cancelled ? "Authentication cancelled" : "The sign-in's connection to the daemon was lost" })
        .catch(() => {});
    }
    if (cancelled) throw new HpiError("auth_cancelled", "Authentication cancelled");
    if (this.closed) throw new HpiError("client_closed", "The SDK client is closed");
    throw new HpiError("connection_lost", "The sign-in's connection to the daemon was lost");
  }
  readonly mcp: Client["mcp"] = {
    list: (ref) => this.rpc("mcp.list", { ref }),
    add: (ref, name, server, interaction, options = {}) =>
      this.interactive("mcp.add", { ref, name, server, ...options }, interaction),
    login: (ref, name, interaction, options = {}) =>
      this.interactive("mcp.login", { ref, name, ...options }, interaction),
    logout: (ref, name) => this.rpc("mcp.logout", { ref, name }, 0),
    describe: (ref, name, description) => this.rpc("mcp.describe", { ref, name, description }, 0),
    remove: (ref, name) => this.rpc("mcp.remove", { ref, name }, 0),
    reconnect: (ref, name) =>
      this.rpc("mcp.reconnect", { ref, ...(name === undefined ? {} : { name }) }, 0),
  };
}
/**
 * Connects to a daemon: `url`, then `HPI_URL`, then the address the local daemon wrote in this user's runtime
 * directory. A daemon that requires a token gets `token`, then `HPI_TOKEN`; the local daemon needs neither, because
 * it writes its token next to its address.
 */
export async function connect(
  options: {
    url?: string;
    token?: string;
    timeoutMs?: number;
  } = {},
): Promise<Client> {
  const client = new Connection(options.timeoutMs, {
    ...(options.url === undefined ? {} : { url: options.url }),
    ...(options.token === undefined ? {} : { token: options.token }),
  });
  try {
    await client.open();
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}
