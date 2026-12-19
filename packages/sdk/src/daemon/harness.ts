import { join } from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { registerHooks } from "node:module";
import {
  BACKGROUND_CONTEXT as context,
  withAbortSignal,
} from "@earendil-works/chord/context";
import { AgentDoc, Harness, createRegistry, defineDocFamily } from "@earendil-works/pi-durable";
import type {
  AgentChange,
  Conversation,
  ConversationId,
  Cursor,
  EntryId,
  Extension,
  HarnessOptions,
  Registry,
  RegistryReader,
  Storage,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type {
  ConversationConfiguration,
  ConversationOptions,
  ConversationPage,
  ConversationSummary,
  HarnessSpec,
  SendOptions,
} from "../types.js";
import { extensionSelection, idField, HpiError, textField } from "../protocol.js";
import { Activities } from "./activities.js";
import { ActivityCapture, type StatusChange } from "./activity-capture.js";
import { ActivityStore } from "./activity-store.js";
import { type BuiltinSlot, load } from "./loader.js";

/** The workspace's extensions as a harness installed them: the built-ins, and `defaultExtensions`. */
type Loaded = {
  /** Counts loads; a reload imports local extensions under new URLs. */
  generation: number;
  slots: Map<string, BuiltinSlot>;
  defaults?: string[];
};

/** Reports a local extension the harness left out, in the daemon's log. */
function warn(cwd: string, error: HpiError): void {
  process.stderr.write(JSON.stringify({ warning: { harness: cwd, code: error.code, message: error.message } }) + "\n");
}

const creationRequest = (kind: string) => defineDocFamily<{ fingerprint: string; conversationId: number }, null>({
  kind, scope: "session", version: 1, family: true,
  initial: () => ({ fingerprint: "", conversationId: 0 }),
  checkpointWhen: () => true,
});
const CreationRequest = creationRequest("hpi.conversation.create");
// Receipts written before the rename from PID. They are still honored, so an old request ID finds its conversation.
const LegacyCreationRequest = creationRequest("pid.conversation.create");

function installedExtensions(
  registry: RegistryReader,
  names: string[],
): Extension[] {
  const snapshot = registry.snapshot();
  return names.map((name) => {
    const extension = snapshot.extension(name);
    if (!extension)
      throw new HpiError(
        "unknown_extension",
        `Unknown extension ${JSON.stringify(name)}`,
        { name, installed: snapshot.installed().map((item) => item.name) },
      );
    return extension;
  });
}
export function modelRef(value: string): {
  provider: string;
  modelId: string;
} {
  textField(value, "model", 1024);
  const slash = value.indexOf("/");
  if (slash < 1 || slash === value.length - 1)
    throw new HpiError(
      "invalid_model",
      "Model must have provider/model format",
    );
  return { provider: value.slice(0, slash), modelId: value.slice(slash + 1) };
}
function cursorDecode(token?: string): Cursor | undefined {
  if (token === undefined) return;
  if (!/^[A-Za-z0-9_-]+$/.test(token) || token.length > 8192)
    throw new HpiError("invalid_cursor", "Invalid conversation cursor");
  try {
    const value = JSON.parse(Buffer.from(token, "base64url").toString());
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error();
    return value;
  } catch {
    throw new HpiError("invalid_cursor", "Invalid conversation cursor");
  }
}
export class Runtime {
  private creating: Promise<unknown> = Promise.resolve();
  private environments = new Map<string, NodeExecutionEnv>();
  private closeHistory?: () => Promise<void>;
  private hooks?: ReturnType<typeof registerHooks>;
  private closeBuiltins?: () => Promise<unknown>;
  /** What built-in extensions gave the daemon to control them, by extension name. */
  readonly services = new Map<string, unknown>();
  private cwd = "";
  /** The installed load of the workspace's extensions. Unset when read-only. */
  private loaded?: Loaded;
  private reloading: Promise<unknown> = Promise.resolve();
  private constructor(
    readonly native: Harness,
    readonly storage: Storage,
    private readonly registry: Registry,
    private readonly models: HarnessOptions["models"],
    private readonly activities?: Activities,
  ) {}
  static async open(
    file: string,
    spec: HarnessSpec,
    models: HarnessOptions["models"],
    options: {
      readOnly?: boolean;
      history?: { store: ActivityStore; harnessId: string };
      activities?: Activities;
      /** Told when a stored commit started or ended a run, or wrote a conversation. */
      changed?: (change: StatusChange) => void;
      failed?: (error: unknown) => void;
    } = {},
  ): Promise<Runtime> {
    const registry = createRegistry();
    const loaded: Loaded = { generation: 1, slots: new Map() };
    const closeBuiltins = () => Promise.allSettled([...loaded.slots.values()].map((slot) => slot.close()));
    let settings: HarnessOptions["settings"];
    let hooks: ReturnType<typeof registerHooks> | undefined;
    if (!options.readOnly) {
      const project = pathToFileURL(
        spec.cwd.endsWith("/") ? spec.cwd : spec.cwd + "/",
      ).href;
      const extensions = pathToFileURL(join(spec.cwd, ".hpi", "extensions") + "/").href;
      // After a reload, a local extension's own modules resolve to new URLs, so Node imports them again. The packages
      // they depend on, in their node_modules, stay loaded.
      const fresh = (result: { url: string }, conditions: readonly string[] | undefined) => {
        if (loaded.generation === 1 || conditions?.includes("require")) return result;
        if (!result.url.startsWith(extensions) || result.url.includes("/node_modules/")) return result;
        const url = new URL(result.url);
        url.searchParams.set("hpi-load", String(loaded.generation));
        return { ...result, url: url.href };
      };
      hooks = registerHooks({
        resolve(specifier, parent, next) {
          // Node's next() mutates its context. Retain the extension's location for a failed runtime lookup.
          const localParent = { ...parent };
          if (
            specifier.startsWith("@earendil-works/") &&
            parent.parentURL?.startsWith(project)
          ) {
            // Extensions share the installed runtime's native package versions, including in npm-free projects.
            try {
              return next(specifier, { ...parent, parentURL: import.meta.url });
            } catch (error) {
              if (
                (error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND"
              )
                throw error;
            }
          }
          return fresh(next(specifier, localParent), parent.conditions);
        },
      });
      try {
        // A local extension that fails to load is left out, so the harness still starts.
        const first = await load(spec.cwd, registry, { skip: (error) => warn(spec.cwd, error) });
        first.install();
        loaded.slots = first.slots;
        loaded.defaults = first.defaults;
        settings = () =>
          loaded.defaults === undefined ? undefined : { extensions: installedExtensions(registry, loaded.defaults) };
      } catch (error) {
        hooks.deregister();
        await closeBuiltins();
        throw error;
      }
    }
    // Durable 1.6.0's storage initializer writes migration bookkeeping even at the current schema.
    // Its supported read-only view is Harness.readOnly over a normally opened SQLite connection.
    let storage: Storage;
    try {
      storage = await openNodeSqliteStorage(file);
    } catch (error) {
      hooks?.deregister();
      await closeBuiltins();
      throw error;
    }
    let runtime: Runtime | undefined;
    let ownedHistory: ReturnType<typeof ActivityStore.open> | undefined;
    const envs = new Map<string, NodeExecutionEnv>();
    try {
      ownedHistory = options.history
        ? undefined
        : ActivityStore.open(file + ".activity");
      const history = options.history ?? {
        store: ownedHistory!.store,
        harnessId: "native",
      };
      const capture = new ActivityCapture(
        storage,
        history.store,
        history.harnessId,
        (items) => options.activities?.publish(items),
        (change) => options.changed?.(change),
      );
      await capture.recover();
      const native = await Harness.open(
        capture.wrap(),
        {
          models,
          registry,
          settings,
          readOnly: options.readOnly,
          env: (target) => {
            const cwd = target.cwd ?? spec.cwd;
            let env = envs.get(cwd);
            if (!env) {
              env = new NodeExecutionEnv({ cwd });
              envs.set(cwd, env);
            }
            return env;
          },
          onReport: (report) => {
            if (report.kind === "storage_failed")
              options.failed?.(report.error);
          },
        },
        context,
      );
      runtime = new Runtime(native, storage, registry, models, options.activities);
      runtime.hooks = hooks;
      // Keep ownership of environments created after open, too.
      runtime.environments = envs;
      runtime.closeHistory = ownedHistory?.close;
      runtime.closeBuiltins = closeBuiltins;
      runtime.cwd = spec.cwd;
      if (!options.readOnly) runtime.loaded = loaded;
      runtime.provideServices();
      return runtime;
    } catch (error) {
      hooks?.deregister();
      await closeBuiltins();
      await storage.close(context).catch(() => {});
      await ownedHistory?.close();
      await Promise.allSettled(
        [...envs.values()].map((env) => env.cleanup(context)),
      );
      throw error;
    }
  }
  resume(): void {
    this.native.resume();
  }
  /**
   * Loads the workspace's extensions again, as at start (config.json, SYSTEM.md, AGENTS.md, skills, local extensions
   * imported anew), and installs them in place of the current ones. Built-ins marked `keep` (MCP) stay as they are.
   * When anything fails to load, nothing changes and the error lists every failure. Conversations keep running; their
   * next model request sees the change. Returns the installed extensions' names.
   */
  async reload(): Promise<{ extensions: string[] }> {
    const result = this.reloading.then(() => this.reloadOnce());
    this.reloading = result.catch(() => {});
    return result;
  }
  private async reloadOnce(): Promise<{ extensions: string[] }> {
    const loaded = this.loaded;
    if (!loaded) throw new HpiError("not_supported", "A read-only harness does not load extensions");
    loaded.generation++;
    const next = await load(this.cwd, this.registry, { previous: loaded.slots });
    // Installed and recorded in one synchronous step, so the defaults always name installed extensions.
    const replaced = next.install(loaded.slots);
    loaded.slots = next.slots;
    loaded.defaults = next.defaults;
    this.provideServices();
    await Promise.all(replaced.map((slot) => slot.close()));
    return { extensions: this.registry.snapshot().installed().map((extension) => extension.name) };
  }
  private provideServices(): void {
    this.services.clear();
    for (const [name, slot] of this.loaded?.slots ?? [])
      if (slot.service !== undefined) this.services.set(name, slot.service);
  }
  async summary(id: ConversationId): Promise<ConversationSummary> {
    const record = await this.native.commit(
      (tx) => tx.conversation(id),
      context,
    );
    if (!record)
      throw new HpiError(
        "conversation_not_found",
        "Conversation does not exist in this harness",
      );
    const agent = await this.native.snapshot(AgentDoc, id, context);
    return {
      id,
      ...(agent?.model
        ? { model: `${agent.model.provider}/${agent.model.modelId}` }
        : {}),
      ...(agent?.thinkingLevel === undefined ? {} : { thinkingLevel: agent.thinkingLevel }),
      ...(record.parent
        ? {
            parent: {
              conversationId: record.parent.conversationId,
              at: record.parent.at,
            },
          }
        : {}),
      ...(record.owner
        ? {
            owner: {
              conversationId: record.owner.conversationId,
              taskId: record.owner.taskId,
            },
          }
        : {}),
    };
  }
  async conversation(id: number): Promise<Conversation> {
    const conversation = await this.native.conversation(
      idField(id) as ConversationId,
      context,
    );
    if (!conversation)
      throw new HpiError(
        "conversation_not_found",
        "Conversation does not exist in this harness",
      );
    return conversation;
  }
  async create(
    spec: HarnessSpec,
    options: ConversationOptions,
  ): Promise<ConversationSummary> {
    // Serialize the read-before-create check. The receipt shares the native creation transaction.
    const result = this.creating.then(() => this.createOnce(spec, options));
    this.creating = result.catch(() => {});
    return result;
  }
  private async createOnce(spec: HarnessSpec, options: ConversationOptions): Promise<ConversationSummary> {
    const policy = options.extensions === undefined ? undefined : extensionSelection(options.extensions);
    if (policy === null) throw new HpiError("invalid_request", "Creation extensions must be an add/remove object");
    // A level is part of the fingerprint only when given, so receipts from before the option still match.
    const fingerprint = JSON.stringify({ model: options.model ?? null, fork: options.fork ?? null,
      at: options.at ?? null, extensions: policy === undefined ? null : { add: policy.add ?? [], remove: policy.remove ?? [] },
      ...(options.thinkingLevel === undefined ? {} : { thinkingLevel: options.thinkingLevel }) });
    const key = options.requestId === undefined ? undefined : createHash("sha256")
      .update(textField(options.requestId, "requestId", 256)).digest("hex");
    if (key) {
      const previous = await this.native.snapshot(CreationRequest, key, context)
        ?? await this.native.snapshot(LegacyCreationRequest, key, context);
      if (previous) {
        if (previous.fingerprint !== fingerprint)
          throw new HpiError("request_id_conflict", "Creation request ID was already used with different options");
        return this.summary(previous.conversationId as ConversationId);
      }
    }
    const init = key ? async (tx: import("@earendil-works/pi-durable").Tx, id: ConversationId) => {
      const receipt = await tx.doc(CreationRequest, key, null);
      receipt.fingerprint = fingerprint;
      receipt.conversationId = id;
    } : undefined;
    const model = options.model ? this.knownModel(options.model) : undefined;
    const extensions = this.extensionChange(options.extensions);
    const thinkingLevel = options.thinkingLevel;
    const agent = {
      cwd: spec.cwd,
      ...(model ? { model } : {}),
      ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
      ...(extensions === undefined ? {} : { extensions }),
    };
    let created: Conversation;
    if (options.fork !== undefined) {
      const parent = await this.conversation(options.fork);
      const at =
        options.at ??
        (await this.native.commit(
          (tx) => tx.latestEntryId(parent.id),
          context,
        ));
      if (at === undefined)
        throw new HpiError(
          "empty_conversation",
          "Cannot fork an empty conversation",
        );
      created = await parent.fork(
        at as EntryId,
        {
          ownership: { kind: "ownerless" },
          agent: {
            ...(model ? { model } : {}),
            ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
            ...(extensions === undefined ? {} : { extensions }),
          },
          init,
        },
        context,
      );
    } else {
      if (!options.model)
        throw new HpiError(
          "model_required",
          "New conversations require a model",
        );
      created = await this.native.createConversation(
        { ownership: { kind: "ownerless" }, agent, init },
        context,
      );
    }
    return this.summary(created.id);
  }
  private extensionChange(value: unknown): AgentChange["extensions"] {
    const selection = extensionSelection(value);
    if (selection === undefined || selection === null) return selection;
    return {
      ...(selection.add === undefined
        ? {}
        : { add: installedExtensions(this.registry, selection.add) }),
      ...(selection.remove === undefined
        ? {}
        : { remove: installedExtensions(this.registry, selection.remove) }),
    };
  }
  /**
   * Pi Durable applies a new model at the conversation's next model request, also within a run in progress; forks and
   * children created afterwards inherit it.
   */
  async configure(
    id: number,
    options: ConversationConfiguration,
  ): Promise<ConversationSummary> {
    const model = options.model === undefined ? undefined : this.knownModel(options.model);
    const extensions = this.extensionChange(options.extensions);
    await (await this.conversation(id)).configure(
      {
        extensions,
        ...(model ? { model } : {}),
        ...(options.thinkingLevel === undefined ? {} : { thinkingLevel: options.thinkingLevel }),
      },
      context,
    );
    return this.summary(id as ConversationId);
  }
  /** A model reference that names a chat model the daemon knows, so a typo fails here and not at the next run. */
  private knownModel(value: string): ReturnType<typeof modelRef> {
    const ref = modelRef(value);
    const models = typeof this.models === "function" ? this.models() : this.models;
    if (!models.getModel(ref.provider, ref.modelId))
      throw new HpiError(
        "invalid_model",
        `Unknown model ${JSON.stringify(value)}. List the models the harness can use with \`hpi models\`.`,
        { model: value },
      );
    return ref;
  }
  async list(limit = 50, token?: string): Promise<ConversationPage> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500)
      throw new HpiError(
        "invalid_limit",
        "Conversation page size must be between 1 and 500",
      );
    const page = await this.native.commit(
      (tx) =>
        tx.scanConversations(
          { order: "descending" },
          limit,
          cursorDecode(token),
        ),
      context,
    );
    const items = await Promise.all(
      page.items.map((item) => this.summary(item.id)),
    );
    return {
      items,
      ...(page.next
        ? { next: Buffer.from(JSON.stringify(page.next)).toString("base64url") }
        : {}),
    };
  }
  async send(
    id: number,
    message: string,
    options: SendOptions & {
      requestId: string;
    },
    signal?: AbortSignal,
  ): Promise<import("../types.js").SendReceipt> {
    const conversation = await this.conversation(id);
    const submission = await this.submitMessage(id, conversation, message, options);
    return {
      submissionId: submission.id,
      requestId: options.requestId,
      ...(options.wait
        ? {
            settlement: await submission.wait(
              signal ? withAbortSignal(signal, context) : context,
            ),
          }
        : {}),
    };
  }
  /** Busy: `whenBusy` applies. Idle: run, reject, or append as a passive native write without a run. */
  private async submitMessage(
    id: number,
    conversation: Conversation,
    message: string,
    options: SendOptions & { requestId: string },
  ) {
    if (options.whenIdle === "append") {
      // A retry returns the original submission, whether it was admitted as an input or a write.
      const existing = await this.storage.submissionByRequest(
        id as ConversationId,
        options.requestId,
        context,
      );
      const handle = existing && (await this.native.submission(existing.id, context));
      if (handle) return handle;
    }
    try {
      return await conversation.submit(
        {
          type: "input",
          content: message,
          requestId: options.requestId,
          whenBusy:
            options.whenBusy === "follow-up" ? "followUp" : options.whenBusy,
          whenIdle:
            options.whenIdle === "reject" || options.whenIdle === "append"
              ? "reject"
              : undefined,
        },
        context,
      );
    } catch (error) {
      if (
        options.whenIdle !== "append" ||
        !(error instanceof Error) ||
        error.name !== "ConversationIdle"
      )
        throw error;
      // The rejected input wrote nothing, so the same request ID now identifies the write.
      return conversation.submit(
        {
          type: "write",
          requestId: options.requestId,
          entry: {
            kind: "hpi.append",
            model: [{ role: "user", content: message, timestamp: Date.now() }],
          },
        },
        context,
      );
    }
  }
  async compact(
    id: number,
    instructions?: string,
    wait?: boolean,
    signal?: AbortSignal,
  ): Promise<import("../types.js").CompactReceipt> {
    const taskId = await (
      await this.conversation(id)
    ).compact(instructions, context);
    if (!wait) return { taskId };
    const waitContext = signal ? withAbortSignal(signal, context) : context;
    const settled = await this.native.waitForTask(taskId, waitContext);
    const outcome = settled.state.outcome;
    const submission =
      outcome.status === "completed" &&
      outcome.result.submissionId !== undefined
        ? await this.native.submission(outcome.result.submissionId, context)
        : undefined;
    return {
      taskId,
      outcome,
      ...(submission ? { settlement: await submission.wait(waitContext) } : {}),
    };
  }
  async abort(
    id: number,
    background = false,
  ): Promise<{
    aborted: true;
  }> {
    await (await this.conversation(id)).abort(context, { background });
    return { aborted: true };
  }
  async close(): Promise<void> {
    try {
      await this.native.close(context);
    } finally {
      await this.closeBuiltins?.();
      await this.closeHistory?.();
      this.activities?.close();
      this.hooks?.deregister();
      await Promise.all(
        [...this.environments.values()].map((env) => env.cleanup(context)),
      );
      this.environments.clear();
    }
  }
}
