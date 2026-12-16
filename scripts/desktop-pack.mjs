// Private Mac inputs. Consume the normal build's declarations and AgentExec.
// Produce both source bundles under the same identity without editing dist.
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { parse } from "yaml";

const [revisionFlag, revision, outFlag, out, ...extra] = process.argv.slice(2);
if (
  revisionFlag !== "--revision" ||
  outFlag !== "--out" ||
  extra.length ||
  !out ||
  !isAbsolute(out) ||
  !lstatSync(out).isDirectory() ||
  realpathSync.native(out) !== out ||
  readdirSync(out).length
)
  throw new Error("Expected --revision BUILD --out EMPTY_ABSOLUTE_DIRECTORY.");
const metadata = (path) => JSON.parse(readFileSync(path, "utf8"));
const openapi = parse(readFileSync("packages/contract/openapi.yaml", "utf8")).info.version;
if (
  typeof openapi !== "string" ||
  !/^\d+\.\d+\.\d+$/.test(openapi) ||
  metadata("package.json").version !== openapi ||
  metadata("packages/sdk/package.json").version !== openapi
)
  throw new Error("The program and SDK must match the OpenAPI contract.");
if (!/^\d+\.\d+\.\d+-desktop\.[1-9]\d*$/.test(revision))
  throw new Error("Expected a desktop revision.");
const dir = mkdtempSync(join(tmpdir(), "ac-pack-"));
try {
  execFileSync(process.execPath, ["scripts/bundle.js", "--desktop", dir, revision], {
    stdio: "inherit",
  });
  for (const [kind, from, name] of [
    ["service", ".", "computer"],
    ["sdk", "packages/sdk", "computer-sdk"],
  ]) {
    const cwd = join(dir, kind);
    for (const file of ["package.json", "LICENSE", "NOTICE", "README.md"])
      copyFileSync(join(from, file), join(cwd, file));
    const [info] = JSON.parse(
      execFileSync(
        "npm",
        [
          "pack",
          "--json",
          "--offline",
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
          "--pack-destination",
          dir,
        ],
        { cwd, encoding: "utf8" },
      ),
    );
    const prefix = `agentorg-${name}-`;
    if (
      info.name !== `@agentorg/${name}` ||
      info.filename !== `${prefix + openapi}.tgz` ||
      info.files.some(({ path }) => path.includes("node_modules/"))
    )
      throw new Error("Invalid desktop package.");
    copyFileSync(join(dir, info.filename), join(out, `${prefix + revision}.tgz`));
  }
  writeFileSync(join(out, "desktop.json"), `${JSON.stringify({ revision, openapi })}\n`, {
    flag: "wx",
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
