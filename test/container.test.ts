// Computers as containers, for real. Needs Docker and the computer image, named by
// AGENTCOMPUTER_TEST_IMAGE; AGENTCOMPUTER_TEST_ROOT is a folder Docker can mount, if the temporary
// one isn't. In two files so that neither nears Node 22's limit for one file; this is the first:
// what a computer in a container reaches and is told, its browser, a copy of a folder, and stop,
// start and kill.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { z } from "zod";
import { docker, options, run, running, setup } from "./container-setup.ts";

/** Ask for a WebSocket at this request target, as sent, and give the first line of the answer. */
function upgrade(port: number, target: string) {
  return new Promise<string>((done) => {
    const socket = connect(port, "127.0.0.1", () =>
      socket.write(
        [
          `GET ${target} HTTP/1.1`,
          "Host: localhost",
          "Upgrade: websocket",
          "Connection: Upgrade",
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
          "Sec-WebSocket-Version: 13",
          "\r\n",
        ].join("\r\n"),
      ),
    );
    let got = "";
    socket.on("data", (data) => {
      got += data;
    });
    socket.on("error", () => {});
    socket.on("close", () => done(got.split("\r\n")[0] ?? ""));
  });
}

const Stopped = z.object({ stopped: z.number() });
const textOf = (result: unknown) =>
  (result as { content: { text?: string }[] }).content.map((block) => block.text ?? "").join("");

test(
  "a command has its own container, and of this machine's files only the workspace",
  options,
  async (t) => {
    const { Computer, to, root, workspace, mcp } = await setup(t);
    writeFileSync(join(root, "secret.txt"), "not for it");
    writeFileSync(join(workspace, "here.txt"), "for it");
    const computer = await Computer.create({ ...to(), access: "terminal", workspace });
    t.after(() => computer.close());
    const sh = async (cmd: string) => computer.commands.run(cmd);

    assert.equal((await sh("pwd")).output.trim(), "/workspace");
    assert.equal((await sh("cat here.txt")).output, "for it");
    assert.notEqual((await sh(`cat ${root}/secret.txt`)).exitCode, 0);
    assert.equal((await sh("printenv AGENTCOMPUTER_INNER_TOKEN")).exitCode, 1);
    assert.match((await sh("grep CapEff /proc/self/status")).output, /CapEff:\s+0{16}/);
    assert.equal((await sh("id -u")).output.trim(), String(process.getuid?.()));
    assert.equal(
      (await sh("touch ~/.npm-can-write && mkdir -p ~/.npm && touch ~/.npm/x")).exitCode,
      0,
    );

    await sh("echo made > made.txt");
    assert.equal(readFileSync(join(workspace, "made.txt"), "utf8"), "made\n");

    // What calls its tools ends a group of its commands together, in the container as outside.
    // The stop answers once they have ended, so their exit codes are there to read.
    const tools = await mcp(computer.getMcpUrl(), computer.getMcpToken());
    const sleep100 = { name: "exec_command", arguments: { cmd: "sleep 100", yield_time_ms: 250 } };
    await tools.callTool({ ...sleep100, _meta: { "agentexec/group": "a" } });
    await tools.callTool({ ...sleep100, arguments: { ...sleep100.arguments, cmd: "sleep 101" } });
    assert.deepEqual(
      await tools.request({ method: "agentexec/group/stop", params: { group: "a" } }, Stopped),
      { stopped: 1 },
    );
    const sessions = textOf(await tools.callTool({ name: "list_sessions", arguments: {} }));
    assert.match(sessions, /exit_code: 130\ncmd: sleep 100/);
    assert.match(sessions, /exit_code: running\ncmd: sleep 101/);
  },
);

test(
  "about tells its agent what a person outside reads, and where the folder is inside",
  options,
  async (t) => {
    const { Computer, to, workspace, mcp } = await setup(t);
    const computer = await Computer.create({ ...to(), access: "read", workspace });
    t.after(() => computer.close());
    const client = await mcp(computer.getMcpUrl(), computer.getMcpToken());
    const told = await client.callTool({ name: "about", arguments: {} });
    const { rows } = JSON.parse(textOf(told)) as { rows: { label: string }[] };
    assert.deepEqual(rows.slice(0, 4), [
      { label: "Where", value: hostname() },
      { label: "Folder", value: `${workspace} on the machine, mounted at /workspace in it` },
      { label: "Reaches", value: "Read-only files" },
      { label: "Isolation", value: "A container of its own" },
    ]);
    assert.deepEqual(
      rows.slice(4).map((row) => row.label),
      ["Acting now", "CPU", "Memory", "Disk"],
    );
  },
);

test("in a container, about gives the machine's name the service was given", options, async (t) => {
  const { Computer, to, workspace, mcp } = await setup(t, ["--machine-name", "The studio's Mac"]);
  const computer = await Computer.create({ ...to(), access: "read", workspace });
  t.after(() => computer.close());
  const client = await mcp(computer.getMcpUrl(), computer.getMcpToken());
  const told = await client.callTool({ name: "about", arguments: {} });
  const { rows } = JSON.parse(textOf(told)) as { rows: unknown[] };
  assert.deepEqual(rows[0], { label: "Where", value: "The studio's Mac" });
});

test("what runs in a container refuses a malformed live address, and stays", options, async (t) => {
  const { Computer, to, workspace } = await setup(t);
  const computer = await Computer.create({ ...to(), access: "read", workspace });
  t.after(() => computer.close());
  // Its own port on this machine's loopback, which any process here can reach, with no token.
  const port = Number(
    await docker("port", `agentcomputer-${computer.computerID}`, "8000/tcp").then((line) =>
      line.split(":").pop(),
    ),
  );
  assert.equal(await upgrade(port, "http://["), "HTTP/1.1 401 Unauthorized");
  assert.equal(await running(computer.computerID), true);
  // And what is in it still answers.
  assert.ok(Array.isArray(await computer.files.list()));
});

test("read access is a read-only mount, and lists only its tools", options, async (t) => {
  const { Computer, to, workspace, mcp } = await setup(t);
  writeFileSync(join(workspace, "here.txt"), "for it");
  const computer = await Computer.create({ ...to(), access: "read", workspace });
  t.after(() => computer.close());
  assert.equal(await computer.files.read("here.txt"), "for it");
  const mounts = await docker(
    "inspect",
    "--format",
    '{{range .Mounts}}{{if eq .Destination "/workspace"}}{{.RW}}{{end}}{{end}}',
    `agentcomputer-${computer.computerID}`,
  );
  assert.equal(mounts, "false");
  const client = await mcp(computer.getMcpUrl(), computer.getMcpToken());
  assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(), [
    "about",
    "list",
    "read",
    "search",
  ]);
});

test(
  "its browser ships in the image, and the tool that runs code is hidden below terminal",
  options,
  async (t) => {
    const { Computer, to, workspace, mcp } = await setup(t);
    writeFileSync(
      join(workspace, "index.html"),
      "<!doctype html><title>Checkout</title><button>Pay now</button>",
    );
    const full = await Computer.create({ ...to(), access: "terminal", browser: true, workspace });
    t.after(() => full.close());
    const server = await full.commands.run("python3 -m http.server 9000 --bind 127.0.0.1", {
      background: true,
    });
    assert.ok("sessionId" in server);
    const browser = await mcp(full.getMcpUrl("browser"), full.getMcpToken());
    const names = (await browser.listTools()).tools.map((tool) => tool.name);
    assert.ok(names.includes("browser_run_code_unsafe"));
    const opened = await browser.callTool({
      name: "browser_navigate",
      arguments: { url: "http://127.0.0.1:9000/" },
    });
    assert.match(textOf(opened), /- Page Title: Checkout/);
    assert.match(
      textOf(await browser.callTool({ name: "browser_snapshot", arguments: {} })),
      /button "Pay now"/,
    );
    // Its screenshot is a picture, and so is that picture read from its folder.
    const picturesOf = (result: unknown) =>
      (result as { content: { type: string; mimeType?: string; data?: string }[] }).content.filter(
        (block) => block.type === "image",
      );
    const [shot] = picturesOf(
      await browser.callTool({ name: "browser_take_screenshot", arguments: {} }),
    );
    assert.equal(shot?.mimeType, "image/png");
    writeFileSync(join(workspace, "shot"), Buffer.from(shot?.data ?? "", "base64"));
    const computer = await mcp(full.getMcpUrl(), full.getMcpToken());
    const read = await computer.callTool({ name: "read", arguments: { path: "shot" } });
    assert.equal(textOf(read), "shot: image/png");
    assert.deepEqual(picturesOf(read), [shot]);

    const below = await Computer.create({ ...to(), access: "files", browser: true, workspace });
    t.after(() => below.close());
    const limited = await mcp(below.getMcpUrl("browser"), below.getMcpToken());
    assert.ok(
      !(await limited.listTools()).tools.some((tool) => tool.name === "browser_run_code_unsafe"),
    );
    await assert.rejects(
      limited.callTool({ name: "browser_run_code_unsafe", arguments: {} }),
      /Unknown tool/,
    );

    const only = await Computer.create({ ...to(), access: "none", browser: true });
    const alone = await mcp(only.getMcpUrl("browser"), only.getMcpToken());
    assert.ok((await alone.listTools()).tools.some((tool) => tool.name === "browser_navigate"));
  },
);

test("a workspace can start as a copy of a folder, which is left as it was", options, async (t) => {
  const { Computer, to, root, data } = await setup(t);
  const from = join(root, "old");
  mkdirSync(join(from, "notes"), { recursive: true });
  writeFileSync(join(from, "a.txt"), "a\n");
  writeFileSync(join(from, "notes", "b.txt"), "b\n");
  const computer = await Computer.create({ ...to(), access: "terminal", copyFrom: from });
  t.after(() => computer.close());
  const { workspace } = await computer.getInfo();
  assert.equal(workspace, join(data, "computers", computer.computerID, "workspace"));
  const sh = async (cmd: string) => (await computer.commands.run(cmd)).output;
  assert.equal(await sh("cat /workspace/a.txt /workspace/notes/b.txt"), "a\nb\n");
  await sh("echo changed > /workspace/a.txt && touch /workspace/new.txt");
  assert.equal(readFileSync(join(from, "a.txt"), "utf8"), "a\n");
  assert.equal(existsSync(join(from, "new.txt")), false);
  await computer.kill();
  assert.equal(existsSync(workspace as string), false);
  assert.equal(readFileSync(join(from, "notes", "b.txt"), "utf8"), "b\n");

  // A folder that can't be written is copied so, and the copy is still removed; a pipe is left
  // out; and a link to the folder is copied as the folder.
  chmodSync(join(from, "notes"), 0o555);
  await run("mkfifo", [join(from, "pipe")]);
  symlinkSync(from, join(root, "link"));
  const again = await Computer.create({ ...to(), access: "read", copyFrom: join(root, "link") });
  chmodSync(join(from, "notes"), 0o755);
  t.after(() => again.close());
  const copy = (await again.getInfo()).workspace as string;
  assert.deepEqual(readdirSync(copy).sort(), ["a.txt", "notes"]);
  assert.equal(statSync(join(copy, "notes")).mode & 0o777, 0o555);
  await again.kill();
  assert.equal(existsSync(copy), false);
});

test(
  "stop keeps its disk and token, start brings it back, and kill removes it all",
  options,
  async (t) => {
    const { Computer, to, data } = await setup(t);
    const computer = await Computer.create({ ...to(), access: "terminal" });
    t.after(() => computer.close());
    const id = computer.computerID;
    const { workspace } = await computer.getInfo();
    assert.ok(workspace?.startsWith(data));
    await computer.commands.run("echo kept > ~/kept");

    await computer.stop();
    assert.equal(await running(id), false);
    const refused = await fetch(computer.getMcpUrl(), {
      method: "POST",
      headers: { Authorization: `Bearer ${computer.getMcpToken()}` },
      body: "{}",
    });
    assert.equal(refused.status, 409);

    await computer.start();
    assert.equal(await running(id), true);
    assert.equal((await computer.commands.run("cat ~/kept")).output, "kept\n");

    await computer.kill();
    await assert.rejects(running(id));
    assert.equal(existsSync(workspace as string), false);
  },
);
