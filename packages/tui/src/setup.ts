import { cp, mkdir, realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { connect, HpiError, startDaemon } from "@elpapi42/headless-pi-sdk";
import type { Client, HarnessInfo } from "@elpapi42/headless-pi-sdk";

/** The registered name of the message extension, and the tool the agent speaks to the user with. */
export const EXTENSION_NAME = "tui";
export const MESSAGE_TOOL = "message_user";
/** Its folder in a harness's `.hpi/extensions/`. */
const EXTENSION_FOLDER = "hpi-tui";

export type ConnectOptions = { url?: string; token?: string };
export type Target = {
  client: Client;
  /** The daemon's instance, which scopes harness IDs. */
  instanceId: string;
  harness: HarnessInfo;
  /** Whether the harness's directory has the message extension, so the agent speaks through its tool. */
  extension: boolean;
};

const packagedExtension = () => join(dirname(fileURLToPath(import.meta.url)), "..", "extension");

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

/**
 * Connects to the daemon. Without an address, this machine's daemon is used, and started when it is not running:
 * that is what makes one command enough on a new machine.
 */
export async function connectOrStart(options: ConnectOptions, log: (message: string) => void): Promise<Client> {
  const named = options.url !== undefined || Boolean(process.env.HPI_URL);
  try {
    return await connect(options);
  } catch (error) {
    if (named || !(error instanceof HpiError) || error.code !== "daemon_unavailable") throw error;
  }
  log("Starting the Headless Pi daemon...");
  await startDaemon();
  return connect(options);
}

/** Copies the message extension into a directory's `.hpi/extensions/`, unless a folder of that name is there. */
export async function installExtension(directory: string): Promise<boolean> {
  const target = join(directory, ".hpi", "extensions", EXTENSION_FOLDER);
  if (await exists(target)) return false;
  await mkdir(dirname(target), { recursive: true });
  await cp(packagedExtension(), target, { recursive: true });
  return true;
}

export function hasExtension(directory: string): Promise<boolean> {
  return exists(join(directory, ".hpi", "extensions", EXTENSION_FOLDER, "package.json"));
}

async function waitUntilRunning(client: Client, id: string, timeoutMs = 120_000): Promise<HarnessInfo> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const harness = (await client.harnesses.list()).find((item) => item.id === id);
    if (!harness) throw new HpiError("harness_not_found", `Harness ${id} is no longer registered`);
    if (harness.actual === "running") return harness;
    if (harness.actual === "error")
      throw new HpiError(
        harness.error?.code ?? "harness_failed",
        `Harness ${harness.name ?? harness.id} failed to start: ${harness.error?.message ?? "unknown error"}`,
        harness.error?.details,
      );
    if (Date.now() > deadline)
      throw new HpiError("harness_not_ready", `Harness ${harness.name ?? harness.id} did not start in time`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

function describe(harnesses: HarnessInfo[]): string {
  return harnesses.length
    ? ` Its harnesses: ${harnesses.map((item) => `${item.id}${item.name ? ` (${item.name})` : ""}`).join(", ")}.`
    : " It has no harnesses.";
}

/**
 * The harness to chat with: the one named, then `HPI_HARNESS`, then the harness of the current directory. With this
 * machine's own daemon, a directory without a harness gets one, with the message extension installed first. A
 * harness that exists already is used as it is: nothing is installed into it.
 */
export async function resolveTarget(
  client: Client,
  options: { harness?: string; directory?: string },
  log: (message: string) => void,
): Promise<Target> {
  const { instanceId } = await client.health();
  const registered = await client.harnesses.list();
  const ref = options.harness ?? (process.env.HPI_HARNESS?.trim() || undefined);
  let harness: HarnessInfo | undefined;
  if (ref !== undefined) {
    harness = registered.find((item) => item.id === ref || item.name === ref);
    if (!harness) throw new HpiError("harness_not_found", `No harness is named ${ref}.${describe(registered)}`);
  } else if (!client.local) {
    throw new HpiError(
      "harness_required",
      `This daemon is not this machine's own, so the current directory does not name one of its harnesses.${describe(registered)} Name one: hpi-tui -h <id|name>, or set HPI_HARNESS.`,
    );
  } else {
    let directory: string;
    try {
      directory = await realpath(options.directory ?? process.cwd());
    } catch {
      throw new HpiError("invalid_cwd", `Cannot resolve the directory ${options.directory ?? process.cwd()}`);
    }
    harness = registered.find((item) => item.cwd === directory);
    if (!harness) {
      await installExtension(directory);
      log(`Starting a harness for ${directory}...`);
      harness = await client.harnesses.start(directory);
    }
  }
  if (harness.actual !== "running") {
    if (harness.desired !== "running") {
      log(`Starting harness ${harness.name ?? harness.id}...`);
      await client.harnesses.start(harness.id);
    }
    harness = await waitUntilRunning(client, harness.id);
  }
  return { client, instanceId, harness, extension: client.local && (await hasExtension(harness.cwd)) };
}
