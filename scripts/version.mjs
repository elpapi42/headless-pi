#!/usr/bin/env node
// Sets the version of a release: the SDK, the CLI and the TUI always share one number, and the CLI and the TUI depend
// on exactly the SDK of that number. npm never accepts a version twice, so every release gets a new one.
//   npm run release:version -- patch | minor | major | <x.y.z>
import { readFile, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const manifest = (name) => `${root}packages/${name}/package.json`;
const read = async (name) => JSON.parse(await readFile(manifest(name), "utf8"));
const [sdk, cli, tui] = [await read("sdk"), await read("cli"), await read("tui")];
if (sdk.version !== cli.version || sdk.version !== tui.version)
  throw new Error(`The SDK (${sdk.version}), the CLI (${cli.version}) and the TUI (${tui.version}) have different versions`);

const wanted = process.argv[2];
const current = sdk.version.split(".").map(Number);
const next =
  wanted === "patch" ? [current[0], current[1], current[2] + 1].join(".")
  : wanted === "minor" ? [current[0], current[1] + 1, 0].join(".")
  : wanted === "major" ? [current[0] + 1, 0, 0].join(".")
  : wanted;
if (!/^\d+\.\d+\.\d+$/.test(next ?? "")) {
  console.error("Usage: npm run release:version -- patch | minor | major | <x.y.z>");
  process.exit(1);
}

sdk.version = next;
cli.version = next;
tui.version = next;
cli.dependencies[sdk.name] = next;
tui.dependencies[sdk.name] = next;
await writeFile(manifest("sdk"), JSON.stringify(sdk, null, 2) + "\n");
await writeFile(manifest("cli"), JSON.stringify(cli, null, 2) + "\n");
await writeFile(manifest("tui"), JSON.stringify(tui, null, 2) + "\n");
// The lockfile records the versions.
execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts"], { cwd: root, stdio: "inherit" });
console.log(next);
