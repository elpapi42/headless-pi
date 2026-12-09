// The TUI as npm delivers it: packed, installed with the packed SDK into an empty project, and run from there.
// It checks what only an installed copy can show: the command, the files that ship, and that the parts of the Pi
// coding agent it loads by path are where it expects them next to the installed Pi.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execute = promisify(execFile);
const root = fileURLToPath(new URL("..", import.meta.url));
const directory = await mkdtemp(join(tmpdir(), "hpi-tui-package-"));
const released = JSON.parse(await readFile(join(root, "packages", "tui", "package.json"), "utf8")).version;
try {
  const artifacts = join(directory, "artifacts");
  await mkdir(artifacts);
  const packs = {};
  for (const kind of ["sdk", "tui"]) {
    const { stdout } = await execute(
      "npm",
      ["pack", "-w", `@elpapi42/headless-pi-${kind}`, "--ignore-scripts", "--json", "--pack-destination", artifacts],
      { cwd: root },
    );
    const result = JSON.parse(stdout);
    const packed = Array.isArray(result) ? result[0] : result[`@elpapi42/headless-pi-${kind}`];
    packs[kind] = { file: join(artifacts, packed.filename), files: packed.files.map((file) => file.path) };
  }
  for (const file of ["README.md", "LICENSE", "dist/main.js", "extension/index.mjs", "extension/package.json", "extension/PROMPT.md"])
    assert.ok(packs.tui.files.includes(file), `the package ships ${file}`);
  assert.ok(!packs.tui.files.some((file) => file.startsWith("test/") || file.startsWith("src/")), "no sources or tests ship");

  const project = join(directory, "project");
  await mkdir(project);
  await writeFile(join(project, "package.json"), JSON.stringify({ private: true, type: "module" }));
  await execute("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", packs.sdk.file, packs.tui.file], { cwd: project });
  const command = join(project, "node_modules", ".bin", "hpi-tui");
  assert.equal((await execute(command, ["--version"])).stdout, `${released}\n`);
  assert.match((await execute(command, ["--help"])).stdout, /^Usage: hpi-tui/);
  await assert.rejects(execute(command, []), (error) => /needs a terminal/.test(error.stderr));
  const installed = join(project, "node_modules", "@elpapi42", "headless-pi-tui");
  await access(join(installed, "extension", "PROMPT.md"));
  // Loading the chat loads every Pi module it takes by path.
  const probe = join(project, "probe.mjs");
  await writeFile(
    probe,
    'const { App } = await import("@elpapi42/headless-pi-tui/dist/app.js");\nconst pi = await import("@elpapi42/headless-pi-tui/dist/pi.js");\nconsole.log(typeof App, typeof pi.createInteractiveTui, typeof pi.codemodeRenderers.renderCall, pi.PI_VERSION);\n',
  );
  const pinned = JSON.parse(await readFile(join(installed, "package.json"), "utf8")).dependencies["@earendil-works/pi-coding-agent"];
  assert.equal((await execute(process.execPath, [probe], { cwd: project })).stdout, `function function function ${pinned}\n`);
  console.log("TUI package smoke test passed");
} finally {
  await rm(directory, { recursive: true, force: true });
}
