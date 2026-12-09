import { chmod, lstat, mkdir, open, readFile, realpath, rename } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { HpiError } from "./protocol.js";
export function runtimeDirectory(): string {
  return join(
    process.env.XDG_RUNTIME_DIR ||
      join(tmpdir(), `hpi-${process.getuid?.() ?? "user"}`),
    "hpi",
  );
}
/** Where the running daemon writes its address for clients on the same machine. */
export function discoveryFile(): string {
  return join(runtimeDirectory(), "daemon.json");
}
export function unitPath(): string {
  return join(
    process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
    "systemd",
    "user",
    "hpi.service",
  );
}
export function absolutePath(path: string, base = process.cwd()): string {
  return resolve(
    base,
    path === "~"
      ? homedir()
      : path.startsWith("~/")
        ? join(homedir(), path.slice(2))
        : path,
  );
}
export async function privateDirectory(path: string): Promise<string> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const stat = await lstat(path);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    stat.uid !== process.getuid?.()
  )
    throw new HpiError(
      "unsafe_directory",
      "Headless Pi requires a private directory owned by the current user",
    );
  await chmod(path, 0o700);
  return realpath(path);
}
export async function prepareRuntimeDirectory(): Promise<string> {
  await privateDirectory(dirname(runtimeDirectory()));
  return privateDirectory(runtimeDirectory());
}
/**
 * This user's local daemon, from the file it writes in the private runtime directory: its address, and its token
 * when it requires one. Throws `daemon_unavailable` when no daemon wrote one.
 */
export async function localDaemon(): Promise<{ url: string; token?: string; instanceId?: string }> {
  const directory = runtimeDirectory();
  try {
    for (const path of [dirname(directory), directory]) {
      const value = await lstat(path);
      if (
        !value.isDirectory() ||
        value.isSymbolicLink() ||
        value.uid !== process.getuid?.() ||
        (value.mode & 0o077) !== 0
      )
        throw new HpiError(
          "unsafe_endpoint",
          "Headless Pi runtime directories must be private and owned by the current user",
        );
    }
    const file = await lstat(discoveryFile());
    if (!file.isFile() || file.uid !== process.getuid?.() || (file.mode & 0o077) !== 0)
      throw new HpiError("unsafe_endpoint", "The daemon's address file must be private and owned by the current user");
    const { url, token, instanceId } = JSON.parse(await readFile(discoveryFile(), "utf8")) as {
      url?: unknown;
      token?: unknown;
      instanceId?: unknown;
    };
    if (typeof url !== "string" || !/^https?:\/\//.test(url)) throw new Error("invalid");
    return {
      url,
      ...(typeof token === "string" && token ? { token } : {}),
      ...(typeof instanceId === "string" && instanceId ? { instanceId } : {}),
    };
  } catch (error) {
    if (error instanceof HpiError) throw error;
    throw new HpiError(
      "daemon_unavailable",
      "No local daemon is running. Start it with hpi daemon start, or set HPI_URL to a daemon's address.",
    );
  }
}
/** The URL a client uses to reach a daemon listening on `host:port`: a wildcard address is reached on loopback. */
export function listenUrl(host: string, port: number): string {
  const reach = host === "0.0.0.0" || host === "" ? "127.0.0.1" : host === "::" ? "::1" : host;
  return `http://${reach.includes(":") ? `[${reach}]` : reach}:${port}`;
}
/** Splits `host:port` (IPv6 hosts in brackets). Port 0 picks a free port. */
export function parseListen(value: string): { host: string; port: number } {
  const match = /^(?:\[([0-9a-fA-F:.]+)\]|([^:\[\]]*)):(\d{1,5})$/.exec(value.trim());
  const port = Number(match?.[3]);
  if (!match || !Number.isInteger(port) || port > 65535)
    throw new HpiError("invalid_listen", "The listen address must be host:port, for example 127.0.0.1:24744");
  return { host: match[1] ?? (match[2] || "127.0.0.1"), port };
}
export async function atomicWrite(
  path: string,
  content: string,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(content);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
    const directory = await open(dirname(path), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    const { unlink } = await import("node:fs/promises");
    await unlink(temporary).catch(() => {});
  }
}
export function inside(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent + "/");
}
