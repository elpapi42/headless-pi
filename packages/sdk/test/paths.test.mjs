import test from "node:test";
import assert from "node:assert/strict";
import {
  chmod,
  mkdtemp,
  mkdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  discoveryFile,
  listenUrl,
  localDaemon,
  parseListen,
  prepareRuntimeDirectory,
  privateDirectory,
} from "../dist/paths.js";

test("listen addresses parse host:port, and wildcard hosts are reached on loopback", () => {
  assert.deepEqual(parseListen("127.0.0.1:24744"), { host: "127.0.0.1", port: 24744 });
  assert.deepEqual(parseListen("0.0.0.0:0"), { host: "0.0.0.0", port: 0 });
  assert.deepEqual(parseListen("[::1]:8080"), { host: "::1", port: 8080 });
  assert.deepEqual(parseListen(":9000"), { host: "127.0.0.1", port: 9000 });
  for (const bad of ["24744", "host:", "host:70000", "a:b:c"])
    assert.throws(() => parseListen(bad), (error) => error.code === "invalid_listen");
  assert.equal(listenUrl("0.0.0.0", 1), "http://127.0.0.1:1");
  assert.equal(listenUrl("::", 2), "http://[::1]:2");
  assert.equal(listenUrl("example.test", 3), "http://example.test:3");
});

test("the local daemon's address is read only from a private file in a private runtime directory", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hpi-paths-"));
  const previous = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = join(directory, "run");
  try {
    const runtime = await prepareRuntimeDirectory();
    await assert.rejects(
      localDaemon(),
      (error) => error.code === "daemon_unavailable",
    );
    await writeFile(discoveryFile(), JSON.stringify({ url: "http://127.0.0.1:5" }), { mode: 0o600 });
    assert.deepEqual(await localDaemon(), { url: "http://127.0.0.1:5" });
    await writeFile(discoveryFile(), JSON.stringify({ url: "http://127.0.0.1:5", token: "secret-token-0123456789" }), { mode: 0o600 });
    assert.deepEqual(await localDaemon(), { url: "http://127.0.0.1:5", token: "secret-token-0123456789" });
    await chmod(runtime, 0o755);
    await assert.rejects(
      localDaemon(),
      (error) => error.code === "unsafe_endpoint",
    );
    await chmod(runtime, 0o700);
    await chmod(discoveryFile(), 0o644);
    await assert.rejects(
      localDaemon(),
      (error) => error.code === "unsafe_endpoint",
    );
    await chmod(discoveryFile(), 0o600);
    await writeFile(discoveryFile(), JSON.stringify({ url: "file:///etc/passwd" }), { mode: 0o600 });
    await assert.rejects(
      localDaemon(),
      (error) => error.code === "daemon_unavailable",
    );
    await mkdir(join(directory, "target"));
    await symlink(join(directory, "target"), join(directory, "link"));
    await assert.rejects(
      privateDirectory(join(directory, "link")),
      (error) => error.code === "unsafe_directory",
    );
  } finally {
    if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
