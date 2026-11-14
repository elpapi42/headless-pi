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
export type ConversationSummary = {
  id: number;
  model?: string;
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
};
export type ConversationOptions = {
  /** Reuse with identical options after uncertain creation. Scoped to this harness. */
  requestId?: string;
  /** Omission inherits defaults on creation, or the parent's policy when forking. */
  extensions?: ExtensionSelection;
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
export interface AuthInteraction {
  prompt(prompt: AuthPrompt): Promise<string>;
  notify(event: AuthEvent): void;
  signal?: AbortSignal;
}
export interface Client {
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
  auth: {
    login(
      provider: string,
      interaction: AuthInteraction,
    ): Promise<{
      provider: string;
      type: string;
    }>;
  };
  close(): Promise<void>;
}
