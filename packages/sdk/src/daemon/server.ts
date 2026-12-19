import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, Server as HttpServer, ServerResponse } from "node:http";
import { isAbsolute, join, resolve } from "node:path";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import type { MutableModels } from "@earendil-works/pi-ai";
import {
  DEFAULT_LISTEN,
  errorInfo,
  HpiError,
  idField,
  INSTANCE_HEADER,
  MAX_BODY_BYTES,
  optionalBoolean,
  QUERY_ARGUMENTS,
  queryValue,
  record,
  ROUTES,
  statusFor,
  textField,
  thinkingLevelField,
} from "../protocol.js";
import type { Command, Route } from "../protocol.js";
import { atomicWrite, discoveryFile, listenUrl, parseListen, prepareRuntimeDirectory } from "../paths.js";
import { ownService, restartOwnService, stopOwnService } from "../bootstrap.js";
import { checkListen, hostAllowed, normalizeSecurity, readToken, tokenMatches, writeToken } from "../security.js";
import type { Security } from "../security.js";
import type {
  ConversationConfiguration,
  ConversationOptions,
  ErrorInfo,
  Status,
} from "../types.js";
import {
  accountProvider,
  accountRef,
  isAccount,
  restoreAccounts,
} from "./accounts.js";
import { Credentials, deviceId } from "./auth.js";
import { McpHost } from "./builtins/mcp/host.js";
import {
  addServer,
  listServers,
  loginServer,
  logoutServer,
  describeServer,
  reconnectServers,
  removeServer,
} from "./builtins/mcp/manage.js";
import type { SignInUi } from "./builtins/mcp/signin.js";
import { Reconciler } from "./reconciler.js";
import { Store } from "./store.js";
import { boundary, ZERO, type Position } from "./activity-store.js";
import { visibility, visible, historyPage } from "./history.js";
import type { StatusChange } from "./activity-capture.js";
import { conversationStatus } from "./status.js";
/** One `GET /v1/status` request that waits for a status. */
type StatusWait = {
  harness: string;
  tree: boolean;
  /** The conversations of the last answer read: a change to another one does not concern this wait. */
  members: Set<number>;
  /** The status is being read: any change may concern the answer, since its conversations are not known yet. */
  reading: boolean;
  /** A change arrived that the last answer read may not show. */
  pending: boolean;
  wake?: () => void;
  error?: ErrorInfo;
};
/** One open `GET /v1/watch` stream. */
type Watch = {
  harness: string;
  conversationId?: number;
  tree: boolean;
  after: Position;
  high: number;
  follow: boolean;
  rules: Awaited<ReturnType<typeof visibility>>;
  /** New activity was committed since the last page was read. */
  pending: boolean;
  wake?: () => void;
  /** Ends the stream with an `end` event. */
  stop?: (error?: ErrorInfo) => void;
};
type Prompt = {
  login: string;
  resolve: (answer: string) => void;
  reject: (error: unknown) => void;
};
/** What a command handler gets from its HTTP request. */
type Call = {
  /** Aborted when the caller's connection closes. */
  signal: AbortSignal;
  /** Starts a sign-in's event stream with its `login` event. */
  begin(loginId: string): void;
  /** Sends an event on a started sign-in stream. */
  event(name: string, data: unknown): void;
  /** Runs an action once the answer has been sent: for a command that ends the daemon that answers it. */
  after(action: () => void): void;
};
const KEEPALIVE_MS = 15000;
/** What a browser may send from an allowed origin. */
const CORS_PREFLIGHT = {
  "access-control-allow-methods": "GET, POST",
  "access-control-allow-headers": `authorization, content-type, last-event-id, ${INSTANCE_HEADER}`,
  "access-control-max-age": "600",
};
const ROUTE_BY_PATH = new Map<string, [Command, Route]>(
  (Object.entries(ROUTES) as [Command, Route][]).map(([command, route]) => [route.path, [command, route]]),
);
/** Server-sent events on one response. */
class EventStream {
  constructor(private readonly res: ServerResponse) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    });
    res.flushHeaders();
  }
  get open(): boolean {
    return !this.res.writableEnded && !this.res.destroyed;
  }
  /** False when the caller's buffer is full: wait for `drained()` before sending more. */
  send(event: string, data: unknown, id?: string): boolean {
    if (!this.open) return true;
    return this.res.write(`${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data ?? null)}\n\n`);
  }
  comment(text: string): void {
    if (this.open) this.res.write(`: ${text}\n\n`);
  }
  async drained(): Promise<void> {
    if (!this.open || !this.res.writableNeedDrain) return;
    await Promise.race([once(this.res, "drain"), once(this.res, "close")]);
  }
  end(): void {
    if (this.open) this.res.end();
  }
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
function json(res: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
  const body = JSON.stringify(value === undefined ? null : value);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...headers,
  });
  res.end(body);
}
/** The JSON object of a request body: empty means `{}`. */
async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (Number(req.headers["content-length"] ?? 0) > MAX_BODY_BYTES)
    throw new HpiError("request_too_large", "The request body exceeds 32 MB");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HpiError("request_too_large", "The request body exceeds 32 MB");
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HpiError("invalid_request", "The request body is not valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new HpiError("invalid_request", "The request body must be a JSON object");
  return value as Record<string, unknown>;
}
export class Server {
  readonly instanceId = randomUUID();
  readonly reconciler: Reconciler;
  /** The address clients use, once the daemon listens. */
  url = "";
  /** The host the daemon listens on, which decides the `Host` values it answers to. */
  private listenHost = "";
  private readonly http: HttpServer;
  private closed = false;
  /** A restart or stop that this daemon accepted is under way. */
  private controlling = false;
  private readonly watches = new Set<Watch>();
  private readonly waits = new Set<StatusWait>();
  private readonly prompts = new Map<string, Prompt>();
  private readonly logins = new Map<
    string,
    {
      abort: AbortController;
      /** What is being signed in to: `<workspace>\n<provider>`, or `mcp:<workspace>:<server>`. */
      provider: string;
    }
  >();
  /** Each workspace's provider sign-ins and the model registry built on them, by resolved path. */
  private readonly registries = new Map<string, { credentials: Credentials; models: MutableModels }>();
  private constructor(
    readonly store: Store,
    private readonly newModels: (credentials: Credentials) => MutableModels,
    private readonly deviceId: string,
    private readonly security: Security,
    /** The token every request must carry, when one is required. */
    private readonly token: string | undefined,
  ) {
    this.reconciler = new Reconciler(
      store,
      async (cwd) => (await this.registry(resolve(cwd))).models,
      (id) => this.broadcast(id),
      (id, error) => this.endStreams(id, error),
      (id, change) => this.statusChanged(id, change),
    );
    // A sign-in or a wait may run for minutes; Node's default limit for receiving a request would cut it.
    this.http = createServer({ requestTimeout: 0 }, (req, res) => void this.serve(req, res));
  }
  /**
   * Opens the daemon: its state, then an HTTP server on `listen` (`host:port`; default `HPI_LISTEN`, then
   * 127.0.0.1:24744). The address is written to the runtime directory for clients on this machine.
   *
   * Requests from web pages are refused unless their origin is in `allowOrigins`, and a daemon on a loopback address
   * answers only to loopback `Host` names and `allowHosts`. `requireToken` makes every request carry the token saved
   * in the state directory (created when missing); an address beyond this machine needs it, or `insecure`.
   */
  static async open(
    stateDir: string,
    options: {
      /**
       * Builds the model registry of a workspace over its sign-ins; the built-in providers by default. A registry
       * given as it is serves every workspace, with whatever credentials it was made with.
       */
      models?: MutableModels | ((credentials: Credentials) => MutableModels);
      listen?: string;
    } & Partial<Security> = {},
  ): Promise<Server> {
    const listen = parseListen(options.listen ?? (process.env.HPI_LISTEN || DEFAULT_LISTEN));
    const security = normalizeSecurity(options);
    checkListen(listen.host, security);
    await prepareRuntimeDirectory();
    const store = await Store.open(stateDir);
    try {
      const token = security.requireToken
        ? ((await readToken(store.stateDir)) ?? (await writeToken(store.stateDir)))
        : undefined;
      const given = options.models;
      const server = new Server(
        store,
        typeof given === "function" ? given : given ? () => given : (credentials) => builtinModels({ credentials }),
        await deviceId(store.stateDir),
        security,
        token,
      );
      try {
        await server.listen(listen.host, listen.port);
      } catch (error) {
        await server.close();
        throw error;
      }
      void server.reconciler.recover();
      return server;
    } catch (error) {
      await store.close().catch(() => {});
      throw error;
    }
  }
  /** How many activity streams are open. */
  get watching(): number {
    return this.watches.size;
  }
  private async listen(host: string, port: number): Promise<void> {
    // Known before the first request can arrive: the Host check depends on it.
    this.listenHost = host;
    await new Promise<void>((done, fail) => {
      const failed = (error: NodeJS.ErrnoException) =>
        fail(
          error.code === "EADDRINUSE"
            ? new HpiError("port_in_use", `Another process already listens on ${host}:${port}`)
            : error,
        );
      this.http.once("error", failed);
      this.http.listen({ host, port }, () => {
        this.http.off("error", failed);
        done();
      });
    });
    const address = this.http.address();
    if (!address || typeof address === "string") throw new HpiError("listen_failed", "The daemon could not listen");
    this.url = listenUrl(host, address.port);
    // Another live daemon process owns this runtime directory's address; do not take its clients.
    const previous = await readFile(discoveryFile(), "utf8").then((text) => JSON.parse(text) as { pid?: unknown }, () => undefined);
    if (typeof previous?.pid === "number" && previous.pid !== process.pid && alive(previous.pid))
      throw new HpiError("daemon_running", `Daemon ${previous.pid} already serves this runtime directory`);
    // The file is private to this user, so clients on this machine need no setup for the token.
    await atomicWrite(
      discoveryFile(),
      JSON.stringify({
        url: this.url,
        pid: process.pid,
        instanceId: this.instanceId,
        ...(this.token === undefined ? {} : { token: this.token }),
      }) + "\n",
    );
  }
  private async serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const abort = new AbortController();
    res.once("close", () => abort.abort());
    let stream: EventStream | undefined;
    try {
      if (this.closed) throw new HpiError("daemon_unavailable", "The daemon is shutting down");
      // A web page can make the browser call this machine. Its domain may even resolve here (DNS rebinding), which
      // the Host shows; and a browser names the page's origin on every request that could change something.
      if (!hostAllowed(req.headers.host, this.listenHost, this.security))
        throw new HpiError(
          "forbidden_host",
          "The daemon does not answer to this Host. Allow it with: hpi daemon start --allow-host <host>",
        );
      const origin = req.headers.origin;
      if (origin !== undefined) {
        if (!this.security.allowOrigins.includes(origin))
          throw new HpiError(
            "forbidden_origin",
            "The daemon refuses requests from this web origin. Allow it with: hpi daemon start --allow-origin <origin>",
          );
        res.setHeader("access-control-allow-origin", origin);
        res.setHeader("vary", "Origin");
        res.setHeader("access-control-expose-headers", INSTANCE_HEADER);
        if (req.method === "OPTIONS") {
          // A preflight carries no token; the request that follows it does.
          res.writeHead(204, CORS_PREFLIGHT);
          res.end();
          return;
        }
      }
      if (this.token !== undefined) {
        const presented = /^Bearer +(\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
        if (presented === undefined || !tokenMatches(presented, this.token)) {
          res.setHeader("www-authenticate", "Bearer");
          throw new HpiError("unauthorized", "The daemon requires its token: send Authorization: Bearer <token>");
        }
      }
      res.setHeader(INSTANCE_HEADER, this.instanceId);
      const url = new URL(req.url ?? "/", "http://hpi");
      const entry = ROUTE_BY_PATH.get(url.pathname);
      if (!entry) throw new HpiError("route_not_found", `No route ${url.pathname}. Routes are listed in the README.`);
      const [command, route] = entry;
      if (req.method !== route.method) {
        res.setHeader("allow", route.method);
        throw new HpiError("method_not_allowed", `${url.pathname} takes ${route.method}`);
      }
      const instance = req.headers[INSTANCE_HEADER];
      if (command !== "health" && typeof instance === "string" && instance !== this.instanceId)
        throw new HpiError("daemon_restarted", "Reconnect to the current daemon instance");
      const args: Record<string, unknown> = {};
      for (const [name, value] of url.searchParams) {
        if (!route.query.includes(name))
          throw new HpiError("invalid_request", `Unsupported query parameter ${name}`);
        const key = QUERY_ARGUMENTS[name] ?? name;
        if (key in args) throw new HpiError("invalid_request", `Query parameter ${name} is given twice`);
        args[key] = queryValue(name, value);
      }
      if (route.method === "POST")
        for (const [key, value] of Object.entries(await readBody(req))) {
          if (!route.body.includes(key)) throw new HpiError("invalid_request", `Unsupported field ${key}`);
          args[key] = value;
        }
      if (command === "watch") return await this.watch(req, res, args, abort.signal);
      const call: Call = {
        signal: abort.signal,
        begin: (loginId) => {
          stream ??= new EventStream(res);
          stream.send("login", { loginId });
        },
        event: (name, data) => stream?.send(name, data),
        after: (action) => later.push(action),
      };
      const later: (() => void)[] = [];
      const result = await this.handle(command, args, call);
      if (stream) {
        stream.send("result", result);
        stream.end();
      } else {
        if (later.length) {
          let ran = false;
          const run = () => {
            if (ran) return;
            ran = true;
            for (const action of later) action();
          };
          // Also when the caller left before reading the answer: the command was accepted.
          res.once("finish", run);
          res.once("close", run);
        }
        json(res, 200, result);
      }
    } catch (error) {
      const info = errorInfo(error);
      if (stream) {
        stream.send("error", info);
        stream.end();
      } else if (!res.headersSent) json(res, statusFor(info.code), { error: info });
      else res.end();
    }
  }
  /**
   * Accepts a command that ends this daemon: `action` runs once the answer has been sent, because the daemon cannot
   * answer afterwards. `prepare` runs before the answer and may still refuse.
   */
  private async control(call: Call, action: () => Promise<void>, prepare?: () => Promise<void>): Promise<void> {
    if (this.controlling)
      throw new HpiError("daemon_restarting", "The daemon is already restarting or stopping");
    this.controlling = true;
    try {
      await ownService();
      await prepare?.();
    } catch (error) {
      this.controlling = false;
      throw error;
    }
    call.after(() => {
      void action().catch((error: unknown) => {
        this.controlling = false;
        process.stderr.write(JSON.stringify({ error: errorInfo(error) }) + "\n");
      });
    });
  }
  private broadcast(harness: string): void {
    for (const watch of this.watches)
      if (watch.harness === harness && watch.follow) {
        watch.pending = true;
        watch.wake?.();
      }
  }
  private endStreams(harness: string, error: ErrorInfo): void {
    for (const watch of this.watches)
      if (watch.harness === harness && (watch.follow || error.code !== "harness_stopped")) watch.stop?.(error);
    for (const wait of this.waits)
      if (wait.harness === harness) {
        wait.error ??= error;
        wait.wake?.();
      }
  }
  /** Wakes the waits a stored commit concerns: a run of one of their conversations, or for a tree a new conversation. */
  private statusChanged(harness: string, change: StatusChange): void {
    for (const wait of this.waits)
      if (
        wait.harness === harness &&
        (wait.reading || (wait.tree && change.created) || change.conversations.some((id) => wait.members.has(id)))
      ) {
        wait.pending = true;
        wait.wake?.();
      }
  }
  /**
   * `GET /v1/status`: whether a conversation works, with `tree` also what it owns. With `wait`, the answer comes when
   * the status is the given one. Nothing polls: a wait reads again only after a commit that concerns it.
   */
  private async status(a: Record<string, unknown>, signal: AbortSignal): Promise<Status> {
    const harness = this.store.resolve(textField(a.ref, "harness", 4096));
    const conversationId = idField(a.conversationId);
    const tree = optionalBoolean(a.tree, "tree");
    if (a.wait !== undefined && a.wait !== "idle" && a.wait !== "busy")
      throw new HpiError("invalid_request", "wait must be idle or busy");
    const read = () => {
      // Only a running harness has a status: a stopped one answers harness_stopped, as send does.
      this.reconciler.runtime(harness);
      return this.reconciler.read(harness, (runtime) => conversationStatus(runtime.storage, conversationId, tree));
    };
    if (a.wait === undefined) return read();
    const wait: StatusWait = { harness, tree, members: new Set([conversationId]), reading: false, pending: false };
    const wake = () => wait.wake?.();
    signal.addEventListener("abort", wake, { once: true });
    // Registered before the first read, so no change between a read and the wait for the next one is lost.
    this.waits.add(wait);
    try {
      for (;;) {
        wait.pending = false;
        wait.reading = true;
        const status = await read().finally(() => {
          wait.reading = false;
        });
        if (status.state === a.wait) return status;
        wait.members = new Set(status.conversations.map((item) => item.id));
        if (!wait.pending && !wait.error && !signal.aborted)
          await new Promise<void>((done) => {
            wait.wake = done;
          });
        wait.wake = undefined;
        if (wait.error) throw new HpiError(wait.error.code, wait.error.message);
        if (signal.aborted) throw new HpiError("cancelled", "The caller stopped waiting");
      }
    } finally {
      signal.removeEventListener("abort", wake);
      this.waits.delete(wait);
    }
  }
  /** `GET /v1/watch`: activity as server-sent events, or one JSON page with `Accept: application/json`. */
  private async watch(
    req: IncomingMessage,
    res: ServerResponse,
    a: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<void> {
    const harness = this.store.resolve(textField(a.ref, "harness", 4096));
    const tree = optionalBoolean(a.tree, "tree");
    if (tree && a.conversationId === undefined)
      throw new HpiError("invalid_request", "Tree watching requires a conversation");
    const follow = a.follow === undefined ? true : optionalBoolean(a.follow, "follow");
    const accept = String(req.headers.accept ?? "");
    const page = accept.includes("application/json") && !accept.includes("text/event-stream");
    if (page && follow)
      throw new HpiError("invalid_request", "A JSON page needs follow=false; follow with Accept: text/event-stream");
    if (follow) this.reconciler.runtime(harness);
    const conversationId = a.conversationId === undefined ? undefined : idField(a.conversationId);
    // A reconnecting event stream resumes right after the last activity it received.
    const resume = req.headers["last-event-id"];
    const from = typeof resume === "string" && resume ? resume : a.from === undefined ? "now" : a.from;
    if (typeof from !== "string") throw new HpiError("invalid_request", "Invalid activity start position");
    const watch: Watch = await this.reconciler.read(harness, async (runtime) => {
      const rules = await visibility(runtime.storage, conversationId, tree);
      const high = this.store.history.meta(harness).high;
      const after =
        from === "start"
          ? ZERO
          : from === "now"
            ? boundary(high)
            : this.store.history.decode(harness, conversationId, from, tree);
      if (from !== "now" && from !== "start" && !visible(this.store.history.item(harness, after)!, rules))
        throw new HpiError("invalid_cursor", "Activity cursor is not visible in this conversation");
      if (follow) this.reconciler.runtime(harness);
      return { harness, conversationId, tree, after, high, follow, rules, pending: false };
    });
    const read = () =>
      this.reconciler.read(watch.harness, async (runtime) => {
        // Ownership is persisted independently of task liveness. Refresh before every
        // page so even children created and finished between reads are included.
        if (watch.tree) watch.rules = await visibility(runtime.storage, watch.conversationId, true);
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
    if (page) {
      const result = await read();
      const cursor = result.items.at(-1)?.cursor ?? (from !== "now" && from !== "start" ? from : undefined);
      json(res, 200, { items: result.items, ...(cursor ? { cursor } : {}), done: result.exhausted });
      return;
    }
    const stream = new EventStream(res);
    let ended = false;
    const stop = (error?: ErrorInfo) => {
      if (ended) return;
      ended = true;
      stream.send("end", error ? { error } : {});
      stream.end();
      watch.wake?.();
    };
    watch.stop = stop;
    const wake = () => watch.wake?.();
    signal.addEventListener("abort", wake, { once: true });
    this.watches.add(watch);
    const keepalive = setInterval(() => stream.comment("keepalive"), KEEPALIVE_MS);
    keepalive.unref();
    try {
      while (!ended && !signal.aborted) {
        watch.pending = false;
        const result = await read();
        watch.after = result.after;
        for (const item of result.items) {
          if (ended || signal.aborted) break;
          if (!stream.send("activity", item, item.cursor)) await stream.drained();
        }
        if (!result.exhausted) continue;
        if (!watch.follow) {
          stop();
          break;
        }
        watch.after = boundary(watch.high);
        watch.high = this.store.history.meta(watch.harness).high;
        if (watch.high > watch.after[0]) continue;
        if (!watch.pending && !ended && !signal.aborted)
          await new Promise<void>((done) => {
            watch.wake = done;
          });
        watch.wake = undefined;
      }
    } catch (error) {
      stop(errorInfo(error));
    } finally {
      clearInterval(keepalive);
      signal.removeEventListener("abort", wake);
      this.watches.delete(watch);
      stream.end();
    }
  }
  /**
   * The provider sign-ins of a workspace and the models they give, made on first use. A harness uses those of its
   * own directory, so harnesses of one workspace share them. Accounts are provider IDs of their own, registered
   * from the saved sign-ins every time, so one added to the file by hand appears.
   */
  private async registry(workspace: string): Promise<{ credentials: Credentials; models: MutableModels }> {
    let entry = this.registries.get(workspace);
    if (!entry) {
      const credentials = new Credentials(workspace);
      entry = { credentials, models: this.newModels(credentials) };
      this.registries.set(workspace, entry);
    }
    await restoreAccounts(entry.models, entry.credentials);
    return entry;
  }
  private async login(
    call: Call,
    a: Record<string, unknown>,
  ): Promise<{
    provider: string;
    type: string;
  }> {
    const workspace = await this.workspace(a.ref);
    const { credentials, models } = await this.registry(workspace);
    const key = `${workspace}\n`;
    const ref = accountRef(
      textField(a.provider, "provider", 128),
      a.account === undefined
        ? undefined
        : textField(a.account, "account", 64),
    );
    const provider = ref.id;
    if (this.logins.size >= 16)
      throw new HpiError(
        "auth_limit",
        "Too many active authentication sessions",
      );
    let registered = models.getProvider(provider);
    let created = false;
    if (ref.account !== undefined) {
      // A failed first login removes the account again, so two logins must not share that window.
      for (const login of this.logins.values())
        if (login.provider === key + provider)
          throw new HpiError(
            "auth_in_progress",
            "Another login for this account is in progress",
          );
      const base = registered ? undefined : models.getProvider(ref.base);
      if (base) {
        registered = accountProvider(base, provider, ref.account);
        models.setProvider(registered);
        created = true;
      }
    }
    if (!registered)
      throw new HpiError("provider_not_found", "Provider is not supported");
    const loginId = randomUUID();
    const abort = new AbortController();
    const cancel = () => abort.abort();
    call.signal.addEventListener("abort", cancel, { once: true });
    this.logins.set(loginId, { abort, provider: key + provider });
    call.begin(loginId);
    const prompt = this.relay(call, loginId, abort.signal);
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
      const credential = await models.login(
        provider,
        method as "api_key" | "oauth",
        {
          signal: abort.signal,
          prompt,
          notify: (event) => call.event("auth", event),
        },
        { getDeviceId: () => this.deviceId, agentName: "Headless Pi" },
      );
      await models.refresh({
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
      call.signal.removeEventListener("abort", cancel);
      this.logins.delete(loginId);
      if (
        created &&
        !(await credentials.read(provider).catch(() => true))
      )
        models.deleteProvider(provider);
    }
  }
  /** Prompts the caller of sign-in `id` on its event stream, and waits for its answer, until `abort` or 5 minutes pass. */
  private relay(
    call: Call,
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
          call.event("prompt.cancel", { promptId });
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
          login: id,
          resolve: (answer) => finish(undefined, answer),
          reject: (error) => finish(error),
        });
        signal?.addEventListener("abort", cancel, { once: true });
        abort.addEventListener("abort", cancel, { once: true });
        call.event("prompt", { promptId, prompt: wire });
      });
    };
  }
  /**
   * The directory of a registered harness, running or stopped: the workspace whose `.hpi/` holds its MCP servers
   * and provider sign-ins. Those are managed through a harness, so a client needs no path on this machine.
   */
  private async workspace(ref: unknown): Promise<string> {
    const workspace = resolve(this.store.get(this.store.resolve(textField(ref, "harness", 4096)))!.cwd);
    const info = await stat(workspace).catch(() => undefined);
    if (!info?.isDirectory())
      throw new HpiError("workspace_not_found", `The harness's directory ${workspace} is missing`);
    return workspace;
  }
  /** The MCP servers of the harness running in a directory, to reload after a change. */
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
    call: Call,
    key: string,
    run: (ui: SignInUi) => Promise<T>,
  ): Promise<T> {
    if (this.logins.size >= 16)
      throw new HpiError("auth_limit", "Too many active authentication sessions");
    for (const login of this.logins.values())
      if (login.provider === key)
        throw new HpiError("auth_in_progress", "Another sign-in to this server is in progress");
    const loginId = randomUUID();
    const abort = new AbortController();
    const cancel = () => abort.abort();
    call.signal.addEventListener("abort", cancel, { once: true });
    this.logins.set(loginId, { abort, provider: key });
    call.begin(loginId);
    try {
      return await run({
        prompt: this.relay(call, loginId, abort.signal),
        notify: (event) => call.event("auth", event),
        signal: abort.signal,
      });
    } finally {
      abort.abort();
      call.signal.removeEventListener("abort", cancel);
      this.logins.delete(loginId);
    }
  }
  private async handle(command: Command, a: Record<string, unknown>, call: Call): Promise<unknown> {
    const ref = () => textField(a.ref, "harness", 4096);
    switch (command) {
      case "health":
        return {
          stateDir: this.store.stateDir,
          pid: process.pid,
          instanceId: this.instanceId,
          url: this.url,
          requireToken: this.token !== undefined,
          allowOrigins: this.security.allowOrigins,
          allowHosts: this.security.allowHosts,
          recovering: this.reconciler.recovering,
          errors: this.reconciler
            .list()
            .filter((value) => value.error)
            .map((value) => ({ id: value.id, error: value.error })),
        };
      case "daemon.restart":
        await this.control(call, restartOwnService);
        return { restarting: true };
      case "daemon.stop":
        await this.control(call, stopOwnService);
        return { stopping: true };
      case "daemon.token": {
        const rotate = optionalBoolean(a.rotate, "rotate");
        if (this.token === undefined)
          throw new HpiError("token_not_required", "The daemon requires no token. Turn it on with: hpi daemon start --require-token");
        if (!rotate) return { token: this.token, rotated: false };
        // The new token is saved now and required after the restart; the caller gets it in this answer.
        let token = "";
        await this.control(call, restartOwnService, async () => {
          token = await writeToken(this.store.stateDir);
        });
        return { token, rotated: true };
      }
      case "harness.list":
        return this.reconciler.list();
      case "harness.start": {
        const baseDir = a.baseDir === undefined ? undefined : textField(a.baseDir, "baseDir", 4096);
        if (baseDir !== undefined && !isAbsolute(baseDir))
          throw new HpiError("invalid_request", "baseDir must be an absolute path");
        const target = textField(a.ref, "ref", 4096);
        if (baseDir === undefined && !isAbsolute(target) && target !== "~" && !target.startsWith("~/")) {
          try {
            this.store.resolve(target);
          } catch {
            throw new HpiError(
              "invalid_request",
              "No harness has that name or ID, and a relative path needs baseDir, the directory it is relative to. From another machine, start a harness by name, ID, or absolute path on the daemon's machine",
            );
          }
        }
        const id = await this.store.start(
          target,
          a.name === undefined ? undefined : textField(a.name, "name", 128),
          baseDir,
        );
        return this.reconciler.converge(id, "running");
      }
      case "harness.stop":
      case "harness.destroy": {
        const id = this.store.resolve(ref());
        const desired =
          command === "harness.stop" ? "stopped" : "absent";
        this.store.desire(id, desired);
        return this.reconciler.converge(id, desired);
      }
      case "harness.reload": {
        const id = this.store.resolve(ref());
        return { id, ...(await this.reconciler.runtime(id).reload()) };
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
          ...(a.thinkingLevel === undefined ? {} : { thinkingLevel: thinkingLevelField(a.thinkingLevel) }),
          ...(a.requestId === undefined ? {} : { requestId: textField(a.requestId, "requestId", 256) }),
        });
      }
      case "conversation.configure":
        return this.reconciler.runtime(ref()).configure(
          idField(a.conversationId),
          {
            extensions: a.extensions as ConversationConfiguration["extensions"],
            ...(a.model === undefined ? {} : { model: textField(a.model, "model", 1024) }),
            ...(a.thinkingLevel === undefined ? {} : { thinkingLevel: thinkingLevelField(a.thinkingLevel) }),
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
            requestId: a.requestId === undefined ? randomUUID() : textField(a.requestId, "requestId", 256),
            whenBusy: whenBusy as "follow-up" | "steer" | "reject",
            whenIdle: whenIdle as "run" | "append" | "reject",
            wait: optionalBoolean(a.wait, "wait"),
          },
          call.signal,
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
            call.signal,
          );
      case "status":
        return this.status(a, call.signal);
      case "abort":
        return this.reconciler
          .runtime(ref())
          .abort(
            idField(a.conversationId),
            optionalBoolean(a.background, "background"),
          );
      case "auth.login":
        return this.login(call, a);
      case "auth.answer": {
        const prompt = this.prompts.get(textField(a.promptId, "promptId", 128));
        if (!prompt || prompt.login !== textField(a.loginId, "loginId", 128))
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
        this.logins.get(textField(a.loginId, "loginId", 128))?.abort.abort();
        return { cancelled: true };
      }
      case "auth.list": {
        const { credentials } = await this.registry(await this.workspace(a.ref));
        return (await credentials.list())
          .map(({ providerId, type }) => ({ provider: providerId, type }))
          .sort((left, right) => left.provider.localeCompare(right.provider));
      }
      case "auth.logout": {
        const { credentials, models } = await this.registry(await this.workspace(a.ref));
        const provider = textField(a.provider, "provider", 128);
        if (!(await credentials.read(provider)))
          throw new HpiError(
            "credential_not_found",
            "This harness has no saved credential for this provider",
          );
        await models.logout(provider);
        if (isAccount(provider)) models.deleteProvider(provider);
        return { provider, removed: true };
      }
      case "mcp.list": {
        const workspace = await this.workspace(a.ref);
        return listServers(workspace, this.mcpHosts(workspace));
      }
      case "mcp.add": {
        const workspace = await this.workspace(a.ref);
        const name = textField(a.name, "name", 64);
        if (a.login !== undefined && typeof a.login !== "boolean")
          throw new HpiError("invalid_request", "login must be true or false");
        if (a.device !== undefined && typeof a.device !== "boolean")
          throw new HpiError("invalid_request", "device must be true or false");
        return this.mcpInteractive(call, `mcp:${workspace}:${name}`, (ui) =>
          addServer(workspace, name, a.server, ui, this.mcpHosts(workspace), {
            login: a.login as boolean | undefined,
            device: a.device as boolean | undefined,
          }),
        );
      }
      case "mcp.login": {
        const workspace = await this.workspace(a.ref);
        const name = textField(a.name, "name", 64);
        if (a.device !== undefined && typeof a.device !== "boolean")
          throw new HpiError("invalid_request", "device must be true or false");
        return this.mcpInteractive(call, `mcp:${workspace}:${name}`, (ui) =>
          loginServer(workspace, name, ui, this.mcpHosts(workspace), { device: a.device as boolean | undefined }),
        );
      }
      case "mcp.logout": {
        const workspace = await this.workspace(a.ref);
        return logoutServer(workspace, textField(a.name, "name", 64), this.mcpHosts(workspace));
      }
      case "mcp.describe": {
        const workspace = await this.workspace(a.ref);
        if (typeof a.description !== "string" || a.description.length > 1000)
          throw new HpiError("invalid_request", "description must be text of at most 1000 characters");
        return describeServer(workspace, textField(a.name, "name", 64), a.description, this.mcpHosts(workspace));
      }
      case "mcp.remove": {
        const workspace = await this.workspace(a.ref);
        return removeServer(workspace, textField(a.name, "name", 64), this.mcpHosts(workspace));
      }
      case "mcp.reconnect": {
        const workspace = await this.workspace(a.ref);
        const name = a.name === undefined ? undefined : textField(a.name, "name", 64);
        return reconnectServers(workspace, name, this.mcpHosts(workspace));
      }
      case "models.list": {
        const { models } = await this.registry(await this.workspace(a.ref));
        const only =
          a.provider === undefined
            ? undefined
            : textField(a.provider, "provider", 128);
        if (only !== undefined && !models.getProvider(only))
          throw new HpiError("provider_not_found", "Provider is not supported");
        const providers = only
          ? [only]
          : models.getProviders().map((provider) => provider.id);
        // One provider with broken ambient configuration must not hide every other provider's models.
        const available = await Promise.allSettled(
          providers.map((provider) =>
            models.getAvailable(provider, { signal: call.signal }),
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
    // Open streams just close: a client checks whether the daemon is the same instance, and resumes or fails.
    for (const login of this.logins.values()) login.abort.abort();
    // Leave the address file to a daemon that replaced this one.
    const written = await readFile(discoveryFile(), "utf8").catch(() => "");
    if (written.includes(this.instanceId)) await rm(discoveryFile(), { force: true });
    await new Promise<void>((done) => {
      if (!this.http.listening) return done();
      this.http.close(() => done());
      this.http.closeAllConnections();
    });
    await this.reconciler.close();
    await this.store.close();
  }
}
