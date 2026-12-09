import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { prepareRuntimeDirectory } from "../paths.js";
import { errorInfo, HpiError, textField } from "../protocol.js";
try {
  const { values } = parseArgs({
    options: {
      "state-dir": { type: "string" },
      listen: { type: "string" },
      "require-token": { type: "boolean" },
      insecure: { type: "boolean" },
      "allow-origin": { type: "string", multiple: true },
      "allow-host": { type: "string", multiple: true },
      "lock-held": { type: "boolean" },
    },
    strict: true,
  });
  const stateDir = textField(values["state-dir"], "state-dir", 4096);
  const listen = values.listen === undefined ? undefined : textField(values.listen, "listen", 300);
  const security = {
    requireToken: values["require-token"] === true,
    insecure: values.insecure === true,
    allowOrigins: values["allow-origin"] ?? [],
    allowHosts: values["allow-host"] ?? [],
  };
  if (process.platform !== "linux" || !process.execve)
    throw new HpiError(
      "unsupported_platform",
      "Headless Pi currently requires Linux, Node >=22.19, and util-linux flock",
    );
  if (!values["lock-held"]) {
    const directory = await prepareRuntimeDirectory();
    // execve + flock --no-fork preserves the daemon PID and holds the kernel lock for its entire life.
    // The private re-entry flag is not a client operation or an authentication boundary against the same UID.
    process.execve(
      "/usr/bin/flock",
      [
        "flock",
        "--exclusive",
        "--nonblock",
        "--conflict-exit-code",
        "73",
        "--no-fork",
        join(directory, "daemon.lock"),
        process.execPath,
        fileURLToPath(import.meta.url),
        "--lock-held",
        "--state-dir",
        stateDir,
        ...(listen === undefined ? [] : ["--listen", listen]),
        ...(security.requireToken ? ["--require-token"] : []),
        ...(security.insecure ? ["--insecure"] : []),
        ...security.allowOrigins.flatMap((origin) => ["--allow-origin", origin]),
        ...security.allowHosts.flatMap((host) => ["--allow-host", host]),
      ],
      process.env,
    );
  } else {
    process.umask(0o077);
    const { Server } = await import("./server.js");
    const { settledWrites } = await import("./builtins/mcp/config.js");
    const { settledCredentialWrites } = await import("./auth.js");
    const server = await Server.open(stateDir, { ...security, ...(listen === undefined ? {} : { listen }) });
    let closing = false;
    const stop = () => {
      if (closing) return;
      closing = true;
      // MCP token refreshes write .hpi/mcp.json; a rotated refresh token that is not saved is lost.
      // A refreshed provider token that is not saved is lost too.
      void server.close().then(settledWrites).then(settledCredentialWrites).catch((error) => {
        process.stderr.write(
          JSON.stringify({ error: errorInfo(error) }) + "\n",
        );
        process.exitCode = 1;
      });
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
  }
} catch (error) {
  process.stderr.write(JSON.stringify({ error: errorInfo(error) }) + "\n");
  process.exitCode = 1;
}
