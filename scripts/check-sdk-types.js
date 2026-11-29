// The SDK's packed package, as a consumer installs it: in an empty folder, with the TypeScript and
// Node types this repository builds with, a strict program that takes the SDK and its connector
// (scripts/sdk-consumer) compiles against the package's own types, every declaration file read.
// `node scripts/check-sdk-types.js <the SDK's tarball>`; it fails when they don't compile.
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const tarball = process.argv[2];
if (!tarball) throw new Error("Usage: node scripts/check-sdk-types.js <the SDK's tarball>");
const lock = JSON.parse(readFileSync("package-lock.json", "utf8")).packages;
const pinned = (name) => `${name}@${lock[`node_modules/${name}`].version}`;
const folder = mkdtempSync(join(tmpdir(), "sdk-consumer-"));
try {
  cpSync("scripts/sdk-consumer", folder, { recursive: true });
  writeFileSync(join(folder, "package.json"), '{ "private": true, "type": "module" }\n');
  const run = (command, args) =>
    execFileSync(command, args, {
      cwd: folder,
      stdio: ["ignore", "pipe", "inherit"],
      encoding: "utf8",
    });
  run("npm", [
    "install",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    resolve(tarball),
    pinned("typescript"),
    pinned("@types/node"),
  ]);
  let listed;
  try {
    listed = run(join(folder, "node_modules", ".bin", "tsc"), ["-p", ".", "--listFiles"]);
  } catch (error) {
    // tsc says what doesn't compile on its standard output.
    process.stdout.write(error.stdout ?? "");
    throw new Error("The SDK's types don't compile for a strict consumer.");
  }
  const read = listed
    .split("\n")
    .filter((file) => file.includes("@agentorg/computer-sdk/dist/types/"));
  console.log(`The SDK's types compile for a strict consumer, from ${read.length} of its files.`);
} finally {
  rmSync(folder, { recursive: true, force: true });
}
