import type { Context } from "@earendil-works/chord/context";
import {
  type Extension,
  section,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolNamespace,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import {
  createMcpToolName,
  isMcpInputSchemaDeclarable,
  type McpFetch,
  mcpNamespace,
  mcpServerSummary,
  normalizeMcpInputSchema,
  type Tool,
  toLlmContent,
} from "@earendil-works/pi-mcp";
import { readMcpFile, resolveServer, type ServerConfig } from "./config.js";
import { Connection, limitContent, McpServerError, serverError, type ServerStatus } from "./connection.js";

/**
 * What a script gets when an MCP call fails, whether the server answered with an error or the call could not be made.
 * The call resolves with it instead of rejecting, so the script goes on and reads `error`.
 */
export const MCP_ERROR_OUTPUT = {
  type: "object",
  properties: { error: { type: "string", description: "Why the call failed." } },
  required: ["error"],
} as const;

/** Background retries of a failed server: 5 seconds, doubling, at most 5 minutes apart. */
const RETRY_FIRST_MS = 5000;
const RETRY_MAX_MS = 5 * 60 * 1000;
/**
 * How long a harness waits for its servers when it starts, when the model is offered their tools; slower ones keep
 * connecting and appear later. A harness whose MCP tools are for scripts only does not wait: a connecting server is a
 * pending namespace, and a script's call to one of its tools waits for it, as in Pi's coding agent.
 */
export const STARTUP_WAIT_MS = 15000;

/** An entry without `oauth.state`, which the daemon rewrites as tokens refresh, to see whether a reload changed it. */
function source(entry: Record<string, unknown>): string {
  const oauth = entry.oauth;
  if (!oauth || typeof oauth !== "object" || Array.isArray(oauth)) return JSON.stringify(entry);
  const { state: _state, ...rest } = oauth as Record<string, unknown>;
  return JSON.stringify({ ...entry, oauth: rest });
}

/** One server of a harness as `hpi mcp list` shows it. */
export interface ServerInfo {
  name: string;
  kind: "stdio" | "http" | "unknown";
  /** The URL, or the command and its arguments. */
  target: string;
  status: ServerStatus;
  /** Why the server is not connected. */
  error?: string;
  /** The server's own name for itself, from `initialize`. */
  title?: string;
  tools: number;
}

interface State {
  name: string;
  config?: ServerConfig;
  /** The entry as written, to see whether a reload changed it. */
  source: string;
  connection?: Connection;
  status: ServerStatus;
  error?: string;
  tools: Tool[];
  title?: string;
  /** The server's one-line description and its instructions for the model, from `initialize`. */
  description?: string;
  instructions?: string;
  attempts: number;
  retry?: NodeJS.Timeout;
}

/** The longest description on a server's line, in characters, and the most of a server's instructions, in bytes. */
const DESCRIPTION_MAX = 300;
const INSTRUCTIONS_MAX_BYTES = 4096;

function oneLine(text: string, max: number): string | undefined {
  const line = text.replace(/\s+/g, " ").trim();
  if (!line) return undefined;
  return line.length <= max ? line : `${line.slice(0, max - 1).trimEnd()}…`;
}

/** `text` up to `max` UTF-8 bytes, cut at a character, with a note when cut. */
function cut(text: string, max: number): string {
  if (Buffer.byteLength(text) <= max) return text;
  let end = Math.min(text.length, max);
  while (Buffer.byteLength(text.slice(0, end)) > max) end--;
  if (/[\uD800-\uDBFF]/.test(text[end - 1] ?? "")) end--;
  return `${text.slice(0, end).trimEnd()}\n\n(Cut: the server's instructions are longer than 4 KB.)`;
}

const failed = (error: string): ToolExecutionResult =>
  ({ output: [{ type: "text", text: error }], structuredOutput: { error }, isError: true }) as ToolExecutionResult;

const NOT_CONNECTED: Partial<Record<ServerStatus, string>> = {
  "needs-login": "needs sign-in",
  "needs-key": "needs credentials",
  failed: "failed",
};

/**
 * The MCP servers of one harness, from its `.hpi/mcp.json`. Servers connect at the same time, and one that fails does
 * not stop the others or the harness: it is retried in the background, and its tools appear when it connects. Each
 * change publishes a new `mcp` extension through `publish`.
 */
export class McpHost {
  private states = new Map<string, State>();
  private closed = false;
  private started = false;
  private reloading: Promise<void> = Promise.resolve();
  private first: Promise<void> = Promise.resolve();

  constructor(
    readonly workspace: string,
    private readonly callers: readonly ("model" | "tools")[],
    private readonly publish: (extension: Extension) => void,
    private readonly options: { fetch?: McpFetch; env?: NodeJS.ProcessEnv } = {},
  ) {}

  /**
   * Reads `.hpi/mcp.json` and starts connecting every server. When the model is offered MCP tools it waits for the first
   * connection attempt of every server, up to `wait` milliseconds; otherwise it returns at once, and the servers still
   * connecting are pending namespaces. Servers are published as they finish.
   */
  async start(wait = this.callers.includes("model") ? STARTUP_WAIT_MS : 0): Promise<void> {
    const { mcpServers } = await readMcpFile(this.workspace);
    for (const name of Object.keys(mcpServers).sort()) this.states.set(name, this.state(name, mcpServers[name]!));
    let timer: NodeJS.Timeout | undefined;
    this.first = Promise.all([...this.states.values()].map((state) => this.connect(state))).then(() => undefined);
    await Promise.race([
      this.first,
      new Promise((resolve) => {
        timer = setTimeout(resolve, wait);
      }),
    ]);
    clearTimeout(timer);
    this.started = true;
  }

  /** Resolves once the first connection attempt of every server has ended. */
  settled(): Promise<void> {
    return this.first;
  }

  private state(name: string, entry: Record<string, unknown>): State {
    const state: State = { name, source: source(entry), status: "connecting", tools: [], attempts: 0 };
    try {
      state.config = resolveServer(this.workspace, name, entry, this.options.env);
      if (!state.config.enabled) state.status = "disabled";
    } catch (error) {
      state.status = "failed";
      state.error = error instanceof Error ? error.message : String(error);
    }
    return state;
  }

  /** One connection attempt: lists the server's tools, or records why it could not. */
  private async connect(state: State): Promise<void> {
    const config = state.config;
    if (!config || !config.enabled || this.closed) return;
    clearTimeout(state.retry);
    state.retry = undefined;
    if (!state.connection) {
      const connection = new Connection(this.workspace, config, this.options.fetch);
      connection.onToolsChanged = () => void this.refresh(state, connection);
      state.connection = connection;
    }
    const connection = state.connection;
    state.status = "connecting";
    state.error = undefined;
    try {
      const tools = await connection.tools();
      if (state.connection !== connection) return;
      Object.assign(state, { status: "connected", tools, attempts: 0, error: undefined });
      const info = connection.info;
      state.title = info?.title || info?.name;
      const description = (info as { description?: unknown } | undefined)?.description;
      state.description = typeof description === "string" ? oneLine(description, DESCRIPTION_MAX) : undefined;
      const instructions = connection.instructions?.trim();
      state.instructions = instructions ? cut(instructions, INSTRUCTIONS_MAX_BYTES) : undefined;
    } catch (error) {
      if (state.connection !== connection) return;
      const reason = serverError(config, error);
      Object.assign(state, { status: reason.status, error: reason.message, tools: [] });
      if (reason.status === "failed" && !this.closed) {
        const delay = Math.min(RETRY_FIRST_MS * 2 ** state.attempts, RETRY_MAX_MS);
        state.attempts++;
        state.retry = setTimeout(() => void this.connect(state), delay);
        state.retry.unref();
      }
    }
    this.update();
  }

  private async refresh(state: State, connection: Connection): Promise<void> {
    try {
      const tools = await connection.tools();
      if (state.connection !== connection || this.closed) return;
      state.tools = tools;
      this.update();
    } catch {
      // The next call reconnects; the tools stay as they were.
    }
  }

  private update(): void {
    if (this.started && !this.closed) this.publish(this.extension());
  }

  /**
   * The `mcp` extension for the servers as they are now: the tools of the connected servers, and a pending namespace for
   * each server that is connecting, so that a script's call to one of its tools waits for them.
   */
  extension(): Extension {
    const tools: ToolRegistration[] = [];
    const pending: ToolNamespace[] = [];
    const names = new Set<string>();
    for (const state of [...this.states.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      if (state.status === "connecting") pending.push({ ...this.namespace(state), pending: true });
      const connection = state.connection;
      if (state.status !== "connected" || !connection) continue;
      const namespace = this.namespace(state);
      for (const source of state.tools) {
        const name = createMcpToolName(state.name, source.name, (candidate) => names.has(candidate));
        names.add(name);
        tools.push(this.tool(state.name, name, source, connection, namespace));
      }
    }
    const text = this.section();
    return {
      name: "mcp",
      tools,
      ...(pending.length > 0 ? { namespaces: pending } : {}),
      sections: text === undefined ? [] : [section("mcp", () => text)],
    };
  }

  /**
   * A connected server as a code-mode namespace, as the coding agent declares it: `mcp__<server>`, described by the
   * entry's `description`, else the server's own (from `initialize`), else the first line of its instructions, else its
   * title; `api()` shows its instructions with its tools.
   */
  private namespace(state: State): ToolNamespace {
    const summary = mcpServerSummary(state.config?.description ?? state.description, state.instructions) || state.title || "";
    return {
      name: mcpNamespace(state.name),
      description: oneLine(summary, DESCRIPTION_MAX) ?? "",
      ...(state.instructions ? { instructions: state.instructions } : {}),
    };
  }

  private tool(server: string, name: string, source: Tool, connection: Connection, namespace: ToolNamespace): ToolRegistration {
    const parameters = normalizeMcpInputSchema(source.inputSchema);
    // A provider refuses a whole request over one property name it does not accept (`$vectorSearch`); such a tool is
    // never offered to the model, only to scripts.
    const callers = isMcpInputSchemaDeclarable(parameters) ? this.callers : (["tools"] as const);
    return {
      name,
      namespace,
      description: source.description ?? source.title ?? source.name,
      parameters: parameters as ToolRegistration["parameters"],
      callers,
      replay: "unsafe",
      // A declared result may also be the error object; without a declaration any value goes.
      structuredOutputSchema: source.outputSchema ? { anyOf: [source.outputSchema, MCP_ERROR_OUTPUT] } : {},
      async execute(args: unknown, api: ToolExecutionApi, context: Context) {
        const signal = context.abortSignal;
        let result;
        try {
          result = await connection.call(source.name, (args ?? {}) as Record<string, unknown>, signal, (text) => api.output(text));
        } catch (error) {
          // Cancellation stays a rejection; a call that could not be made is a failed call the script can read.
          if (signal?.aborted) throw error;
          return failed(serverError(connection.server, error).message);
        }
        const output = limitContent(toLlmContent(result));
        if (result.isError) {
          const text = output.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n").trim();
          return { ...failed(text || `Tool ${source.name} of server ${server} failed.`), output } as ToolExecutionResult;
        }
        const structuredOutput =
          result.structuredContent ??
          (source.outputSchema ? undefined : output.length === 1 && output[0]?.type === "text" ? output[0].text : output);
        return { output, ...(structuredOutput !== undefined ? { structuredOutput } : {}), isError: false } as ToolExecutionResult;
      },
    } as ToolRegistration;
  }

  /**
   * The `mcp` prompt section: the enabled servers that failed or wait for a sign-in, which the `codemode` section does
   * not list, as the coding agent's `mcp_servers` section does. Connected servers are code-mode namespaces, and
   * connecting ones pending namespaces. `undefined` when no server needs it.
   */
  section(): string | undefined {
    const servers = [...this.states.values()]
      .filter((state) => state.status in NOT_CONNECTED)
      .sort((a, b) => a.name.localeCompare(b.name));
    if (servers.length === 0) return undefined;
    const lines = servers.map((state) => {
      const about = state.config?.description ? `: ${oneLine(state.config.description, DESCRIPTION_MAX)}` : "";
      return `- \`${mcpNamespace(state.name)}\` (${NOT_CONNECTED[state.status]})${about}`;
    });
    return `## MCP servers not connected\n\nTheir tools are not available until they connect.\n\n${lines.join("\n")}`;
  }

  list(): ServerInfo[] {
    return [...this.states.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((state) => {
        const config = state.config;
        return {
          name: state.name,
          kind: config?.kind ?? "unknown",
          target: !config ? "" : config.kind === "http" ? config.url : [config.command, ...config.args].join(" "),
          status: state.status,
          ...(state.error ? { error: state.error } : {}),
          ...(state.title ? { title: state.title } : {}),
          tools: state.tools.length,
        };
      });
  }

  /**
   * Reads `.hpi/mcp.json` again: servers whose entry changed, and new ones, connect again; removed ones close. The rest
   * keep their connections. Resolves when every changed server made its first attempt.
   */
  reload(): Promise<void> {
    const run = this.reloading.catch(() => {}).then(async () => {
      if (this.closed) return;
      const { mcpServers } = await readMcpFile(this.workspace);
      const changed: State[] = [];
      for (const [name, state] of this.states) {
        const entry = mcpServers[name];
        if (entry && source(entry) === state.source) continue;
        this.states.delete(name);
        void this.drop(state);
      }
      for (const name of Object.keys(mcpServers)) {
        if (this.states.has(name)) continue;
        const state = this.state(name, mcpServers[name]!);
        this.states.set(name, state);
        changed.push(state);
      }
      this.update();
      await Promise.all(changed.map((state) => this.connect(state)));
    });
    this.reloading = run;
    return run;
  }

  /** Connects one server again with a new connection, as after a sign-in. */
  async reconnect(name: string): Promise<ServerInfo> {
    const state = this.states.get(name);
    if (!state) throw new McpServerError("failed", `No MCP server named ${name}.`);
    const old = state.connection;
    state.connection = undefined;
    state.attempts = 0;
    void old?.close();
    await this.connect(state);
    return this.list().find((server) => server.name === name)!;
  }

  /** The connection of a server, for sign-in to read its last challenge. */
  connection(name: string): Connection | undefined {
    return this.states.get(name)?.connection;
  }

  private async drop(state: State): Promise<void> {
    clearTimeout(state.retry);
    const connection = state.connection;
    state.connection = undefined;
    await connection?.close();
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.states.values()].map((state) => this.drop(state)));
  }
}
