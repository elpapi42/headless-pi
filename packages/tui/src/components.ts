import {
  Container,
  fuzzyFilter,
  getKeybindings,
  Input,
  SelectList,
  Spacer,
  Text,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";
import type { Component, Focusable, SelectItem } from "@earendil-works/pi-tui";
import {
  DynamicBorder,
  formatCwdForFooter,
  getSelectListTheme,
  keyHint,
  keyText,
  piLogoLines,
  rawKeyHint,
  supportsPiLogo,
  ThemedText,
  theme,
} from "./pi.js";

/** Pi's startup header with this program's name: the logo, the version, and the keys, short or in full. */
export function createHeader(version: string, expanded: () => boolean): Component {
  const title = () => `${theme.bold("Headless Pi")} ${theme.fg("dim", `v${version}`)}`;
  const withLogo = (hints: string) => {
    if (!supportsPiLogo()) return `${title()}\n${hints}`;
    const [top, bottom] = piLogoLines();
    return `${top} ${title()}\n${bottom} ${hints}`;
  };
  const compact = () =>
    [
      keyHint("app.interrupt", "interrupt"),
      rawKeyHint(`${keyText("app.clear")}/${keyText("app.exit")}`, "clear/exit"),
      rawKeyHint("/", "commands"),
      keyHint("app.tools.expand", "more"),
    ].join(theme.fg("muted", " · "));
  const full = () =>
    [
      keyHint("app.interrupt", "to interrupt"),
      keyHint("app.clear", "to clear"),
      rawKeyHint(`${keyText("app.clear")} twice`, "to exit"),
      keyHint("app.exit", "to exit (empty)"),
      keyHint("app.suspend", "to suspend"),
      rawKeyHint(`${keyText("app.model.cycleForward")}/${keyText("app.model.cycleBackward")}`, "to cycle models"),
      keyHint("app.model.select", "to select model"),
      keyHint("app.tools.expand", "to expand tools"),
      keyHint("app.thinking.toggle", "to expand thinking"),
      keyHint("app.editor.external", "for external editor"),
      rawKeyHint("/", "for commands"),
      keyHint("app.message.followUp", "to queue follow-up"),
    ].join("\n");
  const about = () =>
    theme.fg("dim", "The conversation runs in the Headless Pi daemon. Close this terminal and the work goes on.");
  return new ThemedText(
    () =>
      expanded()
        ? `${withLogo(full())}\n\n${about()}`
        : `${withLogo(compact())}\n${theme.fg("dim", `Press ${keyText("app.tools.expand")} to show full startup help.`)}\n\n${about()}`,
    1,
    0,
  );
}

export type FooterState = {
  /** The harness's directory, when it is a directory of this machine. */
  cwd?: string;
  branch?: string;
  harness: string;
  conversationId?: number;
  model?: { provider: string; id: string };
  providerCount: number;
};

/**
 * Pi's footer without the token and context numbers, which Headless Pi does not report to clients: the directory
 * with its branch, the harness and conversation, and the model on the right.
 */
export class Footer implements Component {
  constructor(private readonly state: () => FooterState) {}
  invalidate(): void {}
  render(width: number): string[] {
    const state = this.state();
    let location = state.cwd ? formatCwdForFooter(state.cwd, process.env.HOME || process.env.USERPROFILE) : "";
    if (state.cwd && state.branch) location = `${location} (${state.branch})`;
    const session = `${state.harness}${state.conversationId === undefined ? "" : ` #${state.conversationId}`}`;
    location = location ? `${location} • ${session}` : session;
    const model = state.model?.id ?? "no-model";
    let right = state.providerCount > 1 && state.model ? `(${state.model.provider}) ${model}` : model;
    if (visibleWidth(right) > width) right = truncateToWidth(model, width, "");
    const padding = " ".repeat(Math.max(0, width - visibleWidth(right)));
    return [
      truncateToWidth(theme.fg("dim", location), width, theme.fg("dim", "...")),
      theme.fg("dim", padding + right),
    ];
  }
}

/** A titled, searchable list in Pi's selector style: border, title, search box, rows, key hints, border. */
export class ListSelector extends Container implements Focusable {
  readonly capturesViewportInput = true;
  private readonly searchInput = new Input();
  private list: SelectList;
  private readonly listIndex: number;
  private _focused = false;
  get focused(): boolean {
    return this._focused;
  }
  set focused(value: boolean) {
    this._focused = value;
    this.searchInput.focused = value;
  }
  constructor(
    title: string,
    private readonly items: SelectItem[],
    private readonly onSelect: (value: string) => void,
    private readonly onCancel: () => void,
    selected?: string,
    hint?: string,
  ) {
    super();
    this.addChild(new DynamicBorder());
    this.addChild(new Spacer(1));
    this.addChild(new Text(title, 0, 0));
    if (hint) this.addChild(new Text(theme.fg("warning", hint), 0, 0));
    this.addChild(new Spacer(1));
    this.searchInput.onSubmit = () => this.list.handleInput("\r");
    this.addChild(this.searchInput);
    this.addChild(new Spacer(1));
    this.list = this.build(items, selected);
    this.listIndex = this.children.length;
    this.addChild(this.list);
    this.addChild(new Spacer(1));
    this.addChild(
      new Text(theme.fg("dim", `  ${keyText("tui.select.confirm")} to select · ${keyText("tui.select.cancel")} to cancel`), 0, 0),
    );
    this.addChild(new DynamicBorder());
  }
  private build(items: SelectItem[], selected?: string): SelectList {
    const list = new SelectList(items, 10, getSelectListTheme() as never, { minPrimaryColumnWidth: 8, maxPrimaryColumnWidth: 48 });
    const index = items.findIndex((item) => item.value === selected);
    if (index !== -1) list.setSelectedIndex(index);
    list.onSelect = (item) => this.onSelect(item.value);
    list.onCancel = () => this.onCancel();
    return list;
  }
  handleInput(data: string): void {
    const keys = getKeybindings();
    if (
      keys.matches(data, "tui.select.up") ||
      keys.matches(data, "tui.select.down") ||
      keys.matches(data, "tui.select.confirm") ||
      keys.matches(data, "tui.select.cancel")
    ) {
      this.list.handleInput(data);
      return;
    }
    const before = this.searchInput.getValue();
    this.searchInput.handleInput(data);
    const query = this.searchInput.getValue();
    if (query === before) return;
    const filtered = query
      ? fuzzyFilter(this.items, query, (item) => `${item.label} ${item.description ?? ""}`)
      : this.items;
    this.list = this.build(filtered, this.list.getSelectedItem()?.value);
    this.children[this.listIndex] = this.list;
  }
}
