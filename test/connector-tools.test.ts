import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  addressWhy,
  Connection,
  type Groups,
  type Timing,
} from "@agentorg/computer-connector/tools";
import { Refused } from "@agentorg/sdk";
import { connect } from "@agentorg/sdk/client";
import { tools } from "@agentorg/sdk/interfaces";
import { McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { z } from "zod";
import { startHub, type TestHub, until } from "./hub.ts";

const GROUPS: Groups = { meta: "test/group", stop: "test/group/stop" };
const quiet = { info() {}, warn() {}, error() {} };
const refused = (code: string) => (error: unknown) =>
  error instanceof Refused && error.code === code;

/** The tools of the fixture server, each as a real MCP server registers them. */
function fixtureServer(stopped: string[]) {
  const server = new McpServer({ name: "http-fixture", version: "1.0.0" });
  server.registerTool(
    "ping",
    { description: "Answers.", inputSchema: { n: z.number() } },
    ({ n }) => ({ content: [{ type: "text", text: `pong ${n}` }] }),
  );
  server.registerTool(
    "echo",
    { description: "Says it back.", inputSchema: { text: z.string() } },
    ({ text }) => ({ content: [{ type: "text", text }] }),
  );
  server.registerTool("refuse", { description: "Always fails." }, () => ({
    isError: true,
    content: [{ type: "text", text: "It can't be done." }],
  }));
  server.registerTool("grow", { description: "Adds a tool." }, () => {
    server.registerTool("grown", { description: "Added at run time." }, () => ({
      content: [{ type: "text", text: "grown" }],
    }));
    return { content: [{ type: "text", text: "grew" }] };
  });
  server.registerTool("look", { description: "Gives pictures." }, () => ({
    content: [
      { type: "text", text: "A screen." },
      { type: "image", mimeType: "image/png", data: "A".repeat(500_004) },
      ...Array.from({ length: 9 }, () => ({
        type: "image" as const,
        mimeType: "image/png",
        data: "iVBORw0KGgo=",
      })),
      { type: "image", mimeType: "image/tiff", data: "SUkqAA==" },
      { type: "image", mimeType: "image/png", data: "" },
    ],
  }));
  server.registerTool("pair", { description: "Gives two large pictures." }, () => ({
    content: [
      { type: "image", mimeType: "image/png", data: "B".repeat(300_000) },
      { type: "image", mimeType: "image/png", data: "C".repeat(300_000) },
    ],
  }));
  server.registerTool("wide", { description: "Gives wide text and a picture." }, () => ({
    content: [
      { type: "text", text: "字".repeat(300_000) },
      { type: "image", mimeType: "image/png", data: "D".repeat(450_000) },
    ],
  }));
  server.registerTool("kinds", { description: "Gives one block of each other kind." }, () => ({
    content: [
      { type: "text", text: "Words." },
      { type: "resource", resource: { uri: "file:///said", text: "A resource's text." } },
      { type: "resource", resource: { uri: "file:///blob", blob: "AA==" } },
      { type: "resource_link", uri: "file:///linked", name: "linked" },
      { type: "audio", mimeType: "audio/wav", data: "AA==" },
    ],
  }));
  server.registerTool("structured", { description: "Gives structured content alone." }, () => ({
    content: [],
    structuredContent: { answer: 42 },
  }));
  server.registerTool("long", { description: "Gives more than tools@1 carries." }, () => ({
    content: [{ type: "text", text: "x".repeat(250_000) }],
  }));
  server.registerTool("meta", { description: "Tells what its call carried." }, (ctx) => ({
    content: [{ type: "text", text: JSON.stringify(ctx.mcpReq._meta ?? {}) }],
  }));
  server.registerTool("stopped", { description: "Tells the groups it was asked to stop." }, () => ({
    content: [{ type: "text", text: JSON.stringify(stopped) }],
  }));
  server.server.setRequestHandler(
    "test/group/stop",
    { params: z.object({ group: z.string() }), result: z.object({ stopped: z.number() }) },
    ({ group }) => {
      if (group === "fails") throw new Error("It can't be stopped.");
      stopped.push(group);
      return { stopped: 1 };
    },
  );
  return server;
}

/**
 * A real MCP server over HTTP that takes only one bearer token, with a session for each client.
 * `restart` starts it again at the same address, knowing no session it had: a request in one it
 * doesn't know goes to the newest it began, or to a new one if it has none yet, which say so in
 * the MCP SDK's own words.
 */
async function httpServer(t: test.TestContext, token: string) {
  type Transport = WebStandardStreamableHTTPServerTransport;
  let sessions = new Map<string, Transport>();
  let newest: Transport | undefined;
  const stopped: string[] = [];
  /** A server for the next client that begins a session. */
  const serve = async () => {
    const mcp = fixtureServer(stopped);
    const transport: Transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, transport);
        newest = transport;
      },
    });
    await mcp.connect(transport);
    return transport;
  };
  let fresh = await serve();
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== `Bearer ${token}`)
      return void response.writeHead(401).end();
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const id = request.headers["mcp-session-id"];
    const transport = typeof id !== "string" ? fresh : (sessions.get(id) ?? newest ?? fresh);
    const reply = await transport.handleRequest(
      new Request(`http://127.0.0.1${request.url}`, {
        method: request.method as string,
        headers: request.headers as Record<string, string>,
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
      }),
    );
    // Once it has begun a session, the next client gets a server of its own.
    if (transport === fresh && newest === fresh) fresh = await serve();
    response.writeHead(reply.status, Object.fromEntries(reply.headers));
    if (reply.body) for await (const chunk of reply.body) response.write(chunk);
    response.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const stop = () => {
    server.closeAllConnections();
    server.close();
  };
  t.after(stop);
  const restart = async () => {
    sessions = new Map();
    newest = undefined;
    fresh = await serve();
  };
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    stop,
    restart,
    /** Back at the same address after `stop`, as a service started again is. */
    async listenAgain() {
      await restart();
      await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
    },
  };
}

/** A server that answers every request with `status` and `body`, as a service whose computer has stopped. */
async function answering(t: test.TestContext, status: number, body: string) {
  const server = createServer((_, response) => void response.writeHead(status).end(body));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
}

/**
 * A connection joined to `hub` as an Actor of its own, kept up, and an Actor bound to its `tools`,
 * counting the `changed` it hears.
 */
async function joined(
  t: test.TestContext,
  hub: TestHub,
  options: {
    url: string;
    token?: string;
    timing?: Timing;
    groups?: Groups;
    where?: () => string | undefined;
  },
) {
  const warned: string[] = [];
  const log = { info() {}, warn: (message: string) => void warned.push(message), error() {} };
  const served = await hub.createActor({ name: `Server ${randomUUID()}` });
  const connection = new Connection({ ...options, log });
  t.after(() => connection.end());
  await connection.join({ hubUrl: hub.url, ...served });
  connection.run();
  const user = await hub.createActor({
    name: `User ${randomUUID()}`,
    bindings: [{ slot: "tools", provider: served.actorId, export: "tools" }],
  });
  const heard = { changed: 0 };
  const client = await connect({
    hubUrl: hub.url,
    ...user,
    slots: { tools },
    start(ctx) {
      ctx.slots.tools.on("changed", () => {
        heard.changed += 1;
      });
    },
  });
  t.after(() => client.close());
  await until(() => client.slots.tools.bound);
  return { connection, actorId: served.actorId, call: client.slots.tools.call, heard, warned };
}

test("a server at an address shows on the Hub as tools@1, and its tools run", async (t) => {
  const hub = await startHub(t);
  const token = randomUUID();
  const server = await httpServer(t, token);
  const { connection, actorId, call } = await joined(t, hub, { url: server.url, token });
  const { exports } = await hub.person.slots.exports.call.list({ actor: actorId });
  assert.deepEqual(
    exports.map((one) => [one.export, one.interface]),
    [["tools", "tools@1"]],
  );
  await until(() => connection.status().state === "connected");
  assert.deepEqual(
    connection.status().tools.map((tool) => tool.name),
    [
      "ping",
      "echo",
      "refuse",
      "grow",
      "look",
      "pair",
      "wide",
      "kinds",
      "structured",
      "long",
      "meta",
      "stopped",
    ],
  );
  const echo = (await call.list({})).tools.find((tool) => tool.name === "echo");
  assert.equal(echo?.description, "Says it back.");
  assert.equal(echo?.inputSchema.type, "object");
  assert.deepEqual(await call.call({ name: "echo", arguments: { text: "hi" } }), { output: "hi" });
  // A tool that failed answers, for the model to read; a tool that isn't there is refused.
  assert.deepEqual(await call.call({ name: "refuse", arguments: {} }), {
    output: "It can't be done.",
    failed: true,
  });
  await assert.rejects(call.call({ name: "nothing", arguments: {} }), refused("unknown"));
  assert.equal((await call.call({ name: "echo", arguments: { text: 1 } })).failed, true);
  // A picture comes as one, as many as a message carries; one over the cap, past that many, or
  // of a kind a model can't read, as a line before the text; an empty one, not at all.
  assert.deepEqual(await call.call({ name: "look", arguments: {} }), {
    output: [
      "(A picture, left out: too large.)",
      "(A picture, left out: too many.)",
      "(A picture, left out: image/tiff isn't one a model reads.)",
      "A screen.",
    ].join("\n"),
    images: Array.from({ length: 8 }, () => ({ mediaType: "image/png", data: "iVBORw0KGgo=" })),
  });
  // Together they stay within one picture's cap, and within what the words leave of the frame.
  const pair = await call.call({ name: "pair", arguments: {} });
  assert.deepEqual(
    [pair.output, pair.images?.map(({ data }) => data[0])],
    ["(A picture, left out: too large.)", ["B"]],
  );
  const wide = await call.call({ name: "wide", arguments: {} });
  assert.deepEqual(
    [wide.output.slice(0, 33), wide.images],
    ["(A picture, left out: too large.)", undefined],
  );
});

test("a result's other blocks are said by name, structured content alone is its JSON, and a long one is cut", async (t) => {
  const hub = await startHub(t);
  const server = await httpServer(t, "the-token");
  const { connection, call } = await joined(t, hub, { url: server.url, token: "the-token" });
  await until(() => connection.status().state === "connected");
  assert.deepEqual(await call.call({ name: "kinds", arguments: {} }), {
    output: [
      "Words.",
      "A resource's text.",
      "[resource file:///blob]",
      "[resource file:///linked]",
      "[audio]",
    ].join("\n"),
  });
  assert.deepEqual(await call.call({ name: "structured", arguments: {} }), {
    output: JSON.stringify({ answer: 42 }),
  });
  const { output } = await call.call({ name: "long", arguments: {} });
  assert.equal(output.length <= 200_000, true);
  assert.match(output, /… \[cut: 250000 characters\]$/);
});

test("changed fires when the server's tools change, and when it goes and comes back", async (t) => {
  const hub = await startHub(t);
  const token = randomUUID();
  const server = await httpServer(t, token);
  // The first retry is put off, so the time the server is away can be looked at.
  const { connection, call, heard } = await joined(t, hub, {
    url: server.url,
    token,
    timing: { pingEveryMs: 100, firstDelayMs: 3_000 },
  });
  await until(() => connection.status().state === "connected");
  assert.equal(heard.changed, 0);
  await call.call({ name: "grow", arguments: {} });
  await until(() => heard.changed === 1);
  assert.ok((await call.list({})).tools.some((tool) => tool.name === "grown"));
  // The server goes: its tools are gone and calls say so, until it is had back.
  server.stop();
  await until(() => heard.changed === 2);
  assert.equal(connection.status().state, "down");
  assert.deepEqual(connection.status().tools, []);
  await assert.rejects(call.list({}), refused("not_connected"));
  await assert.rejects(
    call.call({ name: "echo", arguments: { text: "x" } }),
    refused("not_connected"),
  );
  await server.listenAgain();
  await until(() => heard.changed === 3);
  assert.deepEqual(await call.call({ name: "echo", arguments: { text: "back" } }), {
    output: "back",
  });
});

test("a connection whose server forgot its session, as after starting again, is made again at the call that finds it", async (t) => {
  const hub = await startHub(t);
  const token = randomUUID();
  const server = await httpServer(t, token);
  // Its next ping is far off: only the call can find it.
  const timing = { pingEveryMs: 60_000, firstDelayMs: 50 };
  const { connection, call } = await joined(t, hub, { url: server.url, token, timing });
  await until(() => connection.status().state === "connected");
  assert.deepEqual(await call.call({ name: "ping", arguments: { n: 1 } }), { output: "pong 1" });
  const madeAgain = (n: number) =>
    until(
      async () =>
        (await call.call({ name: "ping", arguments: { n } }).catch(() => undefined))?.output ===
        `pong ${n}`,
      5_000,
    );
  // Started again with no session yet: it says it isn't initialized.
  await server.restart();
  await assert.rejects(call.call({ name: "ping", arguments: { n: 2 } }), refused("not_connected"));
  await madeAgain(3);
  // Started again, and another client's session begun first: it says 404.
  await server.restart();
  const other = await joined(t, hub, { url: server.url, token, timing });
  await until(() => other.connection.status().state === "connected");
  await assert.rejects(call.call({ name: "ping", arguments: { n: 4 } }), refused("not_connected"));
  await madeAgain(5);
});

test("a connection sends its token, is seen to go when its server dies, and shows neither its token nor its query", async (t) => {
  const hub = await startHub(t);
  const token = randomUUID();
  const server = await httpServer(t, token);
  const { connection, call, heard } = await joined(t, hub, {
    url: `${server.url}?key=abc`,
    token,
    timing: { pingEveryMs: 100, firstDelayMs: 200 },
  });
  await until(() => connection.status().state === "connected");
  assert.deepEqual(await call.call({ name: "ping", arguments: { n: 1 } }), { output: "pong 1" });
  // Nothing tells a connection its server has gone: it asks, and notices.
  server.stop();
  await until(() => heard.changed === 1);
  await until(() => connection.status().state === "down");
  await assert.rejects(call.list({}), refused("not_connected"));
  const { detail } = connection.status();
  assert.ok(detail && !detail.includes("key=abc"), detail);
  // The wrong token never connects, and says why; a server that says the token back has it hidden.
  const wrong = await joined(t, hub, {
    url: (await httpServer(t, token)).url,
    token: "not-the-token",
    timing: { firstDelayMs: 100 },
  });
  await until(() => wrong.connection.status().state === "down");
  assert.doesNotMatch(wrong.connection.status().detail ?? "", /ended/);
  assert.equal(wrong.heard.changed, 0, "a connection that never came up changes nothing");
  const secret = `secret-${randomUUID()}`;
  const telling = await joined(t, hub, {
    url: await answering(t, 403, JSON.stringify({ message: `Not ${secret}.` })),
    token: secret,
    timing: { firstDelayMs: 100 },
  });
  await until(() => telling.connection.status().state === "down");
  assert.equal(telling.connection.status().detail, "Not [hidden].");
});

test("a connection down for its server being gone is tried again at once when told, and is told from one its server refuses", async (t) => {
  const server = await httpServer(t, "the-token");
  // A wait far longer than the test: only being told makes it try again in time.
  const timing = { firstDelayMs: 60_000, pingEveryMs: 100 };
  const connection = new Connection({ url: server.url, token: "the-token", log: quiet, timing });
  t.after(() => connection.end());
  connection.run();
  await until(() => connection.status().state === "connected");
  assert.equal(connection.unreached, false);
  // Its server goes: down, for not reaching it.
  server.stop();
  await until(() => connection.status().state === "down");
  assert.equal(connection.unreached, true);
  // Back, it is waiting a minute; told, it tries now.
  await server.listenAgain();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(connection.status().state, "down", "it waits until it is told");
  connection.retry();
  await until(() => connection.status().state === "connected", 5000);
  assert.equal(connection.unreached, false);
  // One its server refuses is down in the server's words, and isn't taken for one gone.
  const other = await httpServer(t, "another-token");
  const refusing = new Connection({ url: other.url, token: "the-token", log: quiet, timing });
  t.after(() => refusing.end());
  refusing.run();
  await until(() => refusing.status().state === "down");
  assert.equal(refusing.unreached, false);
});

test("a connection told to try again waits the first wait again after a try that fails, and finds its server where it is now", async (t) => {
  const server = await httpServer(t, "the-token");
  const connection = new Connection({
    url: server.url,
    token: "the-token",
    log: quiet,
    timing: { firstDelayMs: 200, pingEveryMs: 100 },
    where: () => server.url,
  });
  t.after(() => connection.end());
  connection.run();
  await until(() => connection.status().state === "connected");
  // Gone for long enough that its wait has grown to 6.4 s: 0.2, 0.4, 0.8, 1.6, 3.2, then 6.4, from
  // 6.2 s to 12.6 s; told at 9 s, in the middle of it.
  server.stop();
  await new Promise((resolve) => setTimeout(resolve, 9000));
  // Told while its server is still gone, the try fails, and its next wait is the first again,
  // 0.2 s; not twice the last, 12.8 s, which would put its next try past the 8 s waited for here.
  connection.retry();
  await new Promise((resolve) => setTimeout(resolve, 100));
  await server.listenAgain();
  await until(() => connection.status().state === "connected", 8000);
});

test("a connection still taken for connected, whose server moved, finds it where it is now when told, and one with nowhere to go sends nothing", async (t) => {
  const server = await httpServer(t, "the-token");
  let at: string | undefined = server.url;
  // Its own ping is a minute away: only being told can find its server gone.
  const connection = new Connection({
    url: server.url,
    token: "the-token",
    log: quiet,
    timing: { firstDelayMs: 60_000, pingEveryMs: 60_000 },
    where: () => at,
  });
  t.after(() => connection.end());
  const states: string[] = [];
  connection.onState(() => states.push(connection.status().state));
  connection.run();
  await until(() => connection.status().state === "connected");
  // Its server moves, as a service started again on another port does.
  const moved = await httpServer(t, "the-token");
  at = moved.url;
  server.stop();
  states.length = 0;
  assert.equal(connection.status().state, "connected", "nothing has noticed yet");
  connection.retry();
  // Asked, its server is gone; tried again at once, it is where it is now.
  await until(() => states.join(" ") === "down connected", 5000);
  // Gone, with nowhere it is now: nothing is tried, so its token goes to no other address.
  const asked: string[] = [];
  const listening = createServer((request, response) => {
    asked.push(String(request.headers.authorization));
    response.writeHead(500).end();
  });
  await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    listening.closeAllConnections();
    listening.close();
  });
  const nowhere = new Connection({
    url: `http://127.0.0.1:${(listening.address() as AddressInfo).port}/mcp`,
    token: "the-token",
    log: quiet,
    timing: { firstDelayMs: 50, pingEveryMs: 60_000 },
    where: () => undefined,
  });
  t.after(() => nowhere.end());
  nowhere.run();
  await until(() => nowhere.status().state === "down");
  assert.equal(nowhere.status().detail, "Its server isn't anywhere it can be reached now.");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(asked, []);
});

test("a connection a server refuses says the server's own words, and one it can't reach says so plainly", async (t) => {
  const downWith = async (url: string) => {
    const connection = new Connection({ url, log: quiet, timing: { firstDelayMs: 100 } });
    t.after(() => connection.end());
    connection.run();
    await until(() => connection.status().state === "down");
    return connection.status().detail;
  };
  assert.equal(
    await downWith(
      await answering(t, 409, JSON.stringify({ code: 409, message: "It has stopped." })),
    ),
    "It has stopped.",
  );
  // One whose words aren't JSON with a message is said as the transport says it, its words in it.
  assert.match((await downWith(await answering(t, 503, "Busy now"))) ?? "", /Busy now/);
  // An address where nothing listens: a port taken and let go again.
  const taken = createServer();
  await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve));
  const { port } = taken.address() as AddressInfo;
  await new Promise<void>((resolve) => taken.close(() => resolve()));
  assert.equal(await downWith(`http://127.0.0.1:${port}/mcp`), "The server can't be reached.");
});

test("a call's group goes to a server that names groups, and a group's stop is asked of it", async (t) => {
  const hub = await startHub(t);
  const server = await httpServer(t, "the-token");
  const meta = async (call: Awaited<ReturnType<typeof joined>>["call"], group?: string) =>
    JSON.parse(
      (await call.call({ name: "meta", arguments: {}, ...(group ? { group } : {}) })).output,
    ) as Record<string, unknown>;
  const stopped = async (call: Awaited<ReturnType<typeof joined>>["call"]) =>
    JSON.parse((await call.call({ name: "stopped", arguments: {} })).output) as string[];

  const grouped = await joined(t, hub, { url: server.url, token: "the-token", groups: GROUPS });
  await until(() => grouped.connection.status().state === "connected");
  assert.equal((await meta(grouped.call, "turn-1"))["test/group"], "turn-1");
  assert.equal((await meta(grouped.call))["test/group"], undefined);
  assert.deepEqual(await grouped.call.stop({ group: "turn-1" }), {});
  assert.deepEqual(await stopped(grouped.call), ["turn-1"]);
  // A stop that fails is said in the log; the connection is as it was.
  assert.deepEqual(await grouped.call.stop({ group: "fails" }), {});
  assert.equal(
    grouped.warned.filter((line) => line.startsWith("A group's stop wasn't taken")).length,
    1,
  );
  // With no names for groups, no group is passed on, and a stop asks nothing.
  const plain = await joined(t, hub, { url: server.url, token: "the-token" });
  await until(() => plain.connection.status().state === "connected");
  assert.equal((await meta(plain.call, "turn-2"))["test/group"], undefined);
  assert.deepEqual(await plain.call.stop({ group: "turn-2" }), {});
  assert.deepEqual(await stopped(plain.call), ["turn-1"]);
});

test("an address will do over http or https with no user in it, and a token goes only over https or to this machine", () => {
  assert.equal(addressWhy("https://x.example/mcp", true), undefined);
  assert.equal(addressWhy("http://127.0.0.1:9/mcp", true), undefined);
  assert.equal(addressWhy("http://x.example/mcp", false), undefined);
  assert.equal(
    addressWhy("http://x.example/mcp", true),
    "A token is sent only over https, or to this machine.",
  );
  assert.match(addressWhy("ftp://x.example/", false) ?? "", /^url: /);
  assert.match(
    addressWhy("https://u:p@x.example/", false) ?? "",
    /can't hold a user or a password/,
  );
  assert.match(addressWhy(undefined, false) ?? "", /^url: /);
});
