import { randomUUID } from "node:crypto";
import { Dealer } from "zeromq";
import { endpoint, validateEndpoint } from "./paths.js";
import { decode, encode, HpiError, VERSION } from "./protocol.js";
import type { Command, Frame } from "./protocol.js";
import type {
  Activity,
  ActivitySubscription,
  AuthInteraction,
  AuthPrompt,
  Client,
  DaemonInfo,
} from "./types.js";
class Subscription implements ActivitySubscription {
  private queue: Activity[] = [];
  private wakePending = true;
  private waiter?: () => void;
  private ended = false;
  private failure?: Error;
  private consumed = false;
  private tail: Promise<unknown> = Promise.resolve();
  constructor(
    private readPage: () => Promise<{ items: Activity[]; done: boolean }>,
    private unsubscribe: () => Promise<void>,
  ) {}
  wake(): void {
    this.wakePending = true;
    this.waiter?.();
    this.waiter = undefined;
  }
  end(error?: Error): void {
    this.ended = true;
    this.failure = error;
    if (error) this.queue = [];
    this.wake();
  }
  async close(): Promise<void> {
    const ended = this.ended;
    this.end();
    this.queue = [];
    if (!ended) await this.unsubscribe();
  }
  private async next(): Promise<IteratorResult<Activity>> {
    while (true) {
      if (this.failure) throw this.failure;
      const activity = this.queue.shift();
      if (activity) return { value: activity, done: false };
      if (this.ended) return { value: undefined, done: true };
      if (!this.wakePending)
        await new Promise<void>((resolve) => {
          this.waiter = resolve;
        });
      if (this.ended) continue;
      // A notification received during the RPC remains pending, including an empty replay-to-live transition.
      this.wakePending = false;
      try {
        const page = await this.readPage();
        if (this.ended) continue;
        this.queue = page.items;
        if (page.done) {
          this.end();
        } else if (page.items.length) this.wakePending = true;
      } catch (error) {
        this.end(
          error instanceof Error ? error : new Error("Activity read failed"),
        );
        void this.unsubscribe().catch(() => {});
      }
    }
  }
  [Symbol.asyncIterator](): AsyncIterator<Activity> {
    if (this.consumed)
      throw new HpiError(
        "subscription_in_use",
        "A subscription supports one iterator",
      );
    this.consumed = true;
    return {
      next: () => {
        const next = this.tail.then(() => this.next());
        this.tail = next.catch(() => {});
        return next;
      },
      return: async () => {
        await this.close();
        return { done: true, value: undefined };
      },
    };
  }
}
type Pending = {
  resolve: (value: any) => void;
  reject: (error: unknown) => void;
  timer?: NodeJS.Timeout;
  command: Command;
  args: Record<string, unknown>;
};
export class Connection implements Client {
  private readonly socket = new Dealer({
    routingId: randomUUID(),
    immediate: true,
    linger: 0,
    sendTimeout: 1000,
    heartbeatInterval: 1000,
    heartbeatTimeout: 5000,
  });
  private readonly pending = new Map<string, Pending>();
  private readonly streams = new Map<string, Subscription>();
  private readonly interactions = new Map<string, AuthInteraction>();
  private readonly prompts = new Map<string, AbortController>();
  private instance?: string;
  private session?: string;
  private closed = false;
  private heartbeat?: NodeJS.Timeout;
  private pinging = false;
  private sendTail: Promise<void> = Promise.resolve();
  constructor(private readonly timeoutMs = 30000) {}
  async open(): Promise<DaemonInfo> {
    await validateEndpoint();
    this.socket.connect(endpoint());
    void this.receive();
    void this.monitor();
    const info = await this.rpc<
      DaemonInfo & {
        clientSessionId: string;
      }
    >("health", {}, Math.min(this.timeoutMs, 3000));
    this.instance = info.instanceId;
    this.session = info.clientSessionId;
    this.heartbeat = setInterval(() => {
      if (this.pinging || this.closed) return;
      this.pinging = true;
      void this.rpc<
        DaemonInfo & {
          clientSessionId: string;
        }
      >("health", {}, 4000)
        .then((info) => {
          if (info.clientSessionId !== this.session)
            throw new HpiError(
              "connection_lost",
              "Daemon ended this client session; reconnect and subscribe again",
            );
        })
        .catch((error) => this.fail(error))
        .finally(() => {
          this.pinging = false;
        });
    }, 2000);
    this.heartbeat.unref();
    return info;
  }
  async rpc<T>(
    command: Command,
    args: Record<string, unknown>,
    timeout = this.timeoutMs,
    id = randomUUID(),
  ): Promise<T> {
    if (this.closed)
      throw new HpiError("client_closed", "The SDK client is closed");
    if (this.pending.size >= 128)
      throw new HpiError("request_limit", "Too many outstanding requests");
    const body = encode({
      v: VERSION,
      id,
      instance: this.instance,
      command,
      args,
    });
    const promise = new Promise<T>((resolve, reject) => {
      const item: Pending = { resolve, reject, command, args };
      if (timeout > 0)
        item.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(this.uncertain(item, "Request timed out"));
        }, timeout);
      this.pending.set(id, item);
    });
    this.sendTail = this.sendTail
      .catch(() => {})
      .then(async () => {
        if (!this.pending.has(id)) return;
        try {
          await this.socket.send(body);
        } catch {
          const item = this.pending.get(id);
          if (item) {
            this.pending.delete(id);
            clearTimeout(item.timer);
            item.reject(
              this.uncertain(item, "Daemon delivery could not be confirmed"),
            );
          }
        }
      });
    return promise;
  }
  private uncertain(item: Pending, message: string): HpiError {
    if (
      [
        "health",
        "harness.list",
        "conversation.list",
        "auth.list",
        "models.list",
        "mcp.list",
        "watch",
        "unwatch",
        "watch.next",
      ].includes(item.command)
    )
      return new HpiError("daemon_unavailable", message);
    return new HpiError(
      "delivery_uncertain",
      message,
      item.command === "send" || (item.command === "conversation.create" && item.args.requestId !== undefined)
        ? { requestId: item.args.requestId } : undefined,
    );
  }
  private async receive(): Promise<void> {
    try {
      for await (const [buffer] of this.socket) {
        if (!buffer) continue;
        const value = decode(buffer);
        if (
          value.v !== VERSION ||
          typeof value.instance !== "string" ||
          typeof value.type !== "string"
        )
          throw new HpiError("protocol_mismatch", "Invalid Headless Pi response");
        if (this.instance && value.instance !== this.instance)
          throw new HpiError(
            "daemon_restarted",
            "Daemon changed; reconnect and subscribe again",
          );
        const frame = value as unknown as Frame;
        if (frame.type === "response") {
          const item = this.pending.get(frame.id);
          if (!item) continue;
          this.pending.delete(frame.id);
          clearTimeout(item.timer);
          if (frame.error)
            item.reject(
              new HpiError(
                frame.error.code,
                frame.error.message,
                frame.error.details,
              ),
            );
          else item.resolve(frame.result);
        } else if (frame.type === "subscription.ready")
          this.streams.get(frame.subscriptionId)?.wake();
        else if (frame.type === "subscription.end") {
          const stream = this.streams.get(frame.subscriptionId);
          this.streams.delete(frame.subscriptionId);
          stream?.end(
            frame.error
              ? new HpiError(frame.error.code, frame.error.message)
              : undefined,
          );
        } else if (frame.type === "auth.event")
          this.interactions.get(frame.id)?.notify(frame.event);
        else if (frame.type === "auth.prompt.cancel") {
          this.prompts.get(frame.promptId)?.abort();
          this.prompts.delete(frame.promptId);
        } else if (frame.type === "auth.prompt") {
          const interaction = this.interactions.get(frame.id);
          if (!interaction) continue;
          const controller = new AbortController();
          this.prompts.set(frame.promptId, controller);
          void Promise.resolve()
            .then(() =>
              interaction.prompt({
                ...(frame.prompt as AuthPrompt),
                signal: controller.signal,
              }),
            )
            .then(
              (answer) =>
                this.rpc("auth.answer", { promptId: frame.promptId, answer }),
              () =>
                controller.signal.aborted
                  ? undefined
                  : this.rpc("auth.cancel", { loginId: frame.id }),
            )
            .catch(() => {})
            .finally(() => this.prompts.delete(frame.promptId));
        }
      }
      if (!this.closed)
        this.fail(
          new HpiError(
            "connection_lost",
            "Daemon connection ended; reconnect and subscribe again",
          ),
        );
    } catch (error) {
      if (!this.closed) this.fail(error);
    }
  }
  private async monitor(): Promise<void> {
    try {
      for await (const event of this.socket.events) {
        if (event.type === "disconnect" && !this.closed) {
          this.fail(
            new HpiError(
              "connection_lost",
              "Daemon disconnected; reconnect and subscribe again",
            ),
          );
          break;
        }
      }
    } catch {
      /* Socket close also closes its observer. */
    }
  }
  private fail(error: unknown): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat);
    const failure =
      error instanceof Error
        ? error
        : new HpiError("connection_lost", "Daemon connection lost");
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(
        item.command === "send"
          ? this.uncertain(
              item,
              "Connection lost after submission may have been accepted",
            )
          : failure,
      );
    }
    this.pending.clear();
    for (const stream of this.streams.values()) stream.end(failure);
    this.streams.clear();
    for (const prompt of this.prompts.values()) prompt.abort();
    this.prompts.clear();
    this.socket.close();
  }
  async close(): Promise<void> {
    if (this.closed) return;
    await this.rpc("unwatch", { all: true }, 1000).catch(() => {});
    for (const stream of this.streams.values()) stream.end();
    this.streams.clear();
    this.fail(new HpiError("client_closed", "The SDK client is closed"));
  }
  readonly harnesses: Client["harnesses"] = {
    start: (ref, options = {}) =>
      this.rpc("harness.start", { ref, ...options, baseDir: process.cwd() }),
    list: () => this.rpc("harness.list", {}),
    stop: (ref) => this.rpc("harness.stop", { ref }),
    destroy: (ref) => this.rpc("harness.destroy", { ref }),
  };
  readonly conversations: Client["conversations"] = {
    create: (ref, options) =>
      this.rpc("conversation.create", { ref, ...options }),
    configure: (ref, conversationId, options) =>
      this.rpc("conversation.configure", { ref, conversationId, ...options }),
    list: (ref, options = {}) =>
      this.rpc("conversation.list", { ref, ...options }),
  };
  readonly send: Client["send"] = (
    ref,
    conversationId,
    message,
    options = {},
  ) =>
    this.rpc(
      "send",
      {
        ref,
        conversationId,
        message,
        ...options,
        requestId: options.requestId ?? randomUUID(),
      },
      options.wait ? 0 : undefined,
    );
  readonly compact: Client["compact"] = (ref, conversationId, options = {}) =>
    this.rpc(
      "compact",
      { ref, conversationId, ...options },
      options.wait ? 0 : undefined,
    );
  readonly abort: Client["abort"] = (ref, conversationId, options = {}) =>
    this.rpc("abort", { ref, conversationId, ...options }, 0);
  readonly watch: Client["watch"] = async (ref, options = {}) => {
    const subscriptionId = randomUUID();
    const subscription = new Subscription(
      async () => {
        const page = await this.rpc<{ items: Activity[]; done: boolean }>(
          "watch.next",
          { subscriptionId },
        );
        if (page.done) this.streams.delete(subscriptionId);
        return page;
      },
      async () => {
        this.streams.delete(subscriptionId);
        if (!this.closed) await this.rpc("unwatch", { subscriptionId });
      },
    );
    this.streams.set(subscriptionId, subscription);
    try {
      await this.rpc("watch", { ref, ...options, subscriptionId });
      return subscription;
    } catch (error) {
      this.streams.delete(subscriptionId);
      subscription.end();
      throw error;
    }
  };
  readonly auth: Client["auth"] = {
    login: (provider, interaction, options = {}) =>
      this.interactive("auth.login", { provider, ...options }, interaction),
    list: () => this.rpc("auth.list", {}),
    logout: (provider) => this.rpc("auth.logout", { provider }),
  };
  readonly models: Client["models"] = {
    list: (options = {}) => this.rpc("models.list", { ...options }),
  };
  /** Runs a command that may prompt through `interaction`, which a cancel ends on the daemon too. */
  private async interactive<T>(
    command: "auth.login" | "mcp.add" | "mcp.login",
    args: Record<string, unknown>,
    interaction: AuthInteraction,
  ): Promise<T> {
    if (interaction.signal?.aborted)
      throw new HpiError("auth_cancelled", "Authentication cancelled");
    const id = randomUUID();
    this.interactions.set(id, interaction);
    const cancel = () => {
      void this.rpc("auth.cancel", { loginId: id }).catch(() => {});
    };
    interaction.signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await this.rpc(command, args, 0, id);
    } finally {
      this.interactions.delete(id);
      interaction.signal?.removeEventListener("abort", cancel);
    }
  }
  readonly mcp: Client["mcp"] = {
    list: (workspace) => this.rpc("mcp.list", { workspace }),
    add: (workspace, name, server, interaction, options = {}) =>
      this.interactive("mcp.add", { workspace, name, server, ...options }, interaction),
    login: (workspace, name, interaction, options = {}) =>
      this.interactive("mcp.login", { workspace, name, ...options }, interaction),
    logout: (workspace, name) => this.rpc("mcp.logout", { workspace, name }, 0),
    remove: (workspace, name) => this.rpc("mcp.remove", { workspace, name }, 0),
    reconnect: (workspace, name) =>
      this.rpc("mcp.reconnect", { workspace, ...(name === undefined ? {} : { name }) }, 0),
  };
}
export async function connect(
  options: {
    timeoutMs?: number;
  } = {},
): Promise<Client> {
  const client = new Connection(options.timeoutMs);
  try {
    await client.open();
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}
