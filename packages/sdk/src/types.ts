import type {
  CompactionResult,
  SettledSubmissionRecord,
  TaskOutcome,
} from "@earendil-works/pi-durable";
export type HarnessRef = string;
export type DesiredState = "running" | "stopped" | "absent";
export type HarnessSpec = {
  cwd: string;
  name?: string;
  desired: DesiredState;
};
export type ErrorInfo = {
  code: string;
  message: string;
  details?: unknown;
};
/** A harness after `harnesses.reload`: its ID and the names of its installed extensions, in order. */
export type HarnessReload = { id: string; extensions: string[] };
export type HarnessInfo = HarnessSpec & {
  id: string;
  actual:
    | "starting"
    | "running"
    | "stopping"
    | "stopped"
    | "destroying"
    | "error"
    | "absent";
  error?: ErrorInfo;
};
/** How much a model thinks before it answers, from none to the most a model has. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export type ConversationSummary = {
  id: number;
  model?: string;
  /** Present once a level was set on the conversation or on the one it was forked from. */
  thinkingLevel?: ThinkingLevel;
  parent?: {
    conversationId: number;
    at: number;
  };
  /** Native execution ownership, separate from fork ancestry. */
  owner?: {
    conversationId: number;
    taskId: number;
  };
};
export type ConversationPage = {
  items: ConversationSummary[];
  next?: string;
};
export type ExtensionSelection = {
  /** Appended to harness defaults, with duplicates removed. */
  add?: string[];
  /** Removed from both defaults and additions. */
  remove?: string[];
};
export type ConversationConfiguration = {
  /** Replaces the previous policy; null resets to harness defaults. */
  extensions?: ExtensionSelection | null;
  /**
   * Switches the conversation to this `provider/model`, which must be a chat model the daemon knows. History and id stay;
   * it applies at the next model request, also within a run in progress. Forks and children created afterwards inherit it.
   */
  model?: string;
  /**
   * Sets how much the model thinks, from the next model request on. Forks and children created afterwards inherit it.
   * A model that lacks the level uses the nearest one it has.
   */
  thinkingLevel?: ThinkingLevel;
};
export type ConversationOptions = {
  /** Reuse with identical options after uncertain creation. Scoped to this harness. */
  requestId?: string;
  /** Omission inherits defaults on creation, or the parent's policy when forking. */
  extensions?: ExtensionSelection;
  /**
   * How much the model thinks. Omitted, a new conversation has no level, which Pi treats as "off" (some models cannot
   * turn thinking off and then use their own default), and a fork keeps its parent's. A model that lacks the level
   * uses the nearest one it has.
   */
  thinkingLevel?: ThinkingLevel;
} & (
  | {
      model: string;
      fork?: never;
      at?: never;
    }
  | {
      fork: number;
      at?: number;
      model?: string;
    }
);
export type SendOptions = {
  requestId?: string;
  whenBusy?: "follow-up" | "steer" | "reject";
  /** `append` adds the message to an idle conversation's context without starting a run. */
  whenIdle?: "run" | "append" | "reject";
  wait?: boolean;
};
export type SendReceipt = {
  submissionId: number;
  requestId: string;
  settlement?: SettledSubmissionRecord;
};
export type CompactReceipt = {
  taskId: number;
  outcome?: TaskOutcome<CompactionResult>;
  settlement?: SettledSubmissionRecord;
};
export type DaemonInfo = {
  stateDir: string;
  pid: number;
  instanceId: string;
  /** The address the daemon listens on, as clients on its machine reach it. */
  url?: string;
  /** Whether every request must carry the daemon's token. */
  requireToken?: boolean;
  /** Browser origins allowed to call the API. */
  allowOrigins?: string[];
  /** `Host` values accepted besides the daemon machine's own names. */
  allowHosts?: string[];
  recovering: boolean;
  errors: {
    id: string;
    error: ErrorInfo;
  }[];
};
export type ActivityData =
  | {
      type: "thinking" | "assistant_message" | "user_message";
      conversationId: number;
      entryId: number;
      index: number;
      text: string;
    }
  | {
      type: "image";
      conversationId: number;
      entryId?: number;
      callId?: string;
      index: number;
      source: "user" | "assistant" | "tool";
      mimeType: string;
      base64: string;
    }
  | {
      type: "tool_call";
      conversationId: number;
      callId: string;
      name: string;
      arguments: Record<string, unknown>;
      parentCallId?: string;
      entryId?: number;
      index?: number;
    }
  | {
      type: "tool_result";
      conversationId: number;
      callId: string;
      text?: string;
      error?: ErrorInfo;
      truncated?: true;
      entryId?: number;
    }
  | {
      type: "error";
      conversationId: number;
      code: string;
      message: string;
      taskId?: number;
    };
export type Activity = ActivityData & { cursor: string };
export type WatchOptions = {
  conversationId?: number;
  /** Include the selected conversation's recursively owned descendants. Requires conversationId. */
  tree?: boolean;
  /** "now" (default), "start", or an opaque cursor to resume strictly after its activity. */
  from?: string;
  follow?: boolean;
};
/** A conversation is `busy` while a run is working on an input, and `idle` otherwise. */
export type ConversationState = "busy" | "idle";
export type StatusOptions = {
  /** Include the conversations the conversation owns, at any depth: the tree `watch` shows with `tree`. */
  tree?: boolean;
  /** Answer when the status is this one; at once when it already is. Without it, answer with the status now. */
  wait?: ConversationState;
};
export type ConversationStatus = {
  id: number;
  state: ConversationState;
  /** Why the newest run ended without an answer, when it did and no run started since. Only while idle. */
  failure?: { reason: string; detail?: string };
};
export type Status = {
  /** `busy` when any listed conversation is busy. */
  state: ConversationState;
  /** The conversation, then with `tree` the conversations it owns, in ID order. */
  conversations: ConversationStatus[];
};
export interface ActivitySubscription extends AsyncIterable<Activity> {
  close(): Promise<void>;
}
export type AuthEvent =
  | {
      type: "info" | "progress";
      message: string;
      links?: readonly {
        url: string;
        label?: string;
      }[];
    }
  | {
      type: "auth_url";
      url: string;
      instructions?: string;
    }
  | {
      type: "device_code";
      userCode: string;
      verificationUri: string;
      intervalSeconds?: number;
      expiresInSeconds?: number;
    };
export type AuthPrompt =
  | {
      type: "text" | "secret" | "manual_code";
      message: string;
      placeholder?: string;
      signal?: AbortSignal;
    }
  | {
      type: "select";
      message: string;
      options: readonly {
        id: string;
        label: string;
        description?: string;
      }[];
      signal?: AbortSignal;
    };
/** A saved credential. `provider` is `base@account` for a named account. Never contains secrets. */
export type CredentialInfo = {
  provider: string;
  type: string;
};
/** A chat model that a conversation can use now: its provider is configured. */
export type ModelInfo = {
  /** `provider/id`, the value conversations accept as `model`. */
  model: string;
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
  input: string[];
  contextWindow: number;
  maxTokens: number;
};
export interface AuthInteraction {
  prompt(prompt: AuthPrompt): Promise<string>;
  notify(event: AuthEvent): void;
  signal?: AbortSignal;
}
export interface Client {
  /**
   * Whether the connected daemon is this machine's own: the one that wrote its address in this user's runtime
   * directory. Only then do paths on this machine, such as the current directory, mean anything to it.
   */
  readonly local: boolean;
  /** The daemon's process, address, state directory, and harnesses that failed to recover. */
  health(): Promise<DaemonInfo>;
  /**
   * Controls the connected daemon, which may be on another machine. The daemon acts on its own systemd service, so
   * these fail with `not_supported` for a daemon that `startDaemon()` did not install. Starting a daemon is not
   * here: nothing answers before it runs.
   */
  daemon: {
    /**
     * Restarts the daemon and waits until the new instance has recovered its harnesses. This client stays connected
     * to the new instance; its open subscriptions end with `daemon_restarted`.
     */
    restart(options?: { timeoutMs?: number }): Promise<DaemonInfo>;
    /**
     * Stops the daemon and uninstalls its service, keeping data and credentials, and waits until it no longer
     * answers. This client is closed. Starting the daemon again takes access to its machine.
     */
    stop(options?: { timeoutMs?: number }): Promise<{ stopped: true }>;
    /**
     * The token the daemon requires. `rotate` makes the daemon save a new one and restart: the old token stops
     * working, and this client continues with the new one.
     */
    token(options?: { rotate?: boolean; timeoutMs?: number }): Promise<{ token: string; rotated: boolean }>;
  };
  harnesses: {
    start(
      ref: HarnessRef,
      options?: {
        name?: string;
      },
    ): Promise<HarnessInfo>;
    list(): Promise<HarnessInfo[]>;
    stop(ref: HarnessRef): Promise<HarnessInfo>;
    destroy(ref: HarnessRef): Promise<HarnessInfo>;
    /**
     * Loads a running harness's workspace again (config.json, SYSTEM.md, AGENTS.md, skills, local extensions) and
     * installs it in place, without stopping its conversations; their next model request sees the change. The MCP
     * servers stay connected. When anything fails to load, nothing changes and the error lists every failure.
     */
    reload(ref: HarnessRef): Promise<HarnessReload>;
  };
  conversations: {
    create(
      ref: HarnessRef,
      options: ConversationOptions,
    ): Promise<ConversationSummary>;
    configure(
      ref: HarnessRef,
      conversationId: number,
      options: ConversationConfiguration,
    ): Promise<ConversationSummary>;
    list(
      ref: HarnessRef,
      options?: {
        limit?: number;
        cursor?: string;
      },
    ): Promise<ConversationPage>;
  };
  send(
    ref: HarnessRef,
    conversationId: number,
    message: string,
    options?: SendOptions,
  ): Promise<SendReceipt>;
  watch(ref: HarnessRef, options?: WatchOptions): Promise<ActivitySubscription>;
  /**
   * Whether a conversation is working: `busy` while it has a run, `idle` otherwise. `tree` counts the conversations
   * it owns too, background work included, and lists each. `wait` answers once the status is the given one. `idle`
   * says that nothing runs at that moment: a new message or a schedule can start a run right after.
   */
  status(ref: HarnessRef, conversationId: number, options?: StatusOptions): Promise<Status>;
  compact(
    ref: HarnessRef,
    conversationId: number,
    options?: {
      instructions?: string;
      wait?: boolean;
    },
  ): Promise<CompactReceipt>;
  abort(
    ref: HarnessRef,
    conversationId: number,
    options?: {
      background?: boolean;
    },
  ): Promise<{
    aborted: true;
  }>;
  /**
   * The provider sign-ins of a harness: those of its directory, in `.hpi/auth.json` there. `ref` names a registered
   * harness, running or stopped. A harness uses the sign-ins of its own directory and no other.
   */
  auth: {
    /** `account` signs in a second identity for the provider, saved and addressed as `provider@account`. */
    login(
      ref: HarnessRef,
      provider: string,
      interaction: AuthInteraction,
      options?: {
        account?: string;
      },
    ): Promise<CredentialInfo>;
    list(ref: HarnessRef): Promise<CredentialInfo[]>;
    /** Removes the saved credential. A named account stops existing with it. */
    logout(ref: HarnessRef, provider: string): Promise<{
      provider: string;
      removed: true;
    }>;
  };
  models: {
    /** Chat models of every provider the harness's directory is signed in to, or of one of them. */
    list(ref: HarnessRef, options?: { provider?: string }): Promise<ModelInfo[]>;
  };
  /**
   * The MCP servers of a harness: those of its directory, in `.hpi/mcp.json` there. `ref` names a registered harness,
   * running or stopped. The daemon writes the file and reloads the harness after each change, when it runs. `add` and `login` may prompt through `interaction`, as
   * `auth.login` does.
   */
  mcp: {
    list(ref: HarnessRef): Promise<McpServerInfo[]>;
    /**
     * Saves the entry, then (unless `login: false`) asks the server what it needs: OAuth sign-in in a browser (or with a
     * device code, `device: true`), a key, or a client secret. A failed sign-in leaves the entry saved.
     */
    add(
      ref: HarnessRef,
      name: string,
      server: McpServerEntry,
      interaction: AuthInteraction,
      options?: { login?: boolean; device?: boolean },
    ): Promise<McpServerInfo>;
    login(ref: HarnessRef, name: string, interaction: AuthInteraction, options?: { device?: boolean }): Promise<McpServerInfo>;
    /** Forgets the server's tokens. The provider is not told. */
    logout(ref: HarnessRef, name: string): Promise<McpServerInfo>;
    /**
     * Sets the server's one-line description in `.hpi/mcp.json`, which names it to the model in the `codemode` section,
     * or removes it with an empty text. A running harness connects the server again.
     */
    describe(ref: HarnessRef, name: string, description: string): Promise<McpServerInfo>;
    remove(ref: HarnessRef, name: string): Promise<{ name: string; removed: true }>;
    /** Reads the file again in running harnesses and connects one server, or all, again. */
    reconnect(ref: HarnessRef, name?: string): Promise<McpServerInfo[]>;
  };
  close(): Promise<void>;
}
/** An entry of `.hpi/mcp.json`: `{ command, args?, env?, cwd? }` or `{ url, headers?, headersCommand?, oauth? }`, plus `timeout?` and `enabled?`. */
export type McpServerEntry = Record<string, unknown>;
/** One MCP server of a harness, as `hpi mcp` reports it. Never contains secrets. */
export type McpServerInfo = {
  name: string;
  kind: "stdio" | "http" | "unknown";
  /** The URL, or the command and its arguments. */
  target: string;
  enabled: boolean;
  auth: "none" | "headers" | "headers-command" | "oauth" | "client-credentials";
  /** Whether OAuth or client credentials tokens are saved. */
  signedIn: boolean;
  /** From the harness when it runs, or a test connection after a change; absent when unknown. */
  status?: "connecting" | "connected" | "needs-login" | "needs-key" | "failed" | "disabled";
  error?: string;
  /** The server's name for itself. */
  title?: string;
  tools?: number;
  /** The entry's one line about the server, set with `describe`, which the model reads in the `codemode` section. */
  description?: string;
};
