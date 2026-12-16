import assert from "node:assert/strict";
import { once } from "node:events";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAgentExec } from "../src/lib.ts";
import { connectHttp } from "./clients.ts";

const program = fileURLToPath(new URL("./folder-host.js", import.meta.url));

async function mounted(
  t: test.TestContext,
  check?: (path: string, grant: AbortController) => void,
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentexec-flat-")));
  const workspace = join(root, "mine");
  const other = join(root, "other");
  for (const path of [workspace, other]) mkdirSync(path, { mode: 0o700 });
  const secret = join(other, "other.txt");
  writeFileSync(secret, "sibling");
  const grant = new AbortController();
  const options = {
    workspace,
    level: "files" as const,
    folder: { program, signal: grant.signal, check: () => check?.(workspace, grant) },
  };
  const exec = createAgentExec(options);
  const host = createServer((req, res) => void exec.handle(req, res));
  host.listen(0, "127.0.0.1");
  await once(host, "listening");
  const { port } = host.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}/mcp`;
  const client = await connectHttp(url, "-");
  t.after(async () => {
    await client.close();
    await exec.close();
    await new Promise<void>((done) => host.close(() => done()));
    assert.equal(readFileSync(secret, "utf8"), "sibling");
    rmSync(root, { recursive: true, force: true });
  });
  const edit = (path: string, old_text = "", new_text = "mine") =>
    client.call("edit", { path, old_text, new_text });
  return { root, workspace, secret, other, client, edit, grant, exec, host, url };
}

test("only top-level regular files are offered, with normal MCP lists, diffs and reads", async (t) => {
  const { client, edit, workspace, exec } = await mounted(t);
  assert.deepEqual((await client.tools()).sort(), ["edit", "list", "read"]);
  assert.match((await edit("one.txt")).text, /\+mine/);
  assert.equal((await client.call("list", {})).text, "one.txt\t4");
  assert.match((await client.call("read", { path: "one.txt" })).text, /1\tmine/);
  assert.equal((await edit("one.txt", "mine", "next")).isError, false);
  assert.equal(readFileSync(join(workspace, "one.txt"), "utf8"), "next");
  await assert.rejects(exec.files.list());
});

test("no link, hard link, directory, alternate spelling or sibling route", async (t) => {
  const { client, edit, workspace, other, secret } = await mounted(t);
  symlinkSync(other, join(workspace, "directory"));
  symlinkSync(secret, join(workspace, "link"));
  symlinkSync(join(other, "missing"), join(workspace, "dangling"));
  linkSync(secret, join(workspace, "alias"));
  mkdirSync(join(workspace, "child"));
  assert.equal((await client.call("list", {})).text, "");
  const refused = [
    secret,
    "../other/other.txt",
    "~/one",
    "child/new",
    "directory/other.txt",
    "alias",
    "link",
    "dangling",
    ".",
    "..",
    "./name",
    "child",
    "a\\b",
  ];
  for (const path of refused) {
    assert.equal((await client.call("read", { path })).isError, true, path);
    assert.equal((await edit(path, "sibling")).isError, true, path);
    assert.equal((await edit(path)).isError, true, path);
  }
  assert.equal((await client.call("list", { path: "../other" })).isError, true);
});

test("revocation stops the same grant and refuses a later call", async (t) => {
  const { grant, client, edit } = await mounted(t);
  assert.equal((await edit("one")).isError, false);
  grant.abort();
  assert.equal((await client.call("read", { path: "one" })).isError, true);
  assert.equal((await edit("two")).isError, true);
});

test("a previously opened directory cannot be retargeted", async (t) => {
  const { root, workspace, client, edit, other } = await mounted(t);
  assert.equal((await edit("one")).isError, false);
  renameSync(workspace, join(root, "old"));
  symlinkSync(other, workspace);
  assert.equal((await client.call("read", { path: "other.txt" })).isError, true);
  assert.equal((await edit("other.txt", "sibling")).isError, true);
});

test("expansion and diff limits precede publication and leave the same worker usable", async (t) => {
  const { client, edit, workspace } = await mounted(t);
  const path = join(workspace, "many");
  const original = "a".repeat(131072);
  writeFileSync(path, original);
  const response = await client.call("edit", {
    path: "many",
    old_text: "a",
    new_text: "b".repeat(128),
    replace_all: true,
  });
  assert.equal(response.isError, true);
  assert.equal(readFileSync(path, "utf8"), original);
  const lines = "a\n".repeat(2000);
  writeFileSync(path, lines);
  assert.equal((await edit("many", lines, "b\n".repeat(2000))).isError, true);
  assert.equal(readFileSync(path, "utf8"), lines);
  assert.equal((await edit("small")).isError, false);
});

test("a dropped MCP response cancels only its prepared edit", { timeout: 10000 }, async (t) => {
  let response: ServerResponse | undefined;
  let dropped = false;
  let done!: () => void;
  const settled = new Promise<void>((resolve) => {
    done = resolve;
  });
  const { host, url, workspace, grant, edit } = await mounted(t, (root) => {
    if (dropped) return done();
    if (!readdirSync(root).some((name) => name.startsWith(".agentexec-"))) return;
    assert.ok(response);
    response.destroy();
    dropped = true;
  });
  const sibling = await mounted(t);
  host.on("request", (req, res) => {
    if (req.method === "POST" && !response) response = res;
  });
  const path = join(workspace, "target");
  writeFileSync(path, "before");
  // Use a single HTTP request so a disconnected event stream cannot be resumed.
  const params = {
    name: "edit",
    arguments: { path: "target", old_text: "before", new_text: "after" },
  };
  await assert.rejects(async () => {
    const reply = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
    });
    await reply.text();
  });
  await settled;
  assert.ok(dropped);
  assert.equal(readFileSync(path, "utf8"), "before");
  assert.deepEqual(readdirSync(workspace), ["target"]);
  assert.equal(grant.signal.aborted, false);
  assert.equal((await edit("target", "before", "later")).isError, false);
  assert.equal((await sibling.edit("other")).isError, false);
});

for (const race of ["insert", "modify", "replace", "temporary", "withdraw"] as const) {
  test(`a pending edit fails closed on ${race}`, async (t) => {
    let changed = false;
    const { edit, workspace } = await mounted(t, (root, grant) => {
      const temp = readdirSync(root).find((name) => name.startsWith(".agentexec-"));
      if (!temp || changed) return;
      changed = true;
      const target = join(root, "target");
      if (race === "withdraw") return grant.abort();
      if (race === "temporary") {
        renameSync(join(root, temp), join(root, "saved"));
        writeFileSync(join(root, temp), "another");
        return;
      }
      if (race === "replace") renameSync(target, join(root, "saved"));
      writeFileSync(target, "next");
    });
    const target = join(workspace, "target");
    if (race !== "insert") writeFileSync(target, "mine");
    assert.equal((await edit("target", race === "insert" ? "" : "mine", "new")).isError, true);
    assert.ok(changed);
    assert.equal(
      readFileSync(target, "utf8"),
      race === "withdraw" || race === "temporary" ? "mine" : "next",
    );
    if (race === "temporary") {
      const others = readdirSync(workspace).filter((name) => name.startsWith(".agentexec-"));
      assert.equal(others.length, 1);
      const replacement = others[0];
      assert.ok(replacement);
      assert.equal(readFileSync(join(workspace, replacement), "utf8"), "another");
    }
  });
}
