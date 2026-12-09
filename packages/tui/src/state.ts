import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** What the TUI remembers about a harness between runs. */
export type HarnessState = { conversationId?: number; model?: string };
type StateFile = { harnesses?: Record<string, HarnessState> };

/** `$XDG_STATE_HOME/hpi-tui/state.json`: the last conversation and model of each harness. Nothing secret. */
export function statePath(): string {
  return join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "hpi-tui", "state.json");
}

async function read(): Promise<StateFile> {
  try {
    const value: unknown = JSON.parse(await readFile(statePath(), "utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as StateFile) : {};
  } catch {
    return {};
  }
}

/** One daemon's harness: harness IDs are only unique within a daemon. */
const key = (instanceId: string, harnessId: string) => `${instanceId}/${harnessId}`;

export async function loadState(instanceId: string, harnessId: string): Promise<HarnessState> {
  return (await read()).harnesses?.[key(instanceId, harnessId)] ?? {};
}

/** Best effort: a state file that cannot be written must never stop the chat. */
export async function saveState(instanceId: string, harnessId: string, state: HarnessState): Promise<void> {
  try {
    const file = await read();
    const path = statePath();
    await mkdir(dirname(path), { recursive: true });
    const next: StateFile = { ...file, harnesses: { ...file.harnesses, [key(instanceId, harnessId)]: state } };
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`);
    await rename(temporary, path);
  } catch {
    // Ignored on purpose.
  }
}
