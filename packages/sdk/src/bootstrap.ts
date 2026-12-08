import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat, open, readFile, readlink, realpath, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Connection } from "./client.js";
import {
  absolutePath,
  atomicWrite,
  privateDirectory,
  prepareRuntimeDirectory,
  runtimeDirectory,
  unitPath,
  parseListen,
} from "./paths.js";
import { DEFAULT_LISTEN, HpiError } from "./protocol.js";
import type { DaemonInfo } from "./types.js";
const execute = promisify(execFile);
const marker = "# Managed by Headless Pi v1\n";
export function unitQuote(value: string): string {
  if (value.includes("\0"))
    throw new HpiError("invalid_path", "Paths cannot contain NUL");
  return (
    '"' +
    value
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\n/g, "\\n")
      .replace(/\r/g, "\\r")
      .replace(/\t/g, "\\t")
      .replace(/%/g, "%%")
      .replace(/\$/g, () => "$$") +
    '"'
  );
}
export function renderUnit(
  stateDir: string,
  node = process.execPath,
  daemon = fileURLToPath(new URL("./daemon/main.js", import.meta.url)),
  listen = DEFAULT_LISTEN,
): string {
  return `${marker}# StateDir: ${Buffer.from(stateDir).toString("base64url")}\n# Listen: ${listen}\n[Unit]\nDescription=Headless Pi daemon\n\n[Service]\nType=exec\nExecStart=${unitQuote(node)} ${unitQuote(daemon)} --state-dir ${unitQuote(stateDir)} --listen ${unitQuote(listen)}\nEnvironment=${unitQuote("XDG_RUNTIME_DIR=" + dirname(runtimeDirectory()))}\nRestart=always\nRestartSec=3s\nKillMode=control-group\nUMask=0077\n\n[Install]\nWantedBy=default.target\n`;
}
async function probe(): Promise<DaemonInfo | undefined> {
  // Daemon control always means this machine's daemon, never one that HPI_URL names.
  const client = new Connection(700, { local: true });
  try {
    return await client.open();
  } catch (error) {
    if (
      error instanceof HpiError &&
      error.code === "protocol_mismatch"
    )
      throw error;
    return;
  } finally {
    await client.close();
  }
}
async function command(
  program: string,
  args: string[],
  step: string,
  timeout = 15000,
  acceptMissing = false,
): Promise<string> {
  try {
    return (
      await execute(program, args, { timeout, maxBuffer: 1048576 })
    ).stdout.trim();
  } catch (error) {
    const result = error as { code?: number; stdout?: string };
    if (
      acceptMissing && result.code === 4 &&
      result.stdout?.includes("LoadState=not-found")
    )
      return result.stdout.trim();
    throw new HpiError("service_setup_failed", `Could not ${step}`, {
      command: [program, ...args],
    });
  }
}
export async function startDaemon(
  options: {
    stateDir?: string;
    /** `host:port` to listen on, saved in the service configuration (first default: 127.0.0.1:24744). */
    listen?: string;
    timeoutMs?: number;
  } = {},
): Promise<DaemonInfo> {
  return bootstrap<DaemonInfo>("start", options);
}
export async function stopDaemon(
  options: { timeoutMs?: number } = {},
): Promise<{ stopped: true }> {
  return bootstrap<{ stopped: true }>("stop", options);
}
export async function restartDaemon(
  options: { timeoutMs?: number } = {},
): Promise<DaemonInfo> {
  return bootstrap<DaemonInfo>("restart", options);
}
async function bootstrap<T>(
  action: "start" | "stop" | "restart",
  options: { stateDir?: string; listen?: string; timeoutMs?: number },
): Promise<T> {
  for (const key of Object.keys(options))
    if (key !== "timeoutMs" && !(action === "start" && (key === "stateDir" || key === "listen")))
      throw new HpiError(
        "invalid_argument", `Unsupported daemon ${action} option ${key}`,
      );
  if (
    options.timeoutMs !== undefined &&
    (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1)
  )
    throw new HpiError("invalid_argument", "timeoutMs must be a positive integer");
  if (process.platform !== "linux")
    throw new HpiError(
      "unsupported_platform",
      "Daemon bootstrap currently requires Linux with systemd and util-linux flock",
    );
  const directory = await prepareRuntimeDirectory();
  // Serialize persistent service changes across independent SDK clients with a kernel lifetime lock.
  const worker = fileURLToPath(new URL("./bootstrap-main.js", import.meta.url));
  try {
    const { stdout } = await execute(
      "/usr/bin/flock",
      [
        "--exclusive",
        "--no-fork",
        join(directory, "bootstrap.lock"),
        process.execPath,
        worker,
        JSON.stringify({ action, options }),
      ],
      { timeout: (options.timeoutMs ?? 60000) + 60000, maxBuffer: 1048576 },
    );
    return JSON.parse(stdout);
  } catch (error) {
    const stderr = (
      error as {
        stderr?: string;
      }
    ).stderr;
    for (const line of stderr?.trim().split("\n").reverse() ?? []) {
      try {
        const result = JSON.parse(line);
        if (result.error?.code)
          throw new HpiError(
            result.error.code,
            result.error.message,
            result.error.details,
          );
      } catch (parsed) {
        if (parsed instanceof HpiError) throw parsed;
      }
    }
    throw new HpiError(
      "service_setup_failed",
      "Daemon service setup could not complete",
    );
  }
}
async function managedUnit(): Promise<string | undefined> {
  const file = unitPath();
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid?.())
      throw new HpiError(
        "service_conflict",
        "hpi.service is not a unit file managed by Headless Pi and owned by this user",
      );
    const content = await readFile(file, "utf8");
    if (!content.startsWith(marker))
      throw new HpiError(
        "service_conflict", "hpi.service exists and is not a unit managed by Headless Pi",
      );
    return content;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}
type ServiceState = {
  LoadState: string;
  ActiveState: string;
  MainPID: string;
  FragmentPath: string;
  UnitFileState: string;
};
async function canonical(file: string): Promise<string> {
  return realpath(file).catch(async () =>
    join(await realpath(dirname(file)).catch(() => resolve(dirname(file))), basename(file)),
  );
}
async function removeStartupLinks(): Promise<void> {
  // startDaemon() enables only default.target. Also clean a leftover link if its unit was already deleted.
  for (const root of [dirname(unitPath()), join(dirname(runtimeDirectory()), "systemd", "user")]) {
    const link = join(root, "default.target.wants", "hpi.service");
    try {
      const info = await lstat(link);
      const target = info.isSymbolicLink() ? resolve(dirname(link), await readlink(link)) : undefined;
      if (info.uid !== process.getuid?.() || target === undefined || await canonical(target) !== await canonical(unitPath()))
        throw new HpiError("service_conflict", "Headless Pi startup link points to another unit", { file: link });
      const directory = await open(dirname(link), "r");
      try {
        await unlink(link);
        await directory.sync();
      } finally {
        await directory.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}
async function serviceState(timeout: number): Promise<ServiceState> {
  const output = await command(
    "systemctl",
    ["--user", "show", "hpi.service",
      "--property=LoadState,ActiveState,MainPID,FragmentPath,UnitFileState"],
    "inspect hpi.service", timeout, true,
  );
  const fields = Object.fromEntries(output.split("\n").map((line) => {
    const equals = line.indexOf("=");
    return [line.slice(0, equals), line.slice(equals + 1)];
  }));
  if (
    !fields.LoadState || !fields.ActiveState ||
    !/^\d+$/.test(fields.MainPID ?? "") ||
    fields.FragmentPath === undefined || fields.UnitFileState === undefined
  )
    throw new HpiError("service_setup_failed", "Could not read hpi.service state");
  return fields as ServiceState;
}
async function checkServiceOwner(
  unit: string | undefined,
  state: ServiceState,
): Promise<void> {
  if (
    state.FragmentPath &&
    await canonical(state.FragmentPath) !== await canonical(unitPath())
  )
    throw new HpiError(
      "service_conflict", "systemd loaded hpi.service from another location",
      { file: state.FragmentPath },
    );
  if (
    unit === undefined &&
    (state.MainPID !== "0" || !["inactive", "failed"].includes(state.ActiveState))
  )
    throw new HpiError(
      "service_conflict",
      "Cannot verify ownership of a running hpi.service without its managed unit file",
    );
}
async function waitForDaemon(
  stateDir: string,
  deadline: number,
  expectedPid?: number,
): Promise<DaemonInfo> {
  do {
    const info = await probe();
    if (info && (expectedPid === undefined || info.pid === expectedPid)) {
      if (info.stateDir !== stateDir)
        throw new HpiError("state_dir_conflict", "Daemon started with another state directory");
      if (!info.recovering) {
        if (info.errors.length)
          throw new HpiError(
            "recovery_failed", "Daemon is reachable but some harnesses failed recovery",
            { errors: info.errors },
          );
        return {
          stateDir: info.stateDir, pid: info.pid, instanceId: info.instanceId,
          ...(info.url ? { url: info.url } : {}),
          recovering: false, errors: [],
        };
      }
    }
    await new Promise((done) =>
      setTimeout(done, Math.max(1, Math.min(150, deadline - Date.now()))),
    );
  } while (Date.now() < deadline);
  throw new HpiError("daemon_not_ready", "The systemd unit started, but Headless Pi did not become ready");
}
/** Runs only in the bootstrap worker while its process holds bootstrap.lock. */
export async function controlDaemon(
  action: "stop" | "restart",
  options: { timeoutMs?: number } = {},
): Promise<DaemonInfo | { stopped: true }> {
  const deadline = Date.now() + (options.timeoutMs ?? 60000);
  const remaining = () => Math.max(1, deadline - Date.now());
  const unit = await managedUnit();
  if (action === "restart" && unit === undefined)
    throw new HpiError("daemon_not_installed", "Headless Pi service is not installed. Run hpi daemon start.");
  await checkServiceOwner(unit, await serviceState(remaining()));
  if (action === "stop" && unit === undefined) await removeStartupLinks();
  await command("systemctl", ["--user", "daemon-reload"], "reload systemd user services", remaining());
  await checkServiceOwner(unit, await serviceState(remaining()));
  if (action === "restart") {
    const encoded = unit!.match(/^# StateDir: ([A-Za-z0-9_-]+)$/m)?.[1];
    const stateDir = encoded ? Buffer.from(encoded, "base64url").toString() : "";
    if (!isAbsolute(stateDir) || stateDir.includes("\0"))
      throw new HpiError("service_conflict", "Headless Pi service has no valid saved state directory. Run hpi daemon start.");
    await command("systemctl", ["--user", "restart", "hpi.service"], "restart hpi.service", remaining());
    const state = await serviceState(remaining());
    await checkServiceOwner(unit, state);
    if (state.MainPID === "0")
      throw new HpiError("daemon_not_ready", "hpi.service has no running daemon process");
    return waitForDaemon(stateDir, deadline, Number(state.MainPID));
  }
  if (unit !== undefined) {
    await command("systemctl", ["--user", "disable", "--now", "hpi.service"], "disable and stop hpi.service", remaining());
    // Runtime enablement can exist in addition to the persistent links created by startDaemon().
    await command("systemctl", ["--user", "disable", "--runtime", "hpi.service"], "disable runtime startup for hpi.service", remaining());
    await removeStartupLinks();
    const state = await serviceState(remaining());
    if (state.MainPID !== "0" || !["inactive", "failed"].includes(state.ActiveState))
      throw new HpiError("daemon_still_running", "hpi.service did not stop; its unit file was preserved");
    if (["enabled", "enabled-runtime", "alias"].includes(state.UnitFileState))
      throw new HpiError("service_setup_failed", "hpi.service is still enabled; its unit file was preserved");
    if (await managedUnit() !== unit)
      throw new HpiError("service_conflict", "hpi.service changed during removal; retry the operation");
    const directory = await open(dirname(unitPath()), "r");
    try {
      await unlink(unitPath());
      await directory.sync();
    } finally {
      await directory.close();
    }
    await command("systemctl", ["--user", "daemon-reload"], "reload systemd after removing hpi.service", remaining());
  }
  const final = await serviceState(remaining());
  if (final.LoadState !== "not-found" || final.MainPID !== "0" || !["inactive", "failed"].includes(final.ActiveState))
    throw new HpiError("service_setup_failed", "hpi.service is still installed or running");
  if (await probe())
    throw new HpiError("daemon_still_running", "A daemon is still reachable outside the removed service");
  return { stopped: true };
}
export async function configureDaemon(
  options: {
    stateDir?: string;
    listen?: string;
    timeoutMs?: number;
  } = {},
): Promise<DaemonInfo> {
  if (process.platform !== "linux")
    throw new HpiError(
      "unsupported_platform",
      "Daemon bootstrap currently requires Linux with systemd and util-linux flock",
    );
  const file = unitPath();
  const previous = await managedUnit();
  const saved = previous?.match(/^# StateDir: ([A-Za-z0-9_-]+)$/m)?.[1];
  const requested =
    options.stateDir ??
    (saved
      ? Buffer.from(saved, "base64url").toString()
      : join(homedir(), ".hpi"));
  const stateDir = await privateDirectory(absolutePath(requested));
  await prepareRuntimeDirectory();
  const running = await probe();
  if (running && running.stateDir !== stateDir)
    throw new HpiError(
      "state_dir_conflict",
      "Another state directory is already served by this user's daemon",
      { running: running.stateDir, requested: stateDir },
    );
  const savedListen = previous?.match(/^# Listen: (\S+)$/m)?.[1];
  const listen = options.listen ?? savedListen ?? DEFAULT_LISTEN;
  parseListen(listen);
  const content = renderUnit(stateDir, undefined, undefined, listen);
  const changed = previous !== content;
  if (changed) {
    // Keep an interrupted apply distinguishable from a ready configuration on the next SDK call.
    await atomicWrite(
      file,
      content + "# Headless Pi configuration pending readiness\n",
    );
    await command(
      "systemctl",
      ["--user", "daemon-reload"],
      "reload the systemd user service definition",
    );
  }
  await command(
    "systemctl",
    ["--user", "enable", "--now", "hpi.service"],
    "enable and start hpi.service",
  );
  const uid = String(process.getuid!());
  const linger = await command(
    "loginctl",
    ["show-user", uid, "--property=Linger", "--value"],
    "check user lingering",
  );
  if (linger !== "yes") {
    await command(
      "loginctl",
      ["enable-linger", uid],
      "enable boot-before-login operation; administrator authorization may be required",
    );
    if (
      (await command(
        "loginctl",
        ["show-user", uid, "--property=Linger", "--value"],
        "verify user lingering",
      )) !== "yes"
    )
      throw new HpiError(
        "linger_not_enabled",
        "Boot-before-login operation was not enabled",
      );
  }
  if (changed && running)
    await command(
      "systemctl",
      ["--user", "restart", "hpi.service"],
      "restart hpi.service with the updated executable configuration",
    );
  const info = await waitForDaemon(stateDir, Date.now() + (options.timeoutMs ?? 60000));
  if (changed) {
    await atomicWrite(file, content);
    await command("systemctl", ["--user", "daemon-reload"], "reload the completed service definition");
  }
  return info;
}
