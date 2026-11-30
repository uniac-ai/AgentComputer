// The built service, run as a person runs it, the second of its two files: a timeout, a restart,
// what serve refuses, what info offers, Docker that doesn't answer, an old computer, a malformed
// live address, a command with no service, and Playwright MCP through the proxy.
import assert from "node:assert/strict";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  BROWSER_ARGS,
  CLI,
  type Created,
  raw,
  realBrowser,
  run,
  setup,
  withBrowser,
} from "./service-setup.ts";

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

test("a computer stops at its timeout, its folder stays, and a running one can be extended", async (t) => {
  const { attach, cli, api, workspace } = await setup(t);
  const short = await attach("--access", "read", "--workspace", workspace, "--timeout", "1");
  const kept = await attach("--access", "read", "--workspace", workspace, "--timeout", "1");
  const extended = JSON.parse(await cli("timeout", kept.computerID, "600")) as { endAt: string };
  assert.ok(Date.parse(extended.endAt) > Date.now() + 500_000);
  await new Promise((done) => setTimeout(done, 1500));
  const stopped = (await (await api(`/${short.computerID}`)).json()) as { state: string };
  assert.equal(stopped.state, "stopped");
  assert.equal((await raw(short.endpoints.computer as string, short.accessToken)).status, 409);
  assert.ok(existsSync(workspace));
  assert.equal((await raw(kept.endpoints.computer as string, kept.accessToken)).status, 200);
  assert.equal(
    (await api(`/${short.computerID}/timeout`, { method: "POST", body: '{"timeout":60}' })).status,
    409,
  );
});

test(
  "computers and tokens come back when the service restarts, and logs say what happened",
  withBrowser,
  async (t) => {
    const { attach, restart, cli, url, workspace } = await setup(t);
    const made = await attach("--access", "read", "--browser", "--workspace", workspace);
    const before = new URL(made.endpoints.computer as string).pathname;
    await restart();
    assert.equal((await raw(`${url()}${before}`, made.accessToken)).status, 200);
    assert.match(await cli("logs", made.computerID), /POST mcp\/computer/);
    const listed = JSON.parse(await cli("list")) as Created[];
    // This computer runs the service's own program.
    const { version } = JSON.parse(await cli("info")) as { version: string };
    assert.deepEqual(
      listed.map((one) => [one.computerID, one.state, one.attached, one.version]),
      [[made.computerID, "running", true, version]],
    );
  },
);

for (const [why, reason, args] of [
  ["another address without TLS", /TLS/, ["--listen", "0.0.0.0:0"]],
  [
    "an isolation of its own",
    /Only create takes --isolation\./,
    ["--listen", "127.0.0.1:0", "--isolation", "container"],
  ],
] as const)
  test(`serve refuses ${why}`, async (t) => {
    const data = mkdtempSync(join(tmpdir(), "agentcomputer-"));
    t.after(() => rmSync(data, { recursive: true, force: true }));
    await assert.rejects(
      run(process.execPath, [CLI, "serve", ...args, "--data", data]),
      (error: Error & { stderr: string }) => reason.test(error.stderr),
    );
  });

test("info says what this computer offers, each ready or not and why", async (t) => {
  // A driver and a browser folder that aren't there, so that neither Cua Driver nor the person's
  // browser on the machine running this is asked.
  const noDriver = [
    "--screen-driver",
    "/nonexistent/cua-driver",
    "--own-browser-data",
    "/nonexistent/browser-data",
  ];
  const { cli } = await setup(t, ["--browser-path", "/nonexistent/browser", ...noDriver]);
  const screen = {
    capability: "screen",
    ready: false,
    reason:
      "Cua Driver isn't installed on this machine. Install the signed app from cua.ai/download, then grant it Screen Recording and Accessibility.",
  };
  const offered = (browser: object) => ({
    ready: true,
    capabilities: [
      { capability: "about", ready: true },
      { capability: "terminal", ready: true },
      { capability: "files", ready: true },
      screen,
    ],
    browsers: [
      { kind: "headless", ...browser },
      {
        kind: "own",
        ready: false,
        reason:
          "The browser's remote debugging is off, or the browser isn't open. On this machine, open the browser, version 144 or later, go to its inspect page, chrome://inspect/#remote-debugging, and switch on remote debugging. The browser then asks you to allow each connection.",
      },
    ],
  });
  const { thisComputer } = JSON.parse(await cli("info")) as Record<string, unknown>;
  assert.deepEqual(
    thisComputer,
    offered({
      ready: false,
      reason:
        "There's no browser at /nonexistent/browser. Start the service with a --browser-path that exists.",
    }),
  );
  const other = await setup(t, ["--browser-name", "no-such-channel", ...noDriver]);
  assert.deepEqual(
    (JSON.parse(await other.cli("info")) as Record<string, unknown>).thisComputer,
    offered({
      ready: false,
      reason:
        "The browser no-such-channel isn't installed on this machine. Install it, or start the service with --browser-name or --browser-path.",
    }),
  );
  if (realBrowser)
    assert.deepEqual(
      (
        JSON.parse(await (await setup(t, [...BROWSER_ARGS, ...noDriver])).cli("info")) as Record<
          string,
          unknown
        >
      ).thisComputer,
      offered({ ready: true }),
    );
});

test("where Docker doesn't answer, nothing is made and this computer is still attached", async (t) => {
  const { cli, create, attach, api, workspace } = await setup(t, BROWSER_ARGS, {
    DOCKER_HOST: "unix:///nonexistent/docker.sock",
  });
  const needsDocker = "A container needs Docker, which isn't answering on this machine.";
  const { made } = JSON.parse(await cli("info")) as { made: Record<string, unknown>[] };
  assert.deepEqual(
    made.map(({ isolation, ready, reason }) => [isolation, ready, reason]),
    [["container", false, needsDocker]],
  );
  const refused = (words: RegExp) => (error: Error & { stderr: string }) =>
    words.test(error.stderr);
  const asked = ["--access", "read", "--workspace", workspace];
  await assert.rejects(create(...asked), refused(new RegExp(needsDocker)));
  await assert.rejects(
    create(...asked, "--isolation", "container"),
    refused(new RegExp(needsDocker)),
  );
  const answer = await api("", {
    method: "POST",
    body: JSON.stringify({ access: "read", workspace }),
  });
  assert.deepEqual(
    [answer.status, await answer.json()],
    [409, { code: 409, message: needsDocker }],
  );
  await assert.rejects(
    create(...asked, "--isolation", "vm"),
    refused(/isolation must be equal to one of the allowed values/),
  );
  // Only create takes an isolation: attach, which has none, refuses one.
  await assert.rejects(
    attach(...asked, "--isolation", "container"),
    refused(/Only create takes --isolation\./),
  );
  // A computer with no isolation is no longer made: what does that is this computer, attached.
  const none = await api("", {
    method: "POST",
    body: JSON.stringify({ access: "read", workspace, isolation: "none" }),
  });
  assert.deepEqual(
    [none.status, await none.json()],
    [
      400,
      {
        code: 400,
        message:
          "A computer with no isolation is no longer made. Attach this computer, or make a container.",
      },
    ],
  );
  assert.equal((await attach(...asked)).attached, true);
  assert.deepEqual(
    (JSON.parse(await cli("list")) as Created[]).map((one) => [one.isolation, one.attached]),
    [["none", true]],
  );
});

test("info doesn't wait on a Docker that hangs", async (t) => {
  // A `docker` that never answers, first on the service's PATH.
  const bin = mkdtempSync(join(tmpdir(), "agentcomputer-bin-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, "docker"), "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
  const { cli } = await setup(t, BROWSER_ARGS, { PATH: `${bin}:${process.env.PATH ?? ""}` });
  const asked = Date.now();
  const { made } = JSON.parse(await cli("info")) as { made: { ready: boolean }[] };
  assert.deepEqual(
    made.map((one) => one.ready),
    [false],
  );
  assert.ok(Date.now() - asked < 3_000);
});

test("a computer made with no isolation before can't start again, and its folder is kept", async (t) => {
  const { attach, restart, cli, api, workspace, data, url } = await setup(t);
  const named = await attach("--access", "files", "--workspace", workspace);
  const own = await attach("--access", "files", "--workspace", workspace);
  // Their records as services before this one wrote them, made with no isolation and neither
  // attached: one as 0.0.15 to 0.0.18 did, in a folder someone named, and one as 0.0.14 and
  // earlier did, keeping no isolation, in a folder the service made.
  const ownFolder = join(data, "computers", own.computerID, "workspace");
  await restart(() => {
    const file = join(data, "computers.json");
    const records = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>[];
    for (const record of records) {
      delete record.attached;
      if (record.id === own.computerID) {
        delete record.isolation;
        record.workspace = ownFolder;
      }
    }
    writeFileSync(file, JSON.stringify(records));
    mkdirSync(ownFolder);
    writeFileSync(join(ownFolder, "work.txt"), "work\n");
  });
  const words = (folder: string) =>
    `A computer with no isolation is no longer made. Its folder is kept at ${folder}. Attach this computer with that folder as its work folder, or make a container whose workspace starts as a copy of it.`;
  const listed = JSON.parse(await cli("list")) as Created[];
  assert.deepEqual(
    listed.map((one) => [one.computerID, one.state, one.isolation, one.attached]),
    [
      [own.computerID, "failed", "none", false],
      [named.computerID, "failed", "none", false],
    ],
  );
  for (const [made, folder] of [
    [named, workspace],
    [own, ownFolder],
  ] as const) {
    assert.ok(
      (await cli("logs", made.computerID)).includes(`It didn't start again: ${words(folder)}`),
    );
    // Stopped and started again as the failed are, it is refused with what to do instead.
    await cli("stop", made.computerID);
    const start = await api(`/${made.computerID}/start`, { method: "POST", body: "{}" });
    assert.deepEqual(
      [start.status, await start.json()],
      [409, { code: 409, message: words(folder) }],
    );
    const endpoint = `${url()}${new URL(made.endpoints.computer as string).pathname}`;
    assert.equal((await raw(endpoint, made.accessToken)).status, 409);
  }
  // Removed, each leaves its folder: the service's own one too, with nothing else of it.
  await cli("kill", named.computerID);
  await cli("kill", own.computerID);
  assert.ok(existsSync(workspace));
  assert.equal(existsSync(join(data, "computers", named.computerID)), false);
  assert.equal(readFileSync(join(ownFolder, "work.txt"), "utf8"), "work\n");
  assert.deepEqual(readdirSync(dirname(ownFolder)), ["workspace"]);
  assert.equal((await api("")).status, 200);
});

test("a malformed live address is refused, and the service stays", async (t) => {
  const { url, api } = await setup(t, []);
  const port = Number(new URL(url()).port);
  // A ticket with a broken escape in it, and a target no URL can be made of, from anyone.
  for (const target of ["/v1/live/%E0%A4%A", "http://["])
    assert.equal(await upgrade(port, target), "HTTP/1.1 404 Not Found", target);
  assert.equal((await api("")).status, 200);
});

test("a command with no service running says how to start one", async () => {
  const data = mkdtempSync(join(tmpdir(), "agentcomputer-"));
  await assert.rejects(
    run(process.execPath, [CLI, "list", "--data", data]),
    (error: Error & { stderr: string }) => /Start one: agentcomputer up/.test(error.stderr),
  );
  rmSync(data, { recursive: true, force: true });
});

test("real: Playwright MCP opens and reads a page through the proxy", {
  skip: !realBrowser,
}, async (t) => {
  const site = createServer((_, response) => {
    response.setHeader("content-type", "text/html");
    response.end("<!doctype html><title>Checkout</title><button>Pay now</button>");
  }).listen(0, "127.0.0.1");
  await once(site, "listening");
  t.after(() => site.close());
  const page = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
  const { attach, mcp, workspace } = await setup(t, [
    "--browser-name",
    "chromium",
    "--browser-path",
    realBrowser as string,
  ]);
  const made = await attach("--access", "read", "--browser", "--workspace", workspace);
  const browser = await mcp(made.endpoints.browser as string, made.accessToken);
  const names = await browser.names();
  assert.ok(names.includes("browser_snapshot"));
  assert.ok(!names.includes("browser_run_code_unsafe"));
  assert.match(
    (await browser.call("browser_navigate", { url: page })).text,
    /- Page Title: Checkout/,
  );
  assert.match((await browser.call("browser_snapshot")).text, /button "Pay now"/);
});
