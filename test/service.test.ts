// The built service, run as a person runs it, used by a hand-run MCP client. In two files so that
// neither nears Node 22's limit for one file; this is the first: endpoints and tokens, the tools
// at each access, about and info's machine name, and what a computer has and keeps.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import {
  BROWSER_ARGS,
  type Created,
  initialize,
  raw,
  setup,
  withBrowser,
} from "./service-setup.ts";

test("agentcomputer attach gives endpoints a hand-run MCP client uses", withBrowser, async (t) => {
  const { attach, mcp, workspace, root } = await setup(t);
  const made = await attach("--access", "terminal", "--browser", "--workspace", workspace);
  assert.deepEqual([made.state, made.attached, made.isolation], ["running", true, "none"]);
  const computer = await mcp(made.endpoints.computer as string, made.accessToken);
  const ran = await computer.call("exec_command", { cmd: "pwd" });
  assert.equal(ran.isError, false);
  assert.match(ran.text, /^exit_code: 0\n/);
  assert.ok(ran.text.includes(workspace));
  const edited = await computer.call("edit", { path: "n.txt", old_text: "", new_text: "hi\n" });
  assert.equal(edited.isError, false);
  assert.equal(readFileSync(join(workspace, "n.txt"), "utf8"), "hi\n");
  // Its files reach the whole machine, as whoever started the service: the folder is where its
  // work starts, not a wall.
  writeFileSync(join(root, "beside.txt"), "beside\n");
  assert.match(
    (await computer.call("read", { path: join(root, "beside.txt") })).text,
    /^1\tbeside$/m,
  );
  const started = await computer.call("exec_command", { cmd: "cat", yield_time_ms: 250 });
  const session_id = /session_id: (\S+)/.exec(started.text)?.[1] as string;
  const typed = await computer.call("write_stdin", {
    session_id,
    chars: "x\n",
    yield_time_ms: 2000,
  });
  assert.match(typed.text, /text:\nx\n$/);
  await computer.call("write_stdin", { session_id, chars: "\u0004", yield_time_ms: 5000 });

  // What calls its tools puts the commands it starts in a group, and ends that group together.
  // A command's call that is given up while it waits leaves the command running; the stop ends
  // it, answering once it has ended, and never touches a command in no group.
  const givenUp = new AbortController();
  const waiting = computer.client
    .callTool(
      {
        name: "exec_command",
        arguments: { cmd: "sleep 100", yield_time_ms: 30_000 },
        _meta: { "agentexec/group": "a" },
      },
      { signal: givenUp.signal },
    )
    .catch((error: Error) => error.message);
  await computer.call("exec_command", { cmd: "sleep 101", yield_time_ms: 250 });
  const sessions = async () => (await computer.call("list_sessions")).text;
  for (let tries = 0; !(await sessions()).includes("cmd: sleep 100"); tries++) {
    assert.ok(tries < 200, "The command never became a session.");
    await sleep(50);
  }
  givenUp.abort(new Error("Given up."));
  assert.match(String(await waiting), /Given up\.$/);
  assert.match(await sessions(), /exit_code: running\ncmd: sleep 100/);
  assert.deepEqual(
    await computer.client.request(
      { method: "agentexec/group/stop", params: { group: "a" } },
      z.object({ stopped: z.number() }),
    ),
    { stopped: 1 },
  );
  const after = await sessions();
  assert.match(after, /exit_code: 130\ncmd: sleep 100/);
  assert.match(after, /exit_code: running\ncmd: sleep 101/);

  const browser = await mcp(made.endpoints.browser as string, made.accessToken);
  assert.ok((await browser.names()).includes("browser_navigate"));
  assert.equal((await browser.call("browser_navigate", { url: "about:blank" })).isError, false);

  // A screenshot of its browser comes back as a picture, and a picture in its folder is read as
  // one, by its bytes and not its name: both are what a client passes on to a model.
  const shots = (await browser.call("browser_take_screenshot")).images;
  assert.deepEqual(
    shots.map((shot) => shot.mimeType),
    ["image/png"],
  );
  writeFileSync(join(workspace, "shot"), Buffer.from(shots[0]?.data ?? "", "base64"));
  const read = await computer.call("read", { path: "shot" });
  assert.equal(read.text, "shot: image/png");
  assert.deepEqual(read.images, shots);

  // A long page of noise, which doesn't compress, below a blank screenful: asked for whole it is
  // refused in words that say how to take a smaller one, and what is on screen is still a picture.
  const noise =
    "const c = document.querySelector('canvas'), x = c.getContext('2d');" +
    "const d = x.createImageData(c.width, c.height);" +
    "for (let i = 0; i < d.data.length; i++) d.data[i] = Math.random() * 256;" +
    "x.putImageData(d, 0, 0);";
  const page = `<div style="height:2000px"></div><canvas width="1200" height="2000"></canvas><script>${noise}</script>`;
  await browser.call("browser_navigate", { url: `data:text/html,${encodeURIComponent(page)}` });
  const whole = await browser.call("browser_take_screenshot", { fullPage: true });
  assert.deepEqual([whole.isError, whole.images], [true, []]);
  assert.match(
    whole.text,
    /^The screenshot is \d+\.\d MiB, and the most a screenshot may be is 3 MiB\. Take it again without fullPage for what is on screen, or with element and target for one part of the page\.$/,
  );
  const onScreen = await browser.call("browser_take_screenshot");
  assert.deepEqual([onScreen.isError, onScreen.images.length], [false, 1]);
});

test("the control token and each computer's token reach only their own", async (t) => {
  const { attach, api, control, workspace, data, url } = await setup(t);
  const one = await attach("--access", "read", "--workspace", workspace);
  const two = await attach("--access", "read", "--workspace", workspace);
  const endpoint = one.endpoints.computer as string;
  assert.equal((await raw(endpoint, one.accessToken)).status, 200);
  assert.equal((await raw(endpoint, two.accessToken)).status, 401);
  assert.equal((await raw(endpoint, control)).status, 401);
  assert.equal((await raw(endpoint, "wrong")).status, 401);
  assert.equal((await fetch(endpoint, { method: "POST", body: initialize })).status, 401);

  assert.equal((await api("")).status, 200);
  assert.equal((await api("", {}, one.accessToken)).status, 401);
  assert.equal((await api(`/${one.computerID}`, {}, one.accessToken)).status, 401);
  assert.equal(
    (await api(`/${one.computerID}`, { method: "DELETE" }, one.accessToken)).status,
    401,
  );
  assert.equal((await api("", {}, "wrong")).status, 401);
  assert.equal((await raw(`${url()}/v1/mcp`, control)).status, 200);
  assert.equal((await raw(`${url()}/v1/mcp`, one.accessToken)).status, 401);

  // A token is shown once and kept only as a digest.
  const listed = JSON.stringify(await (await api("")).json());
  assert.ok(!listed.includes(one.accessToken));
  assert.ok(!readFileSync(join(data, "computers.json"), "utf8").includes(one.accessToken));
  for (const file of ["control-token", "computers.json", "server.json"])
    assert.equal(statSync(join(data, file)).mode & 0o777, 0o600, file);
  assert.equal(statSync(data).mode & 0o777, 0o700);
});

for (const [access, tools] of [
  ["read", ["about", "list", "read", "search"]],
  ["files", ["about", "edit", "list", "read", "search"]],
  [
    "terminal",
    ["about", "edit", "exec_command", "list", "list_sessions", "read", "search", "write_stdin"],
  ],
] as const)
  test(`at ${access} the service lists only its tools`, async (t) => {
    const { attach, mcp, workspace, api } = await setup(t);
    const made = await attach("--access", access, "--workspace", workspace);
    assert.deepEqual(
      await (await mcp(made.endpoints.computer as string, made.accessToken)).names(),
      tools,
    );
    const got = (await (await api(`/${made.computerID}`)).json()) as {
      tools: { computer: string[] };
    };
    assert.deepEqual([...got.tools.computer].sort(), tools);
  });

test("commands on this computer get the service's environment, less its own variables", async (t) => {
  const { attach, mcp, workspace } = await setup(t, [], {
    AGENTCOMPUTER_API_KEY: "the-control-token",
    THE_PERSONS: "theirs",
  });
  const computer = await attach("--access", "terminal", "--workspace", workspace);
  const { call } = await mcp(computer.endpoints.computer as string, computer.accessToken);
  const { text } = await call("exec_command", { cmd: "env" });
  assert.match(text, /^THE_PERSONS=theirs$/m);
  assert.doesNotMatch(text, /AGENTCOMPUTER_/);
});

test("about tells the agent what a person reads of its computer", async (t) => {
  const { attach, mcp, workspace } = await setup(t);
  const made = await attach("--access", "files", "--workspace", workspace);
  const computer = await mcp(made.endpoints.computer as string, made.accessToken);
  const { text, isError } = await computer.call("about");
  assert.equal(isError, false);
  const { rows } = JSON.parse(text) as { rows: Record<string, unknown>[] };
  assert.deepEqual(rows.slice(0, 5), [
    { label: "Where", value: hostname() },
    { label: "Folder", value: workspace, path: true },
    { label: "Reaches", value: "Files" },
    { label: "Isolation", value: "None: it acts as you, on the whole machine", caution: true },
    { label: "Acting now", value: "Nobody else" },
  ]);
  const [cpu, memory, disk] = rows.slice(5).map((row) => `${row.label}: ${row.value}`);
  assert.match(cpu ?? "", /^CPU: \d+%$/);
  assert.match(memory ?? "", /^Memory: [\d.]+ of [\d.]+ GB$/);
  assert.match(disk ?? "", /^Disk: \d+ of \d+ GB$/);
  assert.equal(rows.length, 8);
});

test("with no name given, info says the machine's hostname, which about gives as where", async (t) => {
  const { cli } = await setup(t);
  assert.equal((JSON.parse(await cli("info")) as { machine: string }).machine, hostname());
});

test("the machine's name given as the service starts is what info says and about gives", async (t) => {
  const { cli, attach, mcp, workspace } = await setup(t, [
    ...BROWSER_ARGS,
    "--machine-name",
    "  The studio's Mac  ",
  ]);
  assert.equal((JSON.parse(await cli("info")) as { machine: string }).machine, "The studio's Mac");
  const made = await attach("--access", "read", "--workspace", workspace);
  const computer = await mcp(made.endpoints.computer as string, made.accessToken);
  const { rows } = JSON.parse((await computer.call("about")).text) as { rows: unknown[] };
  assert.deepEqual(rows[0], { label: "Where", value: "The studio's Mac" });
});

test(
  "below terminal the tool that runs code is hidden and refused, at terminal it's there",
  withBrowser,
  async (t) => {
    const { attach, mcp, workspace } = await setup(t);
    const below = await attach("--access", "files", "--browser", "--workspace", workspace);
    const browser = await mcp(below.endpoints.browser as string, below.accessToken);
    const names = await browser.names();
    assert.ok(names.includes("browser_navigate"));
    assert.ok(!names.includes("browser_run_code_unsafe"));
    await assert.rejects(browser.call("browser_run_code_unsafe"), /Unknown tool/);
    // Nor does it get by in a body that isn't one request read here as the browser's server would
    // read it: a batch, or one behind a byte order mark, which that server skips. On a session of
    // its own, each is refused whole and nothing is passed on.
    const post = (body: string, session?: string) =>
      fetch(below.endpoints.browser as string, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${below.accessToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(session ? { "mcp-session-id": session } : {}),
        },
        body,
      });
    const hello = await post(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "by-hand", version: "1" },
        },
      }),
    );
    const session = hello.headers.get("mcp-session-id") as string;
    await hello.text();
    const call = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "browser_run_code_unsafe", arguments: { code: "async () => 6 * 7" } },
    });
    const list = JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    // The session is a live one: asked plainly, it lists its tools, less the hidden one.
    const plain = await (await post(list, session)).text();
    assert.ok(plain.includes("browser_navigate") && !plain.includes("browser_run_code_unsafe"));
    for (const body of [`[${call}]`, `[${list}]`, `\ufeff${call}`, `\ufeff${list}`, "[]", "null"]) {
      const refused = await post(body, session);
      assert.deepEqual(
        [refused.status, ((await refused.json()) as { error: { message: string } }).error.message],
        [
          400,
          "A body is one JSON-RPC request, as a JSON object: send each request in its own POST.",
        ],
        body,
      );
    }
    const full = await attach("--access", "terminal", "--browser", "--workspace", workspace);
    assert.ok(
      (await (await mcp(full.endpoints.browser as string, full.accessToken)).names()).includes(
        "browser_run_code_unsafe",
      ),
    );
    // What each reaches is told to its agent as a person reads it.
    for (const [made, reaches] of [
      [below, "Files, Browser"],
      [full, "Files and terminal, Browser"],
    ] as const) {
      const computer = await mcp(made.endpoints.computer as string, made.accessToken);
      const { rows } = JSON.parse((await computer.call("about")).text) as { rows: unknown[] };
      assert.deepEqual(rows[2], { label: "Reaches", value: reaches });
    }
  },
);

test("a computer has only what it was asked for", withBrowser, async (t) => {
  const { attach, api, workspace, url, data } = await setup(t);
  const plain = await attach("--access", "read", "--workspace", workspace);
  assert.equal(plain.endpoints.browser, null);
  assert.equal(
    (await raw(`${url()}/v1/computers/${plain.computerID}/mcp/browser`, plain.accessToken)).status,
    404,
  );
  const only = await attach("--access", "none", "--browser", "--workspace", workspace);
  assert.equal(only.endpoints.computer, null);
  assert.ok(only.endpoints.browser);
  // Made or attached, the same is refused, before anything is made.
  for (const path of ["", "/attach"]) {
    const refuse = async (body: object) =>
      (await api(path, { method: "POST", body: JSON.stringify(body) })).status;
    assert.equal(await refuse({ access: "none", workspace }), 400, path);
    assert.equal(await refuse({ access: "everything", workspace }), 400, path);
    assert.equal(await refuse({ access: "read", workspace: "relative" }), 400, path);
    assert.equal(await refuse({ access: "read", workspace: join(workspace, "nope") }), 400, path);
    assert.equal(await refuse({ access: "read", workspace, timeout: -1 }), 400, path);
  }
  // This computer only with a work folder.
  const bare = await api("/attach", { method: "POST", body: JSON.stringify({ access: "read" }) });
  assert.equal(bare.status, 400);
  // A workspace that starts as a copy is one of its own, of a folder that is there, and made only
  // where there is a workspace; this computer has none to copy into.
  const make = async (path: string, body: object) => {
    const answer = await api(path, { method: "POST", body: JSON.stringify(body) });
    return [answer.status, ((await answer.json()) as { message: string }).message];
  };
  assert.deepEqual(await make("", { access: "read", workspace, copyFrom: workspace }), [
    400,
    "Give workspace or copyFrom, not both: copyFrom fills a workspace the service makes.",
  ]);
  assert.deepEqual(await make("", { access: "none", browser: true, copyFrom: workspace }), [
    400,
    "With access none there is no workspace. Give access read, files or terminal, or leave out copyFrom.",
  ]);
  for (const copyFrom of ["relative", join(workspace, "nope")])
    assert.deepEqual(await make("", { access: "read", copyFrom }), [
      400,
      `There's no folder at ${copyFrom}.`,
    ]);
  assert.equal((await make("/attach", { access: "read", workspace, copyFrom: workspace }))[0], 400);
  // A copy that fails leaves nothing behind: no computer, and no folder of one.
  const unreadable = join(workspace, "locked");
  mkdirSync(unreadable);
  writeFileSync(join(unreadable, "secret.txt"), "x");
  chmodSync(join(unreadable, "secret.txt"), 0o000);
  const ids = async () =>
    ((await (await api("")).json()) as Created[]).map((one) => one.computerID);
  const [listed, folders] = [await ids(), readdirSync(join(data, "computers")).sort()];
  const [status] = await make("", { access: "read", copyFrom: unreadable });
  chmodSync(join(unreadable, "secret.txt"), 0o600);
  assert.equal(status, 500);
  assert.deepEqual(await ids(), listed);
  assert.deepEqual(readdirSync(join(data, "computers")).sort(), folders);
});

test("killing this computer detaches it, and removes nothing of the machine's", async (t) => {
  const { attach, cli, workspace, data, api } = await setup(t);
  writeFileSync(join(workspace, "kept.txt"), "kept\n");
  const attached = await attach("--access", "files", "--workspace", workspace);
  await cli("kill", attached.computerID);
  assert.equal(readFileSync(join(workspace, "kept.txt"), "utf8"), "kept\n");
  assert.equal((await api(`/${attached.computerID}`)).status, 404);
  assert.equal(
    (await raw(attached.endpoints.computer as string, attached.accessToken)).status,
    401,
  );
  // What the service kept for it, its log and its token's digest, goes.
  assert.equal(existsSync(join(data, "computers", attached.computerID)), false);
});
