/**
 * Everything this package takes from the Pi coding agent, in one place.
 *
 * The screen is drawn by Pi's own code. Pi exports its components; the rest of its interactive mode (the theme
 * object, the layout, the tool renderers) is not exported, so it is loaded by file path from the same installed
 * package. Both are then the same module instances, which matters because they share the theme. This is why the Pi
 * version is pinned exactly in package.json: a new Pi version may move these files.
 */
import * as agent from "@earendil-works/pi-coding-agent";

const root = new URL("./", import.meta.resolve("@earendil-works/pi-coding-agent"));
// biome-ignore lint/suspicious/noExplicitAny: internal Pi modules carry no types here
const load = (path: string): Promise<any> => import(new URL(path, root).href);

const [
  themeModule,
  themeControllerModule,
  rendererModule,
  viewportModule,
  keybindingsModule,
  toolRenderersModule,
  codemodeRendererModule,
  footerDataModule,
  footerModule,
  themedTextModule,
  logoModule,
  preferredProvidersModule,
  providerMatchingModule,
  highlightModule,
  modelResolverModule,
  externalEditorModule,
] = await Promise.all([
  load("modes/interactive/theme/theme.js"),
  load("modes/interactive/theme/theme-controller.js"),
  load("modes/interactive/tui-renderer.js"),
  load("modes/interactive/chat-viewport.js"),
  load("core/keybindings.js"),
  load("core/tools/renderers/index.js"),
  load("extensions/codemode/renderer.js"),
  load("core/footer-data-provider.js"),
  load("modes/interactive/components/footer.js"),
  load("modes/interactive/components/themed-text.js"),
  load("modes/interactive/components/pi-logo.js"),
  load("core/preferred-providers.js"),
  load("core/provider-matching.js"),
  load("utils/syntax-highlight.js"),
  load("core/model-resolver.js"),
  load("modes/interactive/external-editor.js"),
]);

/** A color or style applied to text by the active theme. */
export interface PiTheme {
  fg(color: string, text: string): string;
  bg(color: string, text: string): string;
  bold(text: string): string;
  getThinkingBorderColor(level: string): (text: string) => string;
}

/** The active theme. A proxy: it always reads the theme that is current. */
export const theme: PiTheme = themeModule.theme;
export const getEditorTheme: () => unknown = themeModule.getEditorTheme;
export const onThemeChange: (callback: () => void) => void = themeModule.onThemeChange;
export const stopThemeWatcher: () => void = themeModule.stopThemeWatcher;
// biome-ignore lint/suspicious/noExplicitAny: Pi internals
export const InteractiveThemeController: new (ui: any, options: any) => any = themeControllerModule.InteractiveThemeController;
// biome-ignore lint/suspicious/noExplicitAny: Pi internals
export const createInteractiveTui: (options: any) => any = rendererModule.createInteractiveTui;
// biome-ignore lint/suspicious/noExplicitAny: Pi internals
export const createInteractiveTuiReference: (get: () => any) => any = rendererModule.createInteractiveTuiReference;
// biome-ignore lint/suspicious/noExplicitAny: Pi internals
export const createChatViewport: (options: any) => { transcript: any; root: any } = viewportModule.createChatViewport;
// biome-ignore lint/suspicious/noExplicitAny: Pi internals
export const KeybindingsManager: { create(agentDir?: string): any } = keybindingsModule.KeybindingsManager;
// biome-ignore lint/suspicious/noExplicitAny: Pi internals
export const withBuiltInRenderers: (toolName: string, definition: any) => any = toolRenderersModule.withBuiltInRenderers;
// biome-ignore lint/suspicious/noExplicitAny: Pi internals
export const codemodeRenderers: any = codemodeRendererModule.codemodeRenderers;
// biome-ignore lint/suspicious/noExplicitAny: Pi internals
export const FooterDataProvider: new (cwd: string) => any = footerDataModule.FooterDataProvider;
export const formatCwdForFooter: (cwd: string, home?: string) => string = footerModule.formatCwdForFooter;
// biome-ignore lint/suspicious/noExplicitAny: Pi internals
export const ThemedText: new (build: () => string, paddingX?: number, paddingY?: number) => any = themedTextModule.ThemedText;
export const piLogoLines: () => [string, string] = logoModule.piLogoLines;
export const supportsPiLogo: () => boolean = logoModule.supportsPiLogo;
export const compareProviders: (a: { id: string; name: string }, b: { id: string; name: string }) => number =
  preferredProvidersModule.compareProviders;
export const findMatchingProviders: <T extends { id: string; name: string }>(providers: T[], ref: string) => T[] =
  providerMatchingModule.findMatchingProviders;
export const loadAllHighlightLanguages: () => Promise<void> = highlightModule.loadAllHighlightLanguages;
export const defaultModelPerProvider: Record<string, string> = modelResolverModule.defaultModelPerProvider;
export const editInExternalEditor: ((...args: unknown[]) => unknown) | undefined = externalEditorModule.editInExternalEditor;

export const {
  AssistantMessageComponent,
  CustomEditor,
  DynamicBorder,
  ExtensionSelectorComponent,
  LoginDialogComponent,
  ModelSelectorComponent,
  OAuthSelectorComponent,
  SettingsManager,
  ToolExecutionComponent,
  UserMessageComponent,
  UserMessageSelectorComponent,
  copyToClipboard,
  getAgentDir,
  getMarkdownTheme,
  getSelectListTheme,
  keyHint,
  keyText,
  rawKeyHint,
} = agent;
export const PI_VERSION: string = agent.VERSION;
