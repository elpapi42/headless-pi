import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import {
  CombinedAutocompleteProvider,
  Container,
  isViewportTUI,
  Markdown,
  setCapabilityOverrides,
  setKeybindings,
  Spacer,
  TruncatedText,
} from "@earendil-works/pi-tui";
import type { Component, SlashCommand, Terminal } from "@earendil-works/pi-tui";
import { HpiError } from "@elpapi42/headless-pi-sdk";
import type {
  Activity,
  ActivitySubscription,
  AuthEvent,
  AuthPrompt,
  Client,
  ConversationSummary,
  HarnessInfo,
  ModelInfo,
} from "@elpapi42/headless-pi-sdk";
import { createHeader, Footer, ListSelector } from "./components.js";
import {
  AssistantMessageComponent,
  CustomEditor,
  codemodeRenderers,
  compareProviders,
  copyToClipboard,
  createChatViewport,
  createInteractiveTui,
  createInteractiveTuiReference,
  DynamicBorder,
  defaultModelPerProvider,
  editInExternalEditor,
  ExtensionSelectorComponent,
  FooterDataProvider,
  findMatchingProviders,
  getAgentDir,
  getEditorTheme,
  getMarkdownTheme,
  InteractiveThemeController,
  KeybindingsManager,
  keyText,
  LoginDialogComponent,
  loadAllHighlightLanguages,
  ModelSelectorComponent,
  OAuthSelectorComponent,
  onThemeChange,
  SettingsManager,
  stopThemeWatcher,
  ThemedText,
  ToolExecutionComponent,
  theme,
  UserMessageComponent,
  UserMessageSelectorComponent,
  withBuiltInRenderers,
} from "./pi.js";
import { EXTENSION_NAME, MESSAGE_TOOL } from "./setup.js";
import type { Target } from "./setup.js";
import { loadState, saveState, statePath } from "./state.js";

// biome-ignore lint/suspicious/noExplicitAny: Pi's components are used as they are, without their internal types
type Any = any;

export type AppOptions = {
  target: Target;
  version: string;
  /** Open this conversation instead of the harness's last one. */
  conversationId?: number;
  /** Start with no conversation; the first message creates one. */
  fresh?: boolean;
  /** `provider/model` for a new conversation. */
  model?: string;
  /** Tests give a terminal of their own, Pi settings, and a way to see the exit instead of ending the process. */
  terminal?: Terminal;
  settings?: Record<string, unknown>;
  exit?: (code: number) => void;
};

type Selected = { component: Component; focus: Component; dispose?: () => void };
type NestedCall = { name: string; args: string; status: "running" | "ok" | "error"; durationMs?: number; error?: string };
type PendingTool = { component: Any; calls: NestedCall[]; images: Any[] };
type LoginOption = {
  id: string;
  name: string;
  authType: "oauth" | "api_key";
  method?: Any;
  status?: { kind: "configured"; type: "oauth" | "api_key"; source?: string };
  subscription?: boolean;
};

/** Commands of the Pi coding agent that have no counterpart in Headless Pi. Typing one says so instead of sending it. */
const UNSUPPORTED = new Set([
  "settings",
  "tree",
  "thinking",
  "scoped-models",
  "export",
  "import",
  "share",
  "bug",
  "name",
  "changelog",
  "trust",
  "reload",
]);

const COMMANDS: SlashCommand[] = [
  { name: "model", description: "Select model (opens selector UI)", argumentHint: "<provider/model>" },
  { name: "login", description: "Configure provider authentication", argumentHint: "<provider>" },
  { name: "logout", description: "Remove provider authentication" },
  { name: "new", description: "Start a new conversation" },
  { name: "resume", description: "Resume another conversation" },
  { name: "fork", description: "Create a new fork from a previous user message" },
  { name: "clone", description: "Duplicate the current conversation at the current position" },
  { name: "compact", description: "Manually compact the conversation context" },
  { name: "copy", description: "Copy last agent message to clipboard" },
  { name: "session", description: "Show harness and conversation info" },
  { name: "hotkeys", description: "Show all keyboard shortcuts" },
  { name: "quit", description: "Quit" },
];

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Pi's display settings, when the Pi coding agent is set up on this machine. Read only; nothing is written back. */
function piSettings(): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(readFileSync(join(getAgentDir(), "settings.json"), "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function findOnPath(program: string): string | undefined {
  try {
    return execFileSync("which", [program], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

function splitModel(model: string): { provider: string; id: string } {
  const slash = model.indexOf("/");
  return slash === -1 ? { provider: "", id: model } : { provider: model.slice(0, slash), id: model.slice(slash + 1) };
}

/**
 * The terminal chat. It is Pi's interactive mode with the engine swapped: the screen is built from Pi's components,
 * laid out and driven the way Pi's own controller does it, and everything the agent does comes from a Headless Pi
 * conversation's activity instead of an agent session in this process.
 */
export class App {
  private readonly client: Client;
  private readonly harness: HarnessInfo;
  private readonly instanceId: string;
  /** The harness has the message extension, as far as the chat knows: new conversations ask for it either way. */
  private extension: boolean;
  /** This conversation's agent speaks through the message tool, so its plain assistant text is shown as working notes. */
  private viaTool = false;
  private readonly settings: Any;
  private readonly keybindings: Any;
  private renderer: Any;
  private readonly ui: Any;
  private readonly themeController: Any;
  private readonly footerData?: Any;
  private readonly headerContainer = new Container();
  private readonly chatContainer = new Container();
  private readonly documentContainer = new Container();
  private readonly pendingContainer = new Container();
  private readonly statusContainer = new Container();
  private readonly editorContainer = new Container();
  private readonly footerContainer = new Container();
  private readonly editor: Any;
  private fullscreenRoot?: Any;
  private started = false;
  private stopping = false;
  private readonly cleanups: (() => void)[] = [];

  private models: ModelInfo[] = [];
  private providerCount = 0;
  private model?: ModelInfo;
  private conversationId?: number;
  private subscription?: ActivitySubscription;
  /** Raised whenever another conversation is opened, so a stale watch stops applying activity. */
  private generation = 0;
  /** Runs this client started and that have not settled. */
  private busy = 0;
  private lastActivityAt = 0;
  private queued: { text: string; kind: "steer" | "follow-up" }[] = [];

  private readonly pendingTools = new Map<string, PendingTool>();
  private readonly nestedCalls = new Map<string, { parent: PendingTool; call: NestedCall; startedAt: number }>();
  private readonly messageCalls = new Set<string>();
  private assistant?: { entryId: number; component: Any; content: Any[] };
  /** The user's messages, each with the conversation's last entry before it: where a fork from that message ends. */
  private userMessages: { id: string; text: string; after?: number }[] = [];
  private lastEntryId?: number;
  private lastAgentText?: string;
  private toolsExpanded = false;
  private hideThinking: boolean;
  private lastStatus?: { spacer: Component; text: Any; message: string };
  private activeSelector?: { token: object; dispose?: () => void };
  private lastInterruptAt = 0;
  private finished?: () => void;
  /** The start has read the harness's models and last conversation. What is typed before waits for it. */
  private ready: Promise<void> = Promise.resolve();

  constructor(private readonly options: AppOptions) {
    this.client = options.target.client;
    this.harness = options.target.harness;
    this.instanceId = options.target.instanceId;
    this.extension = options.target.extension;
    this.settings = SettingsManager.inMemory(options.settings ?? piSettings());
    setCapabilityOverrides(this.settings.getTerminalCapabilityOverrides());
    this.renderer = createInteractiveTui({
      tuiMode: this.settings.getTuiMode(),
      showHardwareCursor: this.settings.getShowHardwareCursor(),
      logDirectory: dirname(statePath()),
      terminal: options.terminal,
      fullscreenCopyOnSelect: this.settings.getFullscreenCopyOnSelect(),
      fullscreenWheelScrollLines: this.settings.getFullscreenWheelScrollLines(),
    });
    this.ui = createInteractiveTuiReference(() => this.renderer);
    this.ui.setClearOnShrink(this.settings.getClearOnShrink());
    this.documentContainer.addChild(this.headerContainer);
    this.documentContainer.addChild(this.chatContainer);
    this.keybindings = options.settings ? KeybindingsManager.create(join(dirname(statePath()), "none")) : KeybindingsManager.create();
    setKeybindings(this.keybindings);
    this.editor = new CustomEditor(this.ui, getEditorTheme() as never, this.keybindings, {
      paddingX: this.settings.getEditorPaddingX(),
      autocompleteMaxVisible: this.settings.getAutocompleteMaxVisible(),
      embedWorkingStatus: true,
    } as never);
    this.editorContainer.addChild(this.editor);
    if (this.client.local) this.footerData = new FooterDataProvider(this.harness.cwd);
    this.footerContainer.addChild(
      new Footer(() => ({
        ...(this.client.local ? { cwd: this.harness.cwd } : {}),
        branch: this.footerData?.getGitBranch() ?? undefined,
        harness: this.harness.name ?? this.harness.id,
        ...(this.conversationId === undefined ? {} : { conversationId: this.conversationId }),
        ...(this.model ? { model: { provider: this.model.provider, id: this.model.id } } : {}),
        providerCount: this.providerCount,
      })),
    );
    this.hideThinking = this.settings.getHideThinkingBlock();
    this.themeController = new InteractiveThemeController(this.ui, {
      getSettingsManager: () => this.settings,
      // A theme that Pi gets from one of its packages cannot be loaded here; the system theme is used without a word.
      showError: () => {},
      onChanged: () => this.updateEditorBorder(),
    });
  }

  /** Runs the chat until the person quits. */
  async run(): Promise<void> {
    const finished = new Promise<void>((resolve) => {
      this.finished = resolve;
    });
    await this.init();
    this.ready = this.start();
    await this.ready;
    await finished;
  }

  /** What the screen shows at a width, top to bottom, whatever the terminal scrolled away. For tests. */
  lines(width = 100): string[] {
    return [this.documentContainer, this.pendingContainer, this.statusContainer, this.editorContainer, this.footerContainer].flatMap(
      (container) => [...container.render(width)],
    );
  }

  /** Ends the chat as the quit command does. */
  quit(): Promise<void> {
    return this.shutdown();
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Screen
  // ---------------------------------------------------------------------------------------------------------------

  private mount(tui: Any, components: Component[]): void {
    for (const component of components) tui.addChild(component);
    if (isViewportTUI(tui)) tui.setLayoutRoot(this.fullscreenRoot);
  }

  private async init(): Promise<void> {
    this.registerProcessHandlers();
    const viewport = createChatViewport({
      document: this.documentContainer,
      pendingMessages: this.pendingContainer,
      status: this.statusContainer,
      editor: this.editorContainer,
      footer: this.footerContainer,
      scrollbar: this.settings.getFullscreenScrollbar(),
      scrollbarTrackStyle: (text: string) => theme.fg("scrollbarTrack", text),
      scrollbarThumbStyle: (text: string) => theme.fg("scrollbarThumb", text),
    });
    this.fullscreenRoot = viewport.root;
    this.mount(this.renderer, [
      this.documentContainer,
      this.pendingContainer,
      this.statusContainer,
      this.editorContainer,
      this.footerContainer,
    ]);
    this.editor.onAction("app.clear", () => this.handleClear());
    this.editor.onCtrlD = () => void this.shutdown();
    this.ui.setFocus(this.editor);
    this.ui.setSuspendSignalHandler(() => this.suspend());
    this.ui.start();
    this.started = true;
    this.themeController.applyFromSettings();
    // The header bakes theme colors into its text, so it waits for the terminal to report its colors.
    await this.themeController.waitForTerminalColors();
    this.headerContainer.addChild(new Spacer(1));
    this.headerContainer.addChild(createHeader(this.options.version, () => this.toolsExpanded));
    this.headerContainer.addChild(new Spacer(1));
    this.updateEditorBorder();
    this.setupKeys();
    this.editor.setAutocompleteProvider(
      new CombinedAutocompleteProvider(this.commands(), this.client.local ? this.harness.cwd : process.cwd(), findOnPath("fd")),
    );
    this.ui.terminal.setTitle(`hpi - ${this.harness.name ?? this.harness.id} - ${basename(this.harness.cwd)}`);
    onThemeChange(() => {
      this.ui.invalidate();
      this.updateEditorBorder();
      this.ui.requestRender();
    });
    this.footerData?.onBranchChange(() => this.ui.requestRender());
    this.ui.requestRender();
    void loadAllHighlightLanguages().then(() => {
      if (!this.started) return;
      this.ui.invalidate();
      this.ui.requestRender();
    });
  }

  /** The first conversation and model, and the sign-in when the harness has none. */
  private async start(): Promise<void> {
    await this.refreshModels().catch((error) => this.showError(errorText(error)));
    const state = this.options.fresh ? {} : await loadState(this.instanceId, this.harness.id);
    const conversationId = this.options.conversationId ?? (this.options.fresh ? undefined : state.conversationId);
    let summary: ConversationSummary | undefined;
    if (conversationId !== undefined) {
      summary = await this.findConversation(conversationId).catch(() => undefined);
      if (!summary && this.options.conversationId !== undefined)
        this.showError(`Harness ${this.harness.name ?? this.harness.id} has no conversation ${conversationId}`);
    }
    const wanted = summary?.model ?? this.options.model ?? state.model;
    this.model = (wanted ? this.lookupModel(wanted) : undefined) ?? this.defaultModel();
    if (this.options.model && !summary && this.model?.model !== this.options.model)
      this.showWarning(`Model ${this.options.model} is not available in this harness.`);
    if (summary) await this.openConversation(summary.id);
    if (!this.models.length) {
      this.showWarning("No models available. Sign in to a provider to start.");
      this.showLoginTypeSelector();
    }
    this.ui.requestRender();
  }

  private stopScreen(): void {
    this.disposeSelector();
    this.themeController.disableAutoSync();
    this.footerData?.dispose();
    stopThemeWatcher();
    if (this.started) {
      if (this.renderer.mode === "fullscreen" && this.settings.getFullscreenExitOutput() === "transcript") {
        // Leave the conversation in the terminal's scrollback, as Pi does: render it once on the main screen.
        while (this.renderer.hasOverlayEntries) this.renderer.hideOverlay();
        this.switchToRegular();
        this.renderer.renderNow();
      }
      this.ui.stop({ preserveScreen: this.renderer.mode === "fullscreen" });
      this.started = false;
    }
    for (const cleanup of this.cleanups.splice(0)) cleanup();
  }

  private switchToRegular(): void {
    const previous = this.renderer;
    if (previous.mode === "regular") return;
    const components = [...previous.children];
    const terminal = previous.terminal;
    previous.stop({ preserveScreen: true });
    previous.setFocus(null);
    previous.clear();
    if (isViewportTUI(previous)) previous.setLayoutRoot(undefined);
    const next = createInteractiveTui({
      tuiMode: "regular",
      showHardwareCursor: previous.getShowHardwareCursor(),
      logDirectory: dirname(statePath()),
      terminal,
    });
    this.renderer = next;
    this.mount(next, components);
    next.invalidate();
  }

  private async shutdown(code = 0): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.generation++;
    try {
      this.themeController.disableAutoSync();
      await this.ui.terminal.drainInput(1000);
    } catch {
      // A terminal that is gone cannot be drained.
    }
    this.stopScreen();
    await this.subscription?.close().catch(() => {});
    await this.client.close().catch(() => {});
    if (this.conversationId !== undefined && !this.options.exit) {
      const harness = this.harness.name ?? this.harness.id;
      process.stdout.write(`\x1b[2mTo resume this conversation:\x1b[0m\nhpi-tui -h ${harness} -c ${this.conversationId}\n`);
    }
    this.finished?.();
    if (this.options.exit) this.options.exit(code);
    else process.exit(code);
  }

  private registerProcessHandlers(): void {
    if (this.options.exit) return;
    for (const signal of ["SIGTERM", "SIGHUP"] as const) {
      const handler = () => void this.shutdown();
      process.prependListener(signal, handler);
      this.cleanups.push(() => process.off(signal, handler));
    }
    // Restore the terminal before the process dies on anything unexpected.
    const crash = (error: unknown) => {
      try {
        this.stopScreen();
      } catch {
        // The terminal may already be gone.
      }
      process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
      process.exit(1);
    };
    process.prependListener("uncaughtException", crash);
    process.prependListener("unhandledRejection", crash);
    this.cleanups.push(() => {
      process.off("uncaughtException", crash);
      process.off("unhandledRejection", crash);
    });
  }

  private suspend(): void {
    const keepAlive = setInterval(() => {}, 2 ** 30);
    const ignore = () => {};
    process.on("SIGINT", ignore);
    process.once("SIGCONT", () => {
      clearInterval(keepAlive);
      process.removeListener("SIGINT", ignore);
      this.ui.start();
      this.ui.requestRender(true);
    });
    try {
      this.ui.stop();
      process.kill(0, "SIGTSTP");
    } catch (error) {
      clearInterval(keepAlive);
      process.removeListener("SIGINT", ignore);
      throw error;
    }
  }

  private updateEditorBorder(): void {
    this.editor.borderColor = theme.getThinkingBorderColor("medium");
    this.ui.requestRender();
  }

  private markdownTheme(): Any {
    return { ...getMarkdownTheme(), codeBlockIndent: this.settings.getCodeBlockIndent() };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Status lines
  // ---------------------------------------------------------------------------------------------------------------

  /** A dim status line. Statuses in a row replace each other, as in Pi, so they do not pile up. */
  private showStatus(message: string): void {
    const children = this.chatContainer.children;
    const last = children[children.length - 1];
    const before = children[children.length - 2];
    if (this.lastStatus && last === this.lastStatus.text && before === this.lastStatus.spacer) {
      this.lastStatus.message = message;
      this.lastStatus.text.invalidate();
      this.ui.requestRender();
      return;
    }
    const status = { spacer: new Spacer(1) as Component, text: undefined as Any, message };
    status.text = new ThemedText(() => theme.fg("dim", status.message), 1, 0);
    this.chatContainer.addChild(status.spacer);
    this.chatContainer.addChild(status.text);
    this.lastStatus = status;
    this.ui.requestRender();
  }

  private showError(message: string): void {
    this.chatContainer.addChild(new Spacer(1));
    this.chatContainer.addChild(new ThemedText(() => theme.fg("error", `Error: ${message}`), this.settings.getOutputPad(), 0));
    this.ui.requestRender();
  }

  private showWarning(message: string): void {
    this.chatContainer.addChild(new Spacer(1));
    this.chatContainer.addChild(new ThemedText(() => theme.fg("warning", `Warning: ${message}`), 1, 0));
    this.ui.requestRender();
  }

  /** Runs something a key or command started; a failure becomes an error line instead of ending the program. */
  private guard(work: () => unknown): void {
    void (async () => {
      try {
        await work();
      } catch (error) {
        this.showError(errorText(error));
      }
    })();
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Keys and commands
  // ---------------------------------------------------------------------------------------------------------------

  private commands(): SlashCommand[] {
    return COMMANDS.map((command) =>
      command.name === "model"
        ? {
            ...command,
            getArgumentCompletions: (prefix: string) => {
              const query = prefix.toLowerCase();
              const items = this.models
                .filter((model) => model.model.toLowerCase().includes(query))
                .map((model) => ({ value: model.model, label: model.id, description: model.provider }));
              return items.length ? items : null;
            },
          }
        : command,
    );
  }

  private setupKeys(): void {
    const editor = this.editor;
    editor.onEscape = () => this.handleEscape();
    editor.onAction("app.suspend", () => this.suspend());
    editor.onAction("app.thinking.cycle", () => this.showStatus("Thinking levels are not available in Headless Pi"));
    editor.onAction("app.model.cycleForward", () => this.guard(() => this.cycleModel(1)));
    editor.onAction("app.model.cycleBackward", () => this.guard(() => this.cycleModel(-1)));
    editor.onAction("app.model.select", () => this.showModelSelector());
    editor.onAction("app.tools.expand", () => this.setToolsExpanded(!this.toolsExpanded));
    editor.onAction("app.thinking.toggle", () => this.toggleThinking());
    editor.onAction("app.editor.external", () => this.guard(() => this.openExternalEditor()));
    editor.onAction("app.message.copy", () => this.guard(() => this.copyLastMessage()));
    editor.onAction("app.message.followUp", () => {
      const text = (editor.getExpandedText?.() ?? editor.getText()).trim();
      if (!text) return;
      editor.setText("");
      editor.addToHistory?.(text);
      this.guard(() => this.send(text, "follow-up"));
    });
    editor.onAction("app.message.dequeue", () => this.showStatus("Queued messages cannot be taken back in Headless Pi"));
    editor.onAction("app.session.new", () => this.newConversation());
    editor.onAction("app.session.tree", () => this.showStatus("/tree is not available in Headless Pi"));
    editor.onAction("app.session.fork", () => this.showForkSelector());
    editor.onAction("app.session.resume", () => this.guard(() => this.showResumeSelector()));
    editor.onSubmit = (text: string) => this.guard(() => this.handleSubmit(text.trim()));
  }

  private async handleSubmit(text: string): Promise<void> {
    if (!text) return;
    await this.ready;
    const [head = "", ...rest] = text.split(/\s+/);
    const argument = rest.join(" ").trim();
    if (head.startsWith("/")) {
      const name = head.slice(1);
      if (UNSUPPORTED.has(name)) {
        this.showStatus(`/${name} is not available in Headless Pi`);
        return;
      }
      switch (name) {
        case "model":
          return this.handleModelCommand(argument || undefined);
        case "login":
          return this.handleLoginCommand(argument || undefined);
        case "logout":
          return this.showLogoutSelector();
        case "new":
          return this.newConversation();
        case "resume":
          return this.showResumeSelector();
        case "fork":
          return this.showForkSelector();
        case "clone":
          return this.fork();
        case "compact":
          return this.compact(argument || undefined);
        case "copy":
          return this.copyLastMessage();
        case "session":
          return this.showSessionInfo();
        case "hotkeys":
          return this.showHotkeys();
        case "quit":
          return this.shutdown();
      }
    }
    this.editor.addToHistory?.(text);
    await this.send(text, "steer");
  }

  /** Escape interrupts work: a run this client started, or one whose activity arrived in the last minute. */
  private handleEscape(): void {
    if (this.conversationId === undefined) return;
    if (this.busy === 0 && Date.now() - this.lastActivityAt > 60_000) return;
    const conversationId = this.conversationId;
    // An interrupt drops the messages still waiting for the agent. As in Pi, they go back into the editor.
    const waiting = this.queued.map((item) => item.text);
    if (waiting.length) {
      const current = this.editor.getText().trim();
      this.editor.setText([...waiting, ...(current ? [current] : [])].join("\n\n"));
      this.queued = [];
      this.renderQueued();
    }
    this.guard(() => this.client.abort(this.harness.id, conversationId));
  }

  private handleClear(): void {
    const now = Date.now();
    if (now - this.lastInterruptAt < 500) {
      void this.shutdown();
      return;
    }
    this.editor.setText("");
    this.ui.requestRender();
    this.lastInterruptAt = now;
  }

  private setToolsExpanded(expanded: boolean): void {
    this.toolsExpanded = expanded;
    for (const container of [this.headerContainer, this.chatContainer])
      for (const child of container.children) {
        if (typeof (child as Any).setExpanded === "function") (child as Any).setExpanded(expanded);
        else child.invalidate?.();
      }
    this.showStatus(`Tool output: ${expanded ? "expanded" : "collapsed"}`);
  }

  private toggleThinking(): void {
    this.hideThinking = !this.hideThinking;
    for (const child of this.chatContainer.children)
      if (child instanceof AssistantMessageComponent) child.setHideThinkingBlock(this.hideThinking);
    this.showStatus(`Thinking blocks: ${this.hideThinking ? "hidden" : "visible"}`);
  }

  private async openExternalEditor(): Promise<void> {
    if (!editInExternalEditor) return;
    const command: string | undefined = this.settings.getExternalEditorCommand();
    if (!command) {
      this.showStatus("No external editor: set VISUAL or EDITOR");
      return;
    }
    const content = this.editor.getExpandedText?.() ?? this.editor.getText();
    this.ui.stop();
    try {
      const result = (await editInExternalEditor({ command, content })) as { status: string; content?: string; message?: string };
      if (result.status === "complete") this.editor.setText(result.content ?? "");
      else this.showStatus(result.message ?? "External editor failed");
    } finally {
      this.ui.start();
      this.ui.requestRender(true);
    }
  }

  private async copyLastMessage(): Promise<void> {
    if (!this.lastAgentText) {
      this.showStatus("No agent message to copy yet");
      return;
    }
    await copyToClipboard(this.lastAgentText);
    this.showStatus("Copied last agent message to clipboard");
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Selectors
  // ---------------------------------------------------------------------------------------------------------------

  private disposeSelector(): void {
    const active = this.activeSelector;
    this.activeSelector = undefined;
    active?.dispose?.();
  }

  private restoreEditor(): void {
    this.editorContainer.clear();
    this.editorContainer.addChild(this.editor);
    this.ui.setFocus(this.editor);
    this.ui.requestRender();
  }

  /** Shows a selector in place of the editor, as Pi does. `done` puts the editor back. */
  private showSelector(create: (done: () => void) => Selected): void {
    const token = {};
    let dispose: (() => void) | undefined;
    const done = () => {
      dispose?.();
      if (this.activeSelector?.token !== token) return;
      this.activeSelector = undefined;
      this.restoreEditor();
    };
    const created = create(done);
    dispose = created.dispose;
    this.disposeSelector();
    this.activeSelector = { token, ...(dispose ? { dispose } : {}) };
    this.editorContainer.clear();
    this.editorContainer.addChild(created.component);
    this.ui.setFocus(created.focus);
    this.ui.requestRender();
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Models
  // ---------------------------------------------------------------------------------------------------------------

  private async refreshModels(): Promise<void> {
    this.models = await this.client.models.list(this.harness.id);
    this.providerCount = new Set(this.models.map((model) => model.provider)).size;
  }

  private lookupModel(model: string): ModelInfo | undefined {
    return (
      this.models.find((item) => item.model === model) ??
      // A conversation keeps its model even when the harness is no longer signed in to its provider.
      (model.includes("/")
        ? { model, ...splitModel(model), name: splitModel(model).id, reasoning: false, input: [], contextWindow: 0, maxTokens: 0 }
        : undefined)
    );
  }

  /** Pi's choice: its default model of the first provider that has one, else the first model. */
  private defaultModel(provider?: string): ModelInfo | undefined {
    const models = provider ? this.models.filter((model) => model.provider === provider || model.provider.startsWith(`${provider}@`)) : this.models;
    for (const [name, id] of Object.entries(defaultModelPerProvider)) {
      const match = models.find((model) => (model.provider === name || model.provider.startsWith(`${name}@`)) && model.id === id);
      if (match) return match;
    }
    return models[0];
  }

  private async setModel(model: ModelInfo): Promise<void> {
    if (this.conversationId !== undefined)
      await this.client.conversations.configure(this.harness.id, this.conversationId, { model: model.model });
    this.model = model;
    this.remember();
    this.showStatus(`Model: ${model.id}`);
  }

  private async cycleModel(step: number): Promise<void> {
    if (this.models.length < 2) {
      this.showStatus(this.models.length ? "Only one model available" : "No models available. Use /login");
      return;
    }
    const index = this.models.findIndex((model) => model.model === this.model?.model);
    const next = this.models[(index + step + this.models.length) % this.models.length];
    if (next) await this.setModel(next);
  }

  private async handleModelCommand(search?: string): Promise<void> {
    await this.refreshModels();
    if (search) {
      const exact = this.models.filter((model) => model.model === search || model.id === search);
      if (exact.length === 1 && exact[0]) return this.setModel(exact[0]);
    }
    this.showModelSelector(search);
  }

  private showModelSelector(search?: string): void {
    // Pi's selector asks a model runtime for the models; this one answers with the harness's.
    const runtime = {
      getAvailableSnapshot: () => this.models,
      getModel: (provider: string, id: string) => this.models.find((model) => model.provider === provider && model.id === id),
      getError: () => undefined,
      refresh: async () => {
        await this.refreshModels();
        return { aborted: false, errors: new Map() };
      },
    };
    this.showSelector((done) => {
      const selector = new ModelSelectorComponent(
        this.ui,
        this.model as never,
        runtime as never,
        [],
        (model) => {
          done();
          this.guard(() => this.setModel(model as never));
        },
        () => {
          done();
          this.ui.requestRender();
        },
        search,
      );
      return { component: selector, focus: selector, dispose: () => selector.dispose() };
    });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Sign-in
  // ---------------------------------------------------------------------------------------------------------------

  /** The providers a harness can sign in to. The daemon has no route for this list; it runs the same pi-ai catalog. */
  private async loginOptions(authType?: "oauth" | "api_key"): Promise<LoginOption[]> {
    const saved = new Map((await this.client.auth.list(this.harness.id)).map((credential) => [credential.provider, credential.type]));
    const nothing = { read: async () => undefined, write: async () => {}, delete: async () => {}, list: async () => [] };
    const options: LoginOption[] = [];
    for (const provider of builtinModels({ credentials: nothing as never }).getProviders() as Any[]) {
      const type = saved.get(provider.id);
      const status = type ? { kind: "configured" as const, type: type === "oauth" ? ("oauth" as const) : ("api_key" as const) } : undefined;
      const subscription = provider.auth.oauth?.isSubscription === true;
      for (const [kind, method] of [
        ["oauth", provider.auth.oauth],
        ["api_key", provider.auth.apiKey?.login ? provider.auth.apiKey : undefined],
      ] as const) {
        if (!method || (authType && authType !== kind)) continue;
        options.push({ id: provider.id, name: provider.name, authType: kind, method, ...(status ? { status } : {}), subscription });
      }
    }
    return options.sort(compareProviders);
  }

  private async handleLoginCommand(provider?: string): Promise<void> {
    if (!provider) return this.showLoginTypeSelector();
    const matches = findMatchingProviders(await this.loginOptions(), provider);
    if (matches.length === 1 && matches[0]) return this.login(matches[0]);
    if (matches.length > 1 && new Set(matches.map((match) => match.id)).size === 1) return this.showLoginTypeSelector(matches);
    await this.showLoginProviderSelector(undefined, provider);
  }

  private showLoginTypeSelector(providers?: LoginOption[]): void {
    const account = "Sign in with an account";
    const key = "Sign in with an API key";
    const types = providers ? new Set(providers.map((provider) => provider.authType)) : new Set(["oauth", "api_key"]);
    const labels = [...(types.has("oauth") ? [account] : []), ...(types.has("api_key") ? [key] : [])];
    const title = providers?.[0] ? `Select authentication method for ${providers[0].name}:` : "Select authentication method:";
    this.showSelector((done) => {
      const selector = new ExtensionSelectorComponent(
        title,
        labels,
        (label) => {
          done();
          const authType = label === account ? "oauth" : "api_key";
          const provider = providers?.find((item) => item.authType === authType);
          this.guard(() =>
            provider ? this.login(provider, () => this.showLoginTypeSelector(providers)) : this.showLoginProviderSelector(authType),
          );
        },
        () => {
          done();
          this.ui.requestRender();
        },
      );
      return { component: selector, focus: selector, dispose: () => selector.dispose() };
    });
  }

  private async showLoginProviderSelector(authType?: "oauth" | "api_key", search?: string): Promise<void> {
    const providers = await this.loginOptions(authType);
    this.showSelector((done) => {
      const selector = new OAuthSelectorComponent(
        "login",
        providers as never,
        (id, selectedType) => {
          done();
          const provider = providers.find((item) => item.id === id && item.authType === selectedType);
          if (provider) this.guard(() => this.login(provider, () => this.guard(() => this.showLoginProviderSelector(authType, search))));
        },
        () => {
          done();
          if (authType) this.showLoginTypeSelector();
          else this.ui.requestRender();
        },
        search,
        this.ui,
      );
      return { component: selector, focus: selector, dispose: () => selector.dispose() };
    });
  }

  /** Signs the harness in to a provider in Pi's login dialog. The daemon runs the sign-in and asks through it. */
  private async login(provider: LoginOption, onBack?: () => void): Promise<void> {
    const dialog = new LoginDialogComponent(this.ui, provider.id, () => {}, provider.name);
    const show = (component: Component) => {
      this.editorContainer.clear();
      this.editorContainer.addChild(component);
      this.ui.setFocus(component);
      this.ui.requestRender();
    };
    this.disposeSelector();
    show(dialog);
    const cancelled = () => new HpiError("auth_cancelled", "Login cancelled");
    const prompt = async (request: AuthPrompt): Promise<string> => {
      if (request.type === "select") {
        const ids = request.options.map((option) => option.id);
        // The daemon asks for the method first; it was chosen before this dialog opened.
        if (ids.every((id) => id === "oauth" || id === "api_key") && ids.includes(provider.authType)) return provider.authType;
        return new Promise<string>((resolve, reject) => {
          const selector = new ExtensionSelectorComponent(
            request.message,
            request.options.map((option) => option.label),
            (label) => {
              show(dialog);
              const id = request.options.find((option) => option.label === label)?.id;
              if (id) resolve(id);
              else reject(cancelled());
            },
            () => {
              show(dialog);
              reject(cancelled());
            },
          );
          show(selector);
        });
      }
      return request.type === "manual_code" ? dialog.showManualInput(request.message) : dialog.showPrompt(request.message, request.placeholder);
    };
    const notify = (event: AuthEvent) => {
      if (event.type === "auth_url") dialog.showAuth(event.url, event.instructions);
      else if (event.type === "device_code") {
        dialog.showDeviceCode(event as never);
        dialog.showWaiting("Waiting for authentication...");
      } else if (event.type === "info") dialog.showInfo(event.message, (event as Any).links);
      else dialog.showProgress(event.message);
    };
    try {
      await this.client.auth.login(this.harness.id, provider.id, { signal: dialog.signal, prompt, notify });
    } catch (error) {
      this.restoreEditor();
      if (dialog.signal.aborted || errorText(error) === "Login cancelled") onBack?.();
      else this.showError(`Failed to login to ${provider.name}: ${errorText(error)}`);
      return;
    }
    this.restoreEditor();
    await this.refreshModels();
    this.showStatus(`Logged in to ${provider.name}`);
    if (!this.model || !this.models.some((model) => model.model === this.model?.model)) {
      const model = this.defaultModel(provider.id) ?? this.defaultModel();
      if (model && this.conversationId === undefined) {
        this.model = model;
        this.remember();
        this.showStatus(`Logged in to ${provider.name}. Model: ${model.id}`);
      }
    }
  }

  private async showLogoutSelector(): Promise<void> {
    const saved = await this.client.auth.list(this.harness.id);
    if (!saved.length) {
      this.showStatus("No providers logged in. Use /login first.");
      return;
    }
    const providers = saved.map((credential) => ({
      id: credential.provider,
      name: credential.provider,
      authType: credential.type === "oauth" ? ("oauth" as const) : ("api_key" as const),
    }));
    this.showSelector((done) => {
      const selector = new OAuthSelectorComponent(
        "logout",
        providers as never,
        (id) => {
          done();
          this.guard(async () => {
            await this.client.auth.logout(this.harness.id, id);
            await this.refreshModels();
            this.showStatus(`Logged out of ${id}`);
          });
        },
        () => {
          done();
          this.ui.requestRender();
        },
        undefined,
        this.ui,
      );
      return { component: selector, focus: selector, dispose: () => selector.dispose() };
    });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Conversations
  // ---------------------------------------------------------------------------------------------------------------

  private remember(): void {
    void saveState(this.instanceId, this.harness.id, {
      ...(this.conversationId === undefined ? {} : { conversationId: this.conversationId }),
      ...(this.model ? { model: this.model.model } : {}),
    });
  }

  private async conversations(): Promise<ConversationSummary[]> {
    const items: ConversationSummary[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.client.conversations.list(this.harness.id, { limit: 500, ...(cursor ? { cursor } : {}) });
      items.push(...page.items);
      cursor = page.next;
    } while (cursor);
    return items;
  }

  private async findConversation(id: number): Promise<ConversationSummary | undefined> {
    return (await this.conversations()).find((item) => item.id === id);
  }

  private clearChat(): void {
    this.chatContainer.clear();
    this.pendingContainer.clear();
    this.pendingTools.clear();
    this.nestedCalls.clear();
    this.messageCalls.clear();
    this.assistant = undefined;
    this.userMessages = [];
    this.lastEntryId = undefined;
    this.lastAgentText = undefined;
    this.lastStatus = undefined;
    this.queued = [];
    this.busy = 0;
    this.lastActivityAt = 0;
  }

  private newConversation(): void {
    this.generation++;
    void this.subscription?.close().catch(() => {});
    this.subscription = undefined;
    this.conversationId = undefined;
    this.viaTool = false;
    this.clearChat();
    this.remember();
    this.showStatus("New conversation started");
  }

  /** Shows a conversation: its history first, then everything that happens in it from now on. */
  private async openConversation(id: number, viaTool = false): Promise<void> {
    const generation = ++this.generation;
    await this.subscription?.close().catch(() => {});
    this.subscription = undefined;
    this.conversationId = id;
    this.clearChat();
    this.remember();
    const past: Activity[] = [];
    const history = await this.client.watch(this.harness.id, { conversationId: id, from: "start", follow: false });
    try {
      for await (const activity of history) {
        if (generation !== this.generation) return;
        past.push(activity);
      }
    } finally {
      await history.close().catch(() => {});
    }
    if (generation !== this.generation) return;
    // A conversation whose agent has used the message tool speaks through it, whoever created the conversation.
    this.viaTool = viaTool || past.some((activity) => activity.type === "tool_call" && activity.name === MESSAGE_TOOL);
    for (const activity of past) this.apply(activity, false);
    const cursor = past.at(-1)?.cursor;
    this.ui.requestRender();
    void this.follow(id, generation, cursor);
  }

  /** Follows a conversation's live activity, and picks it up again after the daemon restarts or the connection drops. */
  private async follow(id: number, generation: number, from?: string): Promise<void> {
    let cursor = from;
    let failures = 0;
    while (generation === this.generation) {
      try {
        const subscription = await this.client.watch(this.harness.id, { conversationId: id, from: cursor ?? "start", follow: true });
        if (generation !== this.generation) {
          await subscription.close().catch(() => {});
          return;
        }
        this.subscription = subscription;
        if (failures) this.showStatus("Reconnected");
        failures = 0;
        for await (const activity of subscription) {
          if (generation !== this.generation) return;
          this.lastActivityAt = Date.now();
          this.apply(activity, true);
          cursor = activity.cursor;
          this.ui.requestRender();
        }
        if (generation !== this.generation) return;
      } catch (error) {
        if (generation !== this.generation) return;
        if (!failures) this.showWarning(`Lost the conversation's activity (${errorText(error)}). Reconnecting...`);
      }
      failures++;
      await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * failures, 5000)));
    }
  }

  /**
   * Creates a conversation. A new one asks for the message extension, whether or not the harness's folder is known to
   * have it: a harness on another machine may, and one whose harness has none speaks plainly. A fork has what its
   * source has.
   */
  private async createConversation(options: { fork?: number; at?: number }): Promise<number> {
    const requestId = `tui:${randomUUID()}`;
    const base =
      options.fork === undefined
        ? { model: (this.model as ModelInfo).model }
        : { fork: options.fork, ...(options.at === undefined ? {} : { at: options.at }) };
    const create = (extension: boolean) =>
      this.client.conversations.create(this.harness.id, {
        ...base,
        requestId: extension ? requestId : `${requestId}:plain`,
        ...(extension && options.fork === undefined ? { extensions: { add: [EXTENSION_NAME] } } : {}),
      } as never);
    if (options.fork !== undefined) return (await create(false)).id;
    try {
      const { id } = await create(true);
      this.extension = true;
      this.viaTool = true;
      return id;
    } catch (error) {
      if (!(error instanceof HpiError) || error.code !== "unknown_extension") throw error;
      this.extension = false;
      this.viaTool = false;
      return (await create(false)).id;
    }
  }

  private async send(text: string, whenBusy: "steer" | "follow-up"): Promise<void> {
    if (this.conversationId === undefined) {
      if (!this.model) {
        this.editor.setText(text);
        this.showWarning(this.models.length ? "No model selected. Use /model to pick one." : "No models available. Use /login to sign in to a provider.");
        return;
      }
      try {
        const id = await this.createConversation({});
        await this.openConversation(id, this.viaTool);
      } catch (error) {
        this.editor.setText(text);
        throw error;
      }
    }
    const conversationId = this.conversationId as number;
    const generation = this.generation;
    const options = { requestId: `tui:${randomUUID()}`, whenBusy, whenIdle: "run" as const };
    const queued = { text, kind: whenBusy };
    if (this.busy > 0) {
      this.queued.push(queued);
      this.renderQueued();
    }
    try {
      await this.client.send(this.harness.id, conversationId, text, options);
    } catch (error) {
      this.queued = this.queued.filter((item) => item !== queued);
      this.renderQueued();
      this.editor.setText(text);
      throw error;
    }
    // The same request again, waiting: it submits nothing new and ends when the run this message started ends.
    this.busy++;
    void this.client
      .send(this.harness.id, conversationId, text, { ...options, wait: true })
      .catch(() => {})
      .finally(() => {
        if (generation !== this.generation) return;
        this.busy = Math.max(0, this.busy - 1);
        if (this.busy === 0 && this.queued.length) {
          this.queued = [];
          this.renderQueued();
        }
      });
  }

  /** Messages sent while the agent works wait above the editor until the agent takes them, as in Pi. */
  private renderQueued(): void {
    this.pendingContainer.clear();
    if (this.queued.length) {
      this.pendingContainer.addChild(new Spacer(1));
      for (const item of this.queued)
        this.pendingContainer.addChild(
          new TruncatedText(theme.fg("dim", `${item.kind === "steer" ? "Steering" : "Follow-up"}: ${item.text}`), 1, 0),
        );
    }
    this.ui.requestRender();
  }

  private async showResumeSelector(): Promise<void> {
    const conversations = (await this.conversations()).sort((a, b) => b.id - a.id);
    if (!conversations.length) {
      this.showStatus("This harness has no conversations yet");
      return;
    }
    const first = await this.firstMessages(conversations.slice(0, 50).map((item) => item.id));
    const items = conversations.map((item) => ({
      value: String(item.id),
      label: `#${item.id}${item.id === this.conversationId ? " ✓" : ""}`,
      description: [
        first.get(item.id) ?? "",
        item.model ? splitModel(item.model).id : "",
        item.owner ? `worker of #${item.owner.conversationId}` : item.parent ? `fork of #${item.parent.conversationId}` : "",
      ]
        .filter(Boolean)
        .join(" · "),
    }));
    this.showSelector((done) => {
      const selector = new ListSelector(
        "Resume conversation",
        items,
        (value) => {
          done();
          const summary = conversations.find((item) => String(item.id) === value);
          if (!summary) return;
          this.guard(async () => {
            if (summary.model) this.model = this.lookupModel(summary.model) ?? this.model;
            await this.openConversation(summary.id);
          });
        },
        () => {
          done();
          this.ui.requestRender();
        },
        this.conversationId === undefined ? undefined : String(this.conversationId),
      );
      return { component: selector, focus: selector };
    });
  }

  /** The first thing the user said in each conversation, to tell them apart in the list. */
  private async firstMessages(ids: number[]): Promise<Map<number, string>> {
    const result = new Map<number, string>();
    await Promise.all(
      ids.map(async (id) => {
        try {
          const history = await this.client.watch(this.harness.id, { conversationId: id, from: "start", follow: false });
          try {
            for await (const activity of history)
              if (activity.type === "user_message") {
                result.set(id, activity.text.replace(/\s+/g, " ").trim().slice(0, 80));
                break;
              }
          } finally {
            await history.close().catch(() => {});
          }
        } catch {
          // A conversation that cannot be read is listed without its first message.
        }
      }),
    );
    return result;
  }

  /** Forks the open conversation: a copy up to now, or up to just before one of the user's earlier messages. */
  private async fork(before?: { id: string; text: string; after?: number }): Promise<void> {
    if (this.conversationId === undefined) {
      this.showStatus("Nothing to fork yet");
      return;
    }
    const at = before?.after;
    if (before && at === undefined) {
      // Before the first message there is nothing to copy: that is a new conversation.
      this.newConversation();
      this.editor.setText(before?.text ?? "");
      return;
    }
    const source = this.conversationId;
    const id = await this.createConversation({ fork: source, ...(at === undefined ? {} : { at }) });
    await this.openConversation(id, this.viaTool);
    if (before) this.editor.setText(before.text);
    this.showStatus(`Forked conversation #${source} into #${id}`);
  }

  private showForkSelector(): void {
    if (!this.userMessages.length) {
      this.showStatus("No messages to fork from");
      return;
    }
    this.showSelector((done) => {
      const selector = new UserMessageSelectorComponent(
        this.userMessages,
        (id) => {
          done();
          const message = this.userMessages.find((item) => item.id === id);
          if (message) this.guard(() => this.fork(message));
        },
        () => {
          done();
          this.ui.requestRender();
        },
      );
      return { component: selector, focus: selector.getMessageList() };
    });
  }

  private async compact(instructions?: string): Promise<void> {
    if (this.conversationId === undefined) {
      this.showStatus("Nothing to compact yet");
      return;
    }
    this.showStatus("Compacting...");
    await this.client.compact(this.harness.id, this.conversationId, { ...(instructions ? { instructions } : {}), wait: true });
    this.showStatus("Compacted");
  }

  private async showSessionInfo(): Promise<void> {
    const health = await this.client.health();
    const row = (label: string, value: string) => `${theme.fg("dim", `${label}:`)} ${value}`;
    const lines = [
      theme.bold("Session Info"),
      "",
      row("Harness", `${this.harness.name ? `${this.harness.name} (${this.harness.id})` : this.harness.id}`),
      row("Directory", this.harness.cwd),
      row("Daemon", `${health.url ?? "unknown"}${this.client.local ? "" : " (another machine)"}`),
      row("Conversation", this.conversationId === undefined ? "none yet" : `#${this.conversationId}`),
      row("Model", this.model?.model ?? "none"),
      row("Agent messages", (this.conversationId === undefined ? this.extension : this.viaTool) ? `sent with ${MESSAGE_TOOL}` : "plain assistant messages"),
    ];
    this.chatContainer.addChild(new Spacer(1));
    this.chatContainer.addChild(new ThemedText(() => lines.join("\n"), 1, 0));
    this.ui.requestRender();
  }

  private showHotkeys(): void {
    const key = (name: string) => keyText(name as never);
    const rows = (items: [string, string][]) => items.map(([keys, action]) => `| \`${keys}\` | ${action} |`).join("\n");
    const hotkeys = `
**Navigation**
| Key | Action |
|-----|--------|
${rows([
  [`${key("tui.editor.cursorUp")}\` / \`${key("tui.editor.cursorDown")}\` / \`${key("tui.editor.cursorLeft")}\` / \`${key("tui.editor.cursorRight")}`, "Move cursor / browse history"],
  [`${key("tui.editor.cursorWordLeft")}\` / \`${key("tui.editor.cursorWordRight")}`, "Move by word"],
  [key("tui.editor.cursorLineStart"), "Start of line"],
  [key("tui.editor.cursorLineEnd"), "End of line"],
  [`${key("tui.editor.pageUp")}\` / \`${key("tui.editor.pageDown")}`, "Scroll by page"],
])}

**Editing**
| Key | Action |
|-----|--------|
${rows([
  [key("tui.input.submit"), "Send message"],
  [key("tui.input.newLine"), "New line"],
  [key("tui.editor.deleteWordBackward"), "Delete word backwards"],
  [key("tui.editor.deleteWordForward"), "Delete word forwards"],
  [key("tui.editor.deleteToLineStart"), "Delete to start of line"],
  [key("tui.editor.deleteToLineEnd"), "Delete to end of line"],
  [key("tui.editor.yank"), "Paste the most-recently-deleted text"],
  [key("tui.editor.undo"), "Undo"],
])}

**Other**
| Key | Action |
|-----|--------|
${rows([
  [key("tui.input.tab"), "Path completion / accept autocomplete"],
  [key("tui.select.cancel"), "Cancel autocomplete"],
  [key("app.interrupt"), "Interrupt the agent"],
  [key("app.clear"), "Clear editor (first) / exit (second)"],
  [key("app.exit"), "Exit (when editor is empty)"],
  [key("app.suspend"), "Suspend to background"],
  [`${key("app.model.cycleForward")}\` / \`${key("app.model.cycleBackward")}`, "Cycle models"],
  [key("app.model.select"), "Open model selector"],
  [key("app.tools.expand"), "Toggle tool output expansion"],
  [key("app.thinking.toggle"), "Toggle thinking block visibility"],
  [key("app.editor.external"), "Edit message in external editor"],
  [key("app.message.copy"), "Copy last agent message"],
  [key("app.message.followUp"), "Queue follow-up message"],
  ["/", "Slash commands"],
])}
`;
    this.chatContainer.addChild(new Spacer(1));
    this.chatContainer.addChild(new DynamicBorder());
    this.chatContainer.addChild(new ThemedText(() => theme.bold(theme.fg("accent", "Keyboard Shortcuts")), 1, 0));
    this.chatContainer.addChild(new Spacer(1));
    this.chatContainer.addChild(new Markdown(hotkeys.trim(), 1, 1, this.markdownTheme()));
    this.chatContainer.addChild(new DynamicBorder());
    this.ui.requestRender();
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Activity
  // ---------------------------------------------------------------------------------------------------------------

  private toolRenderers(name: string): Any {
    return name === "codemode" ? codemodeRenderers : withBuiltInRenderers(name, undefined);
  }

  /** The assistant message component an entry's parts go into: one per entry, as Pi draws one per message. */
  private assistantBlock(entryId: number): { component: Any; content: Any[] } {
    if (this.assistant?.entryId === entryId) return this.assistant;
    const component = new AssistantMessageComponent(undefined, this.hideThinking, this.markdownTheme(), undefined, this.settings.getOutputPad());
    this.chatContainer.addChild(component);
    this.assistant = { entryId, component, content: [] };
    return this.assistant;
  }

  private addAssistantPart(entryId: number, part: Any): void {
    const block = this.assistantBlock(entryId);
    block.content.push(part);
    block.component.updateContent({ role: "assistant", content: block.content, stopReason: "stop" }, false);
  }

  private updateNested(parent: PendingTool): void {
    parent.component.updateResult({ content: [], details: { calls: parent.calls }, isError: false }, true);
  }

  /** Draws one activity of the open conversation. `live` is false for history. */
  private apply(activity: Activity, live: boolean): void {
    if (activity.type !== "user_message" && "entryId" in activity && activity.entryId !== undefined)
      this.lastEntryId = Math.max(this.lastEntryId ?? 0, activity.entryId);
    switch (activity.type) {
      case "user_message": {
        this.assistant = undefined;
        if (live) {
          const index = this.queued.findIndex((item) => item.text === activity.text);
          if (index !== -1) {
            this.queued.splice(index, 1);
            this.renderQueued();
          }
        } else this.editor.addToHistory?.(activity.text);
        if (this.chatContainer.children.length > 0) this.chatContainer.addChild(new Spacer(1));
        this.chatContainer.addChild(new UserMessageComponent(activity.text, this.markdownTheme(), this.settings.getOutputPad()));
        this.userMessages.push({
          id: String(activity.entryId),
          text: activity.text,
          ...(this.lastEntryId === undefined ? {} : { after: this.lastEntryId }),
        });
        this.lastEntryId = activity.entryId;
        return;
      }
      case "thinking":
        this.addAssistantPart(activity.entryId, { type: "thinking", thinking: activity.text });
        return;
      case "assistant_message":
        if (this.viaTool) {
          // The agent speaks through the message tool, so this is a working note: shown the way Pi shows thinking.
          this.addAssistantPart(activity.entryId, { type: "thinking", thinking: activity.text });
        } else {
          this.addAssistantPart(activity.entryId, { type: "text", text: activity.text });
          this.lastAgentText = activity.text;
        }
        return;
      case "tool_call": {
        if (activity.name === MESSAGE_TOOL) {
          this.viaTool = true;
          this.assistant = undefined;
          this.messageCalls.add(activity.callId);
          const text = typeof activity.arguments.text === "string" ? activity.arguments.text : JSON.stringify(activity.arguments);
          this.chatContainer.addChild(
            new AssistantMessageComponent(
              { role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } as never,
              this.hideThinking,
              this.markdownTheme(),
              undefined,
              this.settings.getOutputPad(),
            ),
          );
          this.lastAgentText = text;
          return;
        }
        const parent = activity.parentCallId === undefined ? undefined : this.pendingTools.get(activity.parentCallId);
        if (parent) {
          // A call made by a script is a row inside the script's own box, as in Pi.
          let args = "";
          try {
            args = JSON.stringify(activity.arguments) ?? "";
          } catch {
            // Shown without arguments.
          }
          const call: NestedCall = { name: activity.name, args: args.length > 200 ? `${args.slice(0, 197)}...` : args, status: "running" };
          parent.calls.push(call);
          this.nestedCalls.set(activity.callId, { parent, call, startedAt: Date.now() });
          this.updateNested(parent);
          return;
        }
        this.assistant = undefined;
        const component = new ToolExecutionComponent(
          activity.name,
          activity.callId,
          activity.arguments,
          { showImages: this.settings.getShowImages(), imageWidthCells: this.settings.getImageWidthCells(), outputPad: this.settings.getOutputPad() },
          this.toolRenderers(activity.name),
          this.ui,
          this.harness.cwd,
        );
        component.setExpanded(this.toolsExpanded);
        // A call from history gets no clock: its row would claim it took no time.
        if (live) component.markExecutionStarted();
        component.setArgsComplete();
        this.chatContainer.addChild(component);
        this.pendingTools.set(activity.callId, { component, calls: [], images: [] });
        return;
      }
      case "image": {
        const tool = activity.callId === undefined ? undefined : this.pendingTools.get(activity.callId);
        tool?.images.push({ type: "image", data: activity.base64, mimeType: activity.mimeType });
        return;
      }
      case "tool_result": {
        if (this.messageCalls.delete(activity.callId)) return;
        const nested = this.nestedCalls.get(activity.callId);
        if (nested) {
          this.nestedCalls.delete(activity.callId);
          nested.call.status = activity.error ? "error" : "ok";
          if (activity.error) nested.call.error = activity.text || activity.error.message;
          if (live) nested.call.durationMs = Date.now() - nested.startedAt;
          this.updateNested(nested.parent);
          return;
        }
        const tool = this.pendingTools.get(activity.callId);
        if (!tool) return;
        this.pendingTools.delete(activity.callId);
        const text = activity.text ?? activity.error?.message;
        // Headless Pi joins a result's text parts. Pi's code mode row expects the script's header as a part of its own.
        const header = text === undefined ? null : /^Script (completed|failed)\nWall time [\d.]+ seconds\nOutput:\n/.exec(text);
        const parts = header ? [header[0], (text as string).slice(header[0].length).replace(/^\n/, "")] : text ? [text] : [];
        tool.component.updateResult({
          content: [...parts.map((part) => ({ type: "text", text: part })), ...tool.images],
          ...(tool.calls.length ? { details: { calls: tool.calls } } : {}),
          isError: activity.error !== undefined,
        });
        return;
      }
      case "error":
        this.assistant = undefined;
        if (activity.code === "aborted") {
          // Pi's words for an interrupted answer.
          this.chatContainer.addChild(new Spacer(1));
          this.chatContainer.addChild(new ThemedText(() => theme.fg("error", "Operation aborted"), this.settings.getOutputPad(), 0));
        } else this.showError(activity.message);
        return;
    }
  }
}
