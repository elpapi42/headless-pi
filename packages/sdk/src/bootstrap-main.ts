import { configureDaemon, controlDaemon, rotateToken } from "./bootstrap.js";
import { errorInfo } from "./protocol.js";
try {
  const { action, options } = JSON.parse(process.argv[2] ?? "{}");
  if (action !== "start" && action !== "stop" && action !== "restart" && action !== "token")
    throw new Error("Unknown daemon operation");
  const result = action === "start"
    ? await configureDaemon(options)
    : action === "token"
      ? await rotateToken(options)
      : await controlDaemon(action, options);
  process.stdout.write(
    JSON.stringify(result) + "\n",
  );
} catch (error) {
  process.stderr.write(JSON.stringify({ error: errorInfo(error) }) + "\n");
  process.exitCode = 1;
}
