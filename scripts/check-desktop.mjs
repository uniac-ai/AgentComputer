// Check the private pair as a consumer with fresh, physical packages. The
// desktop API is deliberately absent from the published SDK's exports.
import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const out = process.argv[2];
const root = realpathSync(mkdtempSync(join(tmpdir(), "ac-consumer-")));
const read = (file) => readFileSync(file, "utf8");

async function checkPair() {
  const { revision, openapi } = JSON.parse(read(join(out, "desktop.json")));
  assert.equal(openapi, JSON.parse(read("package.json")).version);
  assert.match(revision, /^\d+\.\d+\.\d+-desktop\.[1-9]\d*$/);
  const library = join(root, "node_modules");
  for (const name of ["@agentorg/sdk", "zod"])
    cpSync(join("node_modules", name), join(library, name), { recursive: true });
  function extract(name) {
    const dir = join(library, "@agentorg", name);
    mkdirSync(dir);
    const pack = join(out, `agentorg-${name}-${revision}.tgz`);
    execFileSync("tar", ["-xzf", pack, "-C", dir, "--strip-components=1"]);
    const pkg = JSON.parse(read(join(dir, "package.json")));
    assert.equal(pkg.name, `@agentorg/${name}`);
    assert.equal(pkg.version, openapi);
    assert.ok(!Object.hasOwn(pkg.exports, "./connector/desktop"));
    for (const file of ["NOTICE", "LICENSE", "dist/THIRD_PARTY_LICENSES.txt"])
      assert.ok(read(join(dir, file)).trim());
    return join(dir, "dist");
  }
  const service = extract("computer");
  const sdk = extract("computer-sdk");
  assert.equal(read(join(service, "sdk.js")), read(join(sdk, "sdk.js")));
  writeFileSync(
    join(root, "consumer.mts"),
    `
    import {desktopRevision, startDesktopConnector, type DesktopConnectorOptions} from "./node_modules/@agentorg/computer-sdk/dist/types/connector/desktop.js";
    declare const options: DesktopConnectorOptions;
    const pin:string=desktopRevision;
    const active: {closed:Promise<void>,close():Promise<void>} = await startDesktopConnector(options);
    await active.close();
    await active.closed;
  `,
  );
  execFileSync(
    resolve("node_modules/.bin/tsc"),
    [
      "--ignoreConfig",
      "--strict",
      "--noEmit",
      "--module",
      "nodenext",
      "--target",
      "es2023",
      "consumer.mts",
    ],
    { cwd: root, stdio: "inherit" },
  );
  const installed = (file) => import(pathToFileURL(file).href);
  const connector = await installed(join(sdk, "connector/desktop.js"));
  assert.equal(connector.desktopRevision, revision);
  assert.equal(typeof connector.startDesktopConnector, "function");
  const { Computer } = await installed(join(sdk, "sdk.js"));
  await exercise(join(service, "agentcomputer.js"), Computer, revision, openapi);
}

async function exercise(program, Computer, revision, openapi) {
  const base = join(root, "computer");
  const data = join(base, "service/run-check");
  mkdirSync(data, { mode: 0o700, recursive: true });
  const child = fork(program, ["serve", "--lend", "--listen", "127.0.0.1:0", "--data", data], {
    cwd: data,
    env: {
      HOME: root,
      TMPDIR: root,
      PATH: "",
      PLAYWRIGHT_SKIP_BROWSER_GC: "1",
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
    },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    execArgv: ["--no-addons"],
  });
  const stopped = once(child, "exit");
  const next = () =>
    Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(5000) }).then(([message]) => message),
      stopped.then(() => {
        throw new Error("Service ended early.");
      }),
    ]);
  const clients = [];
  try {
    const msg = await next();
    assert.equal(msg.revision, revision);
    assert.equal(msg.type, "ready");
    assert.ok(
      Number.isInteger(msg.port) && msg.port > 1023 && msg.port <= 65535 && msg.port !== 7731,
    );
    const apiUrl = `http://127.0.0.1:${msg.port}`;
    const contract = await fetch(`${apiUrl}/openapi.json`, {
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(contract.status, 200);
    const { info } = await contract.json();
    assert.equal(info.title, "AgentComputer");
    assert.equal(info.version, openapi);
    const apiKey = read(join(data, "control-token")).trim();
    const make = (id) => ({
      apiKey,
      apiUrl,
      access: "files",
      metadata: { grant: `act_${id.repeat(16)}` },
      workspace: join(base, "workspaces", id.repeat(64)),
    });
    async function signal(type, id, ok = true) {
      const childId = make(id).metadata.grant;
      const reply = next();
      child.send(
        type === "grant" ? { type, id: childId, agent: id.repeat(64) } : { type, id: childId },
      );
      assert.deepEqual(await reply, { type, id: childId, ok });
    }
    async function attach(id) {
      const options = make(id);
      await assert.rejects(Computer.attach(options));
      await signal("grant", id);
      await assert.rejects(Computer.attach({ ...options, access: "terminal" }));
      const attached = await Computer.attach(options);
      await assert.rejects(Computer.attach(options));
      const url = new URL(attached.getMcpUrl());
      assert.equal(url.origin, apiUrl);
      const client = new Client({ name: "folder", version: "0" });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(url, {
          requestInit: {
            headers: { Authorization: `Bearer ${attached.getMcpToken()}` },
            redirect: "error",
          },
        }),
      );
      assert.deepEqual((await client.listTools()).tools.map((t) => t.name).sort(), [
        "edit",
        "list",
        "read",
      ]);
      return (name, args = {}) => client.callTool({ name, arguments: args });
    }
    const first = await attach("a");
    const other = await attach("b");
    const path = "notes";
    const edit = { path, old_text: "", new_text: "sample" };
    assert.ok(!(await first("edit", edit)).isError);
    assert.equal(read(join(make("a").workspace, path)), "sample");
    assert.match((await first("list")).content[0].text, /notes/);
    assert.match((await first("read", { path })).content[0].text, /sample/);
    assert.ok((await first("read", { path: "../outside" })).isError);
    assert.ok((await other("read", { path })).isError);
    await signal("retire", "a");
    assert.equal((await Computer.list({ apiKey, apiUrl })).length, 1);
    await signal("grant", "a", false);
    assert.ok(
      await first("list").then(
        (v) => v.isError,
        () => true,
      ),
    );
    assert.ok(!(await other("edit", edit)).isError);
    await signal("retire", "b");
    assert.equal((await Computer.list({ apiKey, apiUrl })).length, 0);
  } finally {
    if (child.connected) child.disconnect();
    const [status] = await stopped;
    await Promise.allSettled(clients.map((client) => client.close()));
    assert.equal(status, 0);
  }
}
try {
  await checkPair();
  console.log("Desktop pair, strict consumer, isolated MCP and retirement passed.");
} finally {
  rmSync(root, { recursive: true, force: true });
}
