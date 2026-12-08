import { randomUUID } from "node:crypto";
import { chmod, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { Router } from "zeromq";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { MutableModels } from "@earendil-works/pi-ai";
import {
  encode,
  errorInfo,
  idField,
  MAX_QUEUE_BYTES,
  MAX_QUEUE_ITEMS,
  optionalBoolean,
  parseRequest,
  HpiError,
  textField,
  VERSION,
} from "../protocol.js";
import type { Frame, Request } from "../protocol.js";
import { endpoint, prepareRuntimeDirectory } from "../paths.js";
import type {
  ConversationConfiguration,
  ConversationOptions,
  ErrorInfo,
} from "../types.js";
import {
  accountProvider,
  accountRef,
  isAccount,
  restoreAccounts,
} from "./accounts.js";
import { Credentials } from "./auth.js";
import { McpHost } from "./builtins/mcp/host.js";
import {
  addServer,
  listServers,
  loginServer,
  logoutServer,
  reconnectServers,
  removeServer,
} from "./builtins/mcp/manage.js";
import type { SignInUi } from "./builtins/mcp/signin.js";
import { Reconciler } from "./reconciler.js";
import { Store } from "./store.js";
import { boundary, ZERO, type Position } from "./activity-store.js";
import { visibility, visible, historyPage } from "./history.js";
type Watch = {
  harness: string;
  conversationId?: number;
  tree: boolean;
  after: Position;
  high: number;
  follow: boolean;
  reading: boolean;
  notified: boolean;
  rules: Awaited<ReturnType<typeof visibility>>;
};
type Peer = {
  key: string;
  route: Buffer;
  session: string;
  lastSeen: number;
  abort: AbortController;
  pending: Set<string>;
  subscriptions: Map<string, Watch>;
};
type Prompt = {
  peer: Peer;
  login: string;
  resolve: (answer: string) => void;
  reject: (error: unknown) => void;
};
type Outbound<F = Frame> = F extends Frame ? Omit<F, "v" | "instance"> : never;
const allowed: Record<Request["command"], readonly string[]> = {
  health: [],
  "harness.start": ["ref", "name", "baseDir"],
  "harness.list": [],
  "harness.stop": ["ref"],
  "harness.destroy": ["ref"],
  "conversation.create": ["ref", "model", "fork", "at", "extensions", "requestId"],
  "conversation.configure": ["ref", "conversationId", "extensions", "model"],
  "conversation.list": ["ref", "limit", "cursor"],
  send: [
    "ref",
    "conversationId",
    "message",
    "requestId",
    "whenBusy",
    "whenIdle",
    "wait",
  ],
  watch: ["ref", "conversationId", "tree", "subscriptionId", "from", "follow"],
  "watch.next": ["subscriptionId"],
  unwatch: ["subscriptionId", "all"],
  compact: ["ref", "conversationId", "instructions", "wait"],
  abort: ["ref", "conversationId", "background"],
  "auth.login": ["provider", "account"],
  "auth.answer": ["promptId", "answer"],
  "auth.cancel": ["loginId"],
  "auth.list": [],
  "auth.logout": ["provider"],
  "models.list": ["provider"],
  "mcp.list": ["workspace"],
  "mcp.add": ["workspace", "name", "server", "login", "device"],
  "mcp.login": ["workspace", "name", "device"],
  "mcp.logout": ["workspace", "name"],
  "mcp.remove": ["workspace", "name"],
  "mcp.reconnect": ["workspace", "name"],
};
export class Server {
  readonly instanceId = randomUUID();
  readonly reconciler: Reconciler;
  private readonly socket = new Router({
    linger: 0,
    mandatory: true,
    sendTimeout: 100,
    sendHighWaterMark: 64,
    receiveHighWaterMark: 128,
    maxMessageSize: MAX_QUEUE_BYTES,
  });
  private readonly peers = new Map<string, Peer>();
  private queue: {
    peer: Peer;
    body: Buffer;
  }[] = [];
  private queuedBytes = 0;
  private sending = false;
  private closed = false;
  private readonly prompts = new Map<string, Prompt>();
  private readonly logins = new Map<
    string,
    {
      peer: Peer;
      abort: AbortController;
      provider: string;
    }
  >();
  private readonly timer: NodeJS.Timeout;
  private constructor(
    readonly store: Store,
    private readonly models: MutableModels,
    private readonly credentials: Credentials,
    private readonly deviceId: string,
  ) {
    this.reconciler = new Reconciler(
      store,
      models,
      (id) => this.broadcast(id),
      (id, error) => this.endStreams(id, error),
    );
    this.timer = setInterval(() => {
      for (const peer of this.peers.values())
        if (Date.now() - peer.lastSeen > 12000) this.drop(peer);
    }, 2000);
    this.timer.unref();
  }
  static async open(
    stateDir: string,
    options: {
      models?: MutableModels;
    } = {},
  ): Promise<Server> {
    await prepareRuntimeDirectory();
    const store = await Store.open(stateDir);
    try {
      const credentials = await Credentials.open(join(store.stateDir, "auth"));
      const models =
        options.models ??
        builtinModels({
          credentials,
        });
      await restoreAccounts(models, credentials);
      const server = new Server(
        store,
        models,
        credentials,
        await credentials.deviceId(),
      );
      try {
        await server.socket.bind(endpoint());
        await chmod(endpoint().slice(6), 0o600);
      } catch (error) {
        await server.close();
        throw error;
      }
      void server.receive();
      void server.reconciler.recover();
      return server;
    } catch (error) {
      await store.close().catch(() => {});
      throw error;
    }
  }
  private peer(route: Buffer): Peer {
    const key = route.toString("hex");
    let peer = this.peers.get(key);
    if (!peer) {
      if (this.peers.size >= 128)
        throw new HpiError("client_limit", "Too many connected clients");
      peer = {
        key,
        route,
        session: randomUUID(),
        lastSeen: Date.now(),
        abort: new AbortController(),
        pending: new Set(),
        subscriptions: new Map(),
      };
      this.peers.set(key, peer);
    }
    peer.lastSeen = Date.now();
    return peer;
  }
  private drop(peer: Peer): void {
    if (this.peers.get(peer.key) !== peer) return;
    this.peers.delete(peer.key);
    peer.abort.abort();
    peer.subscriptions.clear();
    for (const [id, login] of this.logins)
      if (login.peer === peer) {
        login.abort.abort();
        this.logins.delete(id);
      }
    this.queue = this.queue.filter((item) => {
      if (item.peer !== peer) return true;
      this.queuedBytes -= item.body.length;
      return false;
    });
  }
  private send(peer: Peer, frame: Outbound): void {
    if (this.closed || this.peers.get(peer.key) !== peer) return;
    let body: Buffer;
    try {
      body = encode({ v: VERSION, instance: this.instanceId, ...frame });
    } catch {
      this.drop(peer);
      return;
    }
    if (
      this.queue.length >= MAX_QUEUE_ITEMS ||
      this.queuedBytes + body.length > MAX_QUEUE_BYTES
    ) {
      this.drop(peer);
      return;
    }
    this.queue.push({ peer, body });
    this.queuedBytes += body.length;
    void this.flush();
  }
  private async flush(): Promise<void> {
    if (this.sending || this.closed) return;
    this.sending = true;
    try {
      while (this.queue.length && !this.closed) {
        const item = this.queue.shift()!;
        this.queuedBytes -= item.body.length;
        if (this.peers.get(item.peer.key) !== item.peer) continue;
        try {
          await this.socket.send([item.peer.route, item.body]);
        } catch {
          this.drop(item.peer);
        }
      }
    } finally {
      this.sending = false;
    }
  }
  private broadcast(harness: string): void {
    for (const peer of this.peers.values())
      for (const [subscriptionId, watch] of peer.subscriptions)
        if (watch.harness === harness && watch.follow && !watch.notified) {
          watch.notified = true;
          this.send(peer, { type: "subscription.ready", subscriptionId });
        }
  }
  private endStreams(harness: string, error: ErrorInfo): void {
    for (const peer of this.peers.values())
      for (const [subscriptionId, filter] of peer.subscriptions)
        if (
          filter.harness === harness &&
          (filter.follow || error.code !== "harness_stopped")
        ) {
          peer.subscriptions.delete(subscriptionId);
          this.send(peer, { type: "subscription.end", subscriptionId, error });
        }
  }
  private async receive(): Promise<void> {
    try {
      for await (const frames of this.socket) {
        const route = frames[0];
        const body = frames[1];
        if (!route || !body) continue;
        let peer: Peer;
        try {
          peer = this.peer(route);
        } catch {
          continue;
        }
        let request: Request;
        try {
          request = parseRequest(body);
        } catch (error) {
          this.send(peer, {
            type: "response",
            id: "",
            error: errorInfo(error),
          });
          continue;
        }
        if (
          request.command !== "health" &&
          request.instance !== this.instanceId
        ) {
          this.send(peer, {
            type: "response",
            id: request.id,
            error: {
              code: "daemon_restarted",
              message: "Reconnect to the current daemon instance",
            },
          });
          continue;
        }
        if (peer.pending.size >= 128 || peer.pending.has(request.id)) {
          this.send(peer, {
            type: "response",
            id: request.id,
            error: {
              code: "request_limit",
              message: "Request is duplicate or exceeds client limits",
            },
          });
          continue;
        }
        peer.pending.add(request.id);
        void this.handle(peer, request)
          .then(
            (result) =>
              this.send(peer, { type: "response", id: request.id, result }),
            (error) =>
              this.send(peer, {
                type: "response",
                id: request.id,
                error: errorInfo(error),
              }),
          )
          .finally(() => peer.pending.delete(request.id));
      }
    } catch (error) {
      if (!this.closed) {
        process.stderr.write(
          JSON.stringify({ error: errorInfo(error) }) + "\n",
        );
        process.exitCode = 1;
        await this.close();
      }
    }
  }
  private async login(
    peer: Peer,
    request: Request,
  ): Promise<{
    provider: string;
    type: string;
  }> {
    const ref = accountRef(
      textField(request.args.provider, "provider", 128),
      request.args.account === undefined
        ? undefined
        : textField(request.args.account, "account", 64),
    );
    const provider = ref.id;
    if (this.logins.size >= 16)
      throw new HpiError(
        "auth_limit",
        "Too many active authentication sessions",
      );
    let registered = this.models.getProvider(provider);
    let created = false;
    if (ref.account !== undefined) {
      // A failed first login removes the account again, so two logins must not share that window.
      for (const login of this.logins.values())
        if (login.provider === provider)
          throw new HpiError(
            "auth_in_progress",
            "Another login for this account is in progress",
          );
      const base = registered ? undefined : this.models.getProvider(ref.base);
      if (base) {
        registered = accountProvider(base, provider, ref.account);
        this.models.setProvider(registered);
        created = true;
      }
    }
    if (!registered)
      throw new HpiError("provider_not_found", "Provider is not supported");
    const abort = new AbortController();
    this.logins.set(request.id, { peer, abort, provider });
    const prompt = this.relay(peer, request.id, abort.signal);
    try {
      const choices: ("api_key" | "oauth")[] = [];
      if (registered.auth.apiKey?.login) choices.push("api_key");
      if (registered.auth.oauth) choices.push("oauth");
      if (!choices.length)
        throw new HpiError(
          "auth_unavailable",
          "This provider uses ambient authentication",
        );
      const method =
        choices.length === 1
          ? choices[0]!
          : await prompt({
              type: "select",
              message: "Authentication method",
              options: choices.map((id) => ({
                id,
                label: id === "oauth" ? "OAuth" : "API key",
              })),
            });
      if (!choices.includes(method as "api_key" | "oauth"))
        throw new HpiError(
          "invalid_auth_method",
          "Invalid authentication method",
        );
      const credential = await this.models.login(
        provider,
        method as "api_key" | "oauth",
        {
          signal: abort.signal,
          prompt,
          notify: (event) =>
            this.send(peer, { type: "auth.event", id: request.id, event }),
        },
        { getDeviceId: () => this.deviceId, agentName: "Headless Pi" },
      );
      await this.models.refresh({
        providers: [provider],
        allowNetwork: true,
        signal: abort.signal,
      });
      return { provider, type: credential.type };
    } catch (error) {
      if (error instanceof HpiError) throw error;
      // Provider exceptions may contain submitted keys. Do not reflect them onto the wire or logs.
      throw new HpiError(
        abort.signal.aborted ? "auth_cancelled" : "auth_failed",
        abort.signal.aborted
          ? "Authentication cancelled"
          : "Provider authentication failed",
      );
    } finally {
      abort.abort();
      this.logins.delete(request.id);
      if (
        created &&
        !(await this.credentials.read(provider).catch(() => true))
      )
        this.models.deleteProvider(provider);
    }
  }
  /** Prompts the client that sent request `id`, and waits for its answer, until `abort` or 5 minutes pass. */
  private relay(
    peer: Peer,
    id: string,
    abort: AbortSignal,
  ): (prompt: import("../types.js").AuthPrompt) => Promise<string> {
    return async (native) => {
      const promptId = randomUUID();
      const { signal, ...wire } = native;
      if (abort.aborted || signal?.aborted)
        throw new HpiError("auth_cancelled", "Authentication cancelled");
      return new Promise<string>((resolve, reject) => {
        const cancel = () => {
          this.send(peer, { type: "auth.prompt.cancel", id, promptId });
          finish(new HpiError("auth_cancelled", "Authentication cancelled"));
        };
        const finish = (error?: unknown, answer?: string) => {
          this.prompts.delete(promptId);
          clearTimeout(timer);
          signal?.removeEventListener("abort", cancel);
          abort.removeEventListener("abort", cancel);
          if (error) reject(error);
          else resolve(answer!);
        };
        const timer = setTimeout(
          () => finish(new HpiError("auth_timeout", "Authentication input timed out")),
          300000,
        );
        this.prompts.set(promptId, {
          peer,
          login: id,
          resolve: (answer) => finish(undefined, answer),
          reject: (error) => finish(error),
        });
        signal?.addEventListener("abort", cancel, { once: true });
        abort.addEventListener("abort", cancel, { once: true });
        this.send(peer, { type: "auth.prompt", id, promptId, prompt: wire });
      });
    };
  }
  /** The absolute workspace of an `mcp.*` request, which must exist. */
  private async workspace(value: unknown): Promise<string> {
    const workspace = textField(value, "workspace", 4096);
    if (!isAbsolute(workspace))
      throw new HpiError("invalid_request", "Workspace must be an absolute path");
    const info = await stat(workspace).catch(() => undefined);
    if (!info?.isDirectory())
      throw new HpiError("workspace_not_found", `Workspace ${workspace} is not a directory`);
    return resolve(workspace);
  }
  /** The MCP servers of the workspace's running harnesses, to reload after a change. */
  private mcpHosts(workspace: string): McpHost[] {
    return this.reconciler
      .list()
      .filter((harness) => harness.actual === "running" && resolve(harness.cwd) === workspace)
      .flatMap((harness) => {
        try {
          const host = this.reconciler.runtime(harness.id).services.get("mcp");
          return host instanceof McpHost ? [host] : [];
        } catch {
          return [];
        }
      });
  }
  /** Runs an `mcp.*` command that may prompt the client, like `auth.login`. */
  private async mcpInteractive<T>(
    peer: Peer,
    request: Request,
    key: string,
    run: (ui: SignInUi) => Promise<T>,
  ): Promise<T> {
    if (this.logins.size >= 16)
      throw new HpiError("auth_limit", "Too many active authentication sessions");
    for (const login of this.logins.values())
      if (login.provider === key)
        throw new HpiError("auth_in_progress", "Another sign-in to this server is in progress");
    const abort = new AbortController();
    this.logins.set(request.id, { peer, abort, provider: key });
    try {
      return await run({
        prompt: this.relay(peer, request.id, abort.signal),
        notify: (event) => this.send(peer, { type: "auth.event", id: request.id, event }),
        signal: abort.signal,
      });
    } finally {
      abort.abort();
      this.logins.delete(request.id);
    }
  }
  private async handle(peer: Peer, request: Request): Promise<unknown> {
    const a = request.args;
    for (const key of Object.keys(a))
      if (!allowed[request.command].includes(key))
        throw new HpiError("invalid_request", `Unsupported argument ${key}`);
    const ref = () => textField(a.ref, "harness reference", 4096);
    switch (request.command) {
      case "health":
        return {
          stateDir: this.store.stateDir,
          pid: process.pid,
          instanceId: this.instanceId,
          clientSessionId: peer.session,
          recovering: this.reconciler.recovering,
          errors: this.reconciler
            .list()
            .filter((value) => value.error)
            .map((value) => ({ id: value.id, error: value.error })),
        };
      case "harness.list":
        return this.reconciler.list();
      case "harness.start": {
        const baseDir = textField(a.baseDir, "caller directory", 4096);
        if (!isAbsolute(baseDir))
          throw new HpiError(
            "invalid_request",
            "Caller directory must be absolute",
          );
        const id = await this.store.start(
          ref(),
          a.name === undefined ? undefined : textField(a.name, "name", 128),
          baseDir,
        );
        return this.reconciler.converge(id, "running");
      }
      case "harness.stop":
      case "harness.destroy": {
        const id = this.store.resolve(ref());
        const desired =
          request.command === "harness.stop" ? "stopped" : "absent";
        this.store.desire(id, desired);
        return this.reconciler.converge(id, desired);
      }
      case "conversation.list":
        return this.reconciler.conversations(
          ref(),
          a.limit === undefined ? undefined : idField(a.limit, "limit"),
          a.cursor === undefined
            ? undefined
            : textField(a.cursor, "cursor", 8192),
        );
      case "conversation.create": {
        if (a.at !== undefined && a.fork === undefined)
          throw new HpiError("invalid_request", "at requires a fork source");
        const model =
          a.model === undefined ? undefined : textField(a.model, "model", 1024);
        const options: ConversationOptions =
          a.fork === undefined
            ? { model: textField(model, "model", 1024) }
            : {
                fork: idField(a.fork, "fork"),
                ...(a.at === undefined ? {} : { at: idField(a.at, "entry") }),
                ...(model ? { model } : {}),
              };
        const id = this.store.resolve(ref());
        return this.reconciler.runtime(id).create(this.store.get(id)!, {
          ...options,
          extensions: a.extensions as ConversationOptions["extensions"],
          ...(a.requestId === undefined ? {} : { requestId: textField(a.requestId, "requestId", 256) }),
        });
      }
      case "conversation.configure":
        return this.reconciler.runtime(ref()).configure(
          idField(a.conversationId),
          {
            extensions: a.extensions as ConversationConfiguration["extensions"],
            ...(a.model === undefined ? {} : { model: textField(a.model, "model", 1024) }),
          },
        );
      case "send": {
        const whenBusy = a.whenBusy ?? "follow-up";
        const whenIdle = a.whenIdle ?? "run";
        if (
          !["follow-up", "steer", "reject"].includes(whenBusy as string) ||
          !["run", "append", "reject"].includes(whenIdle as string)
        )
          throw new HpiError("invalid_request", "Invalid delivery semantics");
        return this.reconciler.runtime(ref()).send(
          idField(a.conversationId),
          textField(a.message, "message", 1048576),
          {
            requestId: textField(a.requestId, "requestId", 256),
            whenBusy: whenBusy as "follow-up" | "steer" | "reject",
            whenIdle: whenIdle as "run" | "append" | "reject",
            wait: optionalBoolean(a.wait, "wait"),
          },
          peer.abort.signal,
        );
      }
      case "compact":
        return this.reconciler
          .runtime(ref())
          .compact(
            idField(a.conversationId),
            a.instructions === undefined
              ? undefined
              : textField(a.instructions, "instructions"),
            optionalBoolean(a.wait, "wait"),
            peer.abort.signal,
          );
      case "abort":
        return this.reconciler
          .runtime(ref())
          .abort(
            idField(a.conversationId),
            optionalBoolean(a.background, "background"),
          );
      case "watch": {
        const harness = this.store.resolve(ref());
        const tree = optionalBoolean(a.tree, "tree");
        if (tree && a.conversationId === undefined)
          throw new HpiError(
            "invalid_request",
            "Tree watching requires a conversationId",
          );
        const follow =
          a.follow === undefined ? true : optionalBoolean(a.follow, "follow");
        if (follow) this.reconciler.runtime(harness);
        const conversationId =
          a.conversationId === undefined
            ? undefined
            : idField(a.conversationId);
        const from = a.from === undefined ? "now" : a.from;
        if (typeof from !== "string")
          throw new HpiError(
            "invalid_request",
            "Invalid activity start position",
          );
        const subscriptionId = textField(
          a.subscriptionId,
          "subscriptionId",
          128,
        );
        await this.reconciler.read(harness, async (runtime) => {
          const rules = await visibility(runtime.storage, conversationId, tree);
          const high = this.store.history.meta(harness).high;
          const after =
            from === "start"
              ? ZERO
              : from === "now"
                ? boundary(high)
                : this.store.history.decode(harness, conversationId, from, tree);
          if (
            from !== "now" &&
            from !== "start" &&
            !visible(this.store.history.item(harness, after)!, rules)
          )
            throw new HpiError(
              "invalid_cursor",
              "Activity cursor is not visible in this conversation",
            );
          if (follow) this.reconciler.runtime(harness);
          if (
            peer.subscriptions.size >= 128 ||
            peer.subscriptions.has(subscriptionId)
          )
            throw new HpiError(
              "subscription_limit",
              "Subscription already exists or exceeds client limits",
            );
          if (peer.abort.signal.aborted)
            throw new HpiError("client_closed", "Client disconnected");
          peer.subscriptions.set(subscriptionId, {
            harness,
            conversationId,
            tree,
            after,
            high,
            follow,
            reading: false,
            notified: false,
            rules,
          });
        });
        return { subscriptionId };
      }
      case "watch.next": {
        const subscriptionId = textField(
          a.subscriptionId,
          "subscriptionId",
          128,
        );
        const watch = peer.subscriptions.get(subscriptionId);
        if (!watch)
          throw new HpiError(
            "subscription_not_found",
            "Activity subscription is closed",
          );
        if (watch.reading)
          throw new HpiError(
            "subscription_in_use",
            "An activity page is already pending",
          );
        watch.reading = true;
        watch.notified = false;
        try {
          const page = await this.reconciler.read(watch.harness, async (runtime) => {
            // Ownership is persisted independently of task liveness. Refresh before every
            // page so even children created and finished between reads are included.
            if (watch.tree)
              watch.rules = await visibility(runtime.storage, watch.conversationId, true);
            return historyPage(
              runtime.storage,
              this.store.history,
              watch.harness,
              watch.conversationId,
              watch.rules,
              watch.after,
              watch.high,
              watch.tree,
            );
          });
          watch.after = page.after;
          const done = page.exhausted && !watch.follow;
          if (done) peer.subscriptions.delete(subscriptionId);
          else if (page.exhausted) {
            watch.after = boundary(watch.high);
            watch.high = this.store.history.meta(watch.harness).high;
            if (watch.high > watch.after[0] && !watch.notified) {
              watch.notified = true;
              this.send(peer, { type: "subscription.ready", subscriptionId });
            }
          }
          return { items: page.items, done };
        } finally {
          watch.reading = false;
        }
      }
      case "unwatch": {
        if (optionalBoolean(a.all, "all")) peer.subscriptions.clear();
        else
          peer.subscriptions.delete(
            textField(a.subscriptionId, "subscriptionId", 128),
          );
        return { unsubscribed: true };
      }
      case "auth.login":
        return this.login(peer, request);
      case "auth.answer": {
        const prompt = this.prompts.get(textField(a.promptId, "promptId", 128));
        if (!prompt || prompt.peer !== peer)
          throw new HpiError(
            "auth_prompt_not_found",
            "Authentication prompt is no longer active",
          );
        if (typeof a.answer !== "string" || a.answer.length > 65536)
          throw new HpiError(
            "invalid_request",
            "Invalid authentication answer",
          );
        prompt.resolve(a.answer);
        return { accepted: true };
      }
      case "auth.cancel": {
        const login = this.logins.get(textField(a.loginId, "loginId", 128));
        if (login?.peer === peer) login.abort.abort();
        return { cancelled: true };
      }
      case "auth.list":
        return (await this.credentials.list())
          .map(({ providerId, type }) => ({ provider: providerId, type }))
          .sort((left, right) => left.provider.localeCompare(right.provider));
      case "auth.logout": {
        const provider = textField(a.provider, "provider", 128);
        if (!(await this.credentials.read(provider)))
          throw new HpiError(
            "credential_not_found",
            "No saved credential for this provider",
          );
        await this.models.logout(provider);
        if (isAccount(provider)) this.models.deleteProvider(provider);
        return { provider, removed: true };
      }
      case "mcp.list": {
        const workspace = await this.workspace(a.workspace);
        return listServers(workspace, this.mcpHosts(workspace));
      }
      case "mcp.add": {
        const workspace = await this.workspace(a.workspace);
        const name = textField(a.name, "name", 64);
        if (a.login !== undefined && typeof a.login !== "boolean")
          throw new HpiError("invalid_request", "login must be true or false");
        if (a.device !== undefined && typeof a.device !== "boolean")
          throw new HpiError("invalid_request", "device must be true or false");
        return this.mcpInteractive(peer, request, `mcp:${workspace}:${name}`, (ui) =>
          addServer(workspace, name, a.server, ui, this.mcpHosts(workspace), {
            login: a.login as boolean | undefined,
            device: a.device as boolean | undefined,
          }),
        );
      }
      case "mcp.login": {
        const workspace = await this.workspace(a.workspace);
        const name = textField(a.name, "name", 64);
        if (a.device !== undefined && typeof a.device !== "boolean")
          throw new HpiError("invalid_request", "device must be true or false");
        return this.mcpInteractive(peer, request, `mcp:${workspace}:${name}`, (ui) =>
          loginServer(workspace, name, ui, this.mcpHosts(workspace), { device: a.device as boolean | undefined }),
        );
      }
      case "mcp.logout": {
        const workspace = await this.workspace(a.workspace);
        return logoutServer(workspace, textField(a.name, "name", 64), this.mcpHosts(workspace));
      }
      case "mcp.remove": {
        const workspace = await this.workspace(a.workspace);
        return removeServer(workspace, textField(a.name, "name", 64), this.mcpHosts(workspace));
      }
      case "mcp.reconnect": {
        const workspace = await this.workspace(a.workspace);
        const name = a.name === undefined ? undefined : textField(a.name, "name", 64);
        return reconnectServers(workspace, name, this.mcpHosts(workspace));
      }
      case "models.list": {
        const only =
          a.provider === undefined
            ? undefined
            : textField(a.provider, "provider", 128);
        if (only !== undefined && !this.models.getProvider(only))
          throw new HpiError("provider_not_found", "Provider is not supported");
        const providers = only
          ? [only]
          : this.models.getProviders().map((provider) => provider.id);
        // One provider with broken ambient configuration must not hide every other provider's models.
        const available = await Promise.allSettled(
          providers.map((provider) =>
            this.models.getAvailable(provider, { signal: peer.abort.signal }),
          ),
        );
        return available.flatMap((result) =>
          result.status === "rejected"
            ? []
            : result.value.map((model) => ({
                model: `${model.provider}/${model.id}`,
                provider: model.provider,
                id: model.id,
                name: model.name,
                reasoning: model.reasoning,
                input: model.input,
                contextWindow: model.contextWindow,
                maxTokens: model.maxTokens,
              })),
        );
      }
    }
  }
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    for (const peer of this.peers.values()) this.drop(peer);
    this.socket.close();
    await this.reconciler.close();
    await this.store.close();
  }
}
