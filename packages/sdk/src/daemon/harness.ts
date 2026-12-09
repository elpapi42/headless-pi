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
import { ActivityCapture } from "./activity-capture.js";
import { ActivityStore } from "./activity-store.js";
import { type BuiltinHost, builtins } from "./builtins/index.js";
import { Config } from "./config.js";
import { discoverExtensions } from "./extensions.js";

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
  services = new Map<string, unknown>();
  private constructor(
    readonly native: Harness,
    readonly storage: Storage,
    private readonly registry: RegistryReader,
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
      failed?: (error: unknown) => void;
    } = {},
  ): Promise<Runtime> {
    const registry = createRegistry();
    const closers: (() => Promise<void>)[] = [];
    const services = new Map<string, unknown>();
    const closeBuiltins = () => Promise.allSettled(closers.map((close) => close()));
    let settings: HarnessOptions["settings"];
    let hooks: ReturnType<typeof registerHooks> | undefined;
    if (!options.readOnly) {
      const project = pathToFileURL(
        spec.cwd.endsWith("/") ? spec.cwd : spec.cwd + "/",
      ).href;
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
          return next(specifier, localParent);
        },
      });
      try {
        const config = await Config.read(spec.cwd);
        // Local extensions load first, so a built-in one they replace is never created.
        const local: Extension[] = [];
        const directory = join(spec.cwd, ".hpi", "extensions");
        for (const file of await discoverExtensions(directory)) {
          try {
            const module = await import(pathToFileURL(file).href);
            const exports: unknown[] = Array.isArray(module.default)
              ? module.default
              : [module.default];
            if (
              exports.some(
                (extension) =>
                  !extension ||
                  typeof extension !== "object" ||
                  typeof (extension as Extension).name !== "string",
              )
            )
              throw new Error(
                "Must default-export a Durable extension or array of extensions",
              );
            local.push(...(exports as Extension[]));
          } catch (error) {
            throw new HpiError(
              "invalid_extension",
              `Failed to load extension ${file}: ${String(error)}`,
            );
          }
        }
        for (const builtin of builtins) {
          // A local extension of the same name takes the built-in's place.
          const replacement = local.find((extension) => extension.name === builtin.name);
          if (replacement) {
            registry.install(replacement);
            continue;
          }
          let installed: Extension | undefined;
          let latest: Extension | undefined;
          const host: BuiltinHost = {
            replace(extension) {
              if (!installed) {
                latest = extension;
                return;
              }
              if (registry.snapshot().extension(builtin.name) !== installed) return;
              installed = extension;
              registry.install(extension);
            },
            onClose: (close) => void closers.push(close),
            provide: (service) => void services.set(builtin.name, service),
          };
          let extension: Extension;
          try {
            extension = await builtin.create(spec.cwd, config.section(builtin.name), host);
          } catch (error) {
            if (error instanceof HpiError) throw error;
            throw new HpiError(
              "invalid_extension",
              `Built-in extension ${builtin.name}: ${String(error)}`,
            );
          }
          installed = latest ?? extension;
          registry.install(installed);
        }
        for (const extension of local) registry.install(extension);
        const defaults = config.names("defaultExtensions");
        if (defaults !== undefined) {
          try {
            settings = { extensions: installedExtensions(registry, defaults) };
          } catch (error) {
            throw new HpiError(
              "invalid_config",
              `Invalid ${config.file}: defaultExtensions: ${String(error)}`,
            );
          }
        }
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
      runtime.services = services;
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
    const fingerprint = JSON.stringify({ model: options.model ?? null, fork: options.fork ?? null,
      at: options.at ?? null, extensions: policy === undefined ? null : { add: policy.add ?? [], remove: policy.remove ?? [] } });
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
    const agent = {
      cwd: spec.cwd,
      ...(model ? { model } : {}),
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
    await (await this.conversation(id)).configure({ extensions, ...(model ? { model } : {}) }, context);
    return this.summary(id as ConversationId);
  }
  /** A model reference that names a chat model the daemon knows, so a typo fails here and not at the next run. */
  private knownModel(value: string): ReturnType<typeof modelRef> {
    const ref = modelRef(value);
    const models = typeof this.models === "function" ? this.models() : this.models;
    if (!models.getModel(ref.provider, ref.modelId))
      throw new HpiError(
        "invalid_model",
        `Unknown model ${JSON.stringify(value)}. List the models its workspace can use with \`hpi models\`.`,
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
