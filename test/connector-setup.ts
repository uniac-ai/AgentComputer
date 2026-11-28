import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type test from "node:test";
import { fileURLToPath } from "node:url";
import { startComputerProvider } from "@agentorg/computer-connector";
import { Refused } from "@agentorg/sdk";
import { connect } from "@agentorg/sdk/client";
import { capability, capabilityProvider, tools, unitProvider } from "@agentorg/sdk/interfaces";
import type WebSocket from "ws";
import { WebSocketServer } from "ws";
import { startHub } from "./hub.ts";

export const refused = (code: string) => (error: unknown) =>
  error instanceof Refused && error.code === code;
export const until = async (condition: () => boolean | Promise<boolean>, ms = 30_000) => {
  for (let waited = 0; !(await condition()); waited += 20) {
    if (waited > ms) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
export const SERVICE = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "dist",
  "agentcomputer.js",
);
/** The browser Playwright installed for the tests: the one CI names, or the one found. */
export function headlessShell(): string {
  if (process.env.AGENTCOMPUTER_BROWSER_PATH) return process.env.AGENTCOMPUTER_BROWSER_PATH;
  const root =
    process.env.PLAYWRIGHT_BROWSERS_PATH ??
    (process.platform === "darwin"
      ? join(homedir(), "Library", "Caches", "ms-playwright")
      : join(homedir(), ".cache", "ms-playwright"));
  // With no browsers installed at all, there is no such folder to read.
  const installed = existsSync(root) ? readdirSync(root) : [];
  for (const entry of installed.filter((one) => one.startsWith("chromium_headless_shell")))
    for (const inner of readdirSync(join(root, entry), { withFileTypes: true }))
      if (inner.isDirectory())
        for (const file of ["chrome-headless-shell", "headless_shell"])
          if (existsSync(join(root, entry, inner.name, file)))
            return join(root, entry, inner.name, file);
  throw new Error(
    `No headless shell under ${root}: run npx playwright install --only-shell chromium`,
  );
}

/** The computer image a container is made from, where the tests are given one. */
export const IMAGE = process.env.AGENTCOMPUTER_TEST_IMAGE;

/**
 * A stand-in for a service, which makes computers on paper: it answers what the connector asks as
 * AgentComputer would, and keeps each request with the token it came with. Its computers' tools
 * can't be reached.
 */
export async function standIn(
  t: test.TestContext,
  records: Record<string, Record<string, unknown>> = {},
  /**
   * `mcp`: each computer's endpoints answer as an MCP server with no tools, whatever its state, as
   * one whose connection hasn't found it down yet does. `startMs`: how long a start takes.
   */
  { mcp = false, startMs = 0 } = {},
) {
  const token = "the-service-token";
  const asked: {
    method: string;
    path: string;
    at: number;
    token?: string;
    body?: Record<string, unknown>;
  }[] = [];
  const computers = new Map<string, Record<string, unknown>>(Object.entries(records));
  /** The version it says it is, and its machine's name if it says one, which a test may change. */
  const info: { version: string; machine?: string } = { version: "0.0.29" };
  /** What it says of this computer, which a test may change: each part ready, or why not. */
  const thisComputer = {
    ready: true,
    capabilities: [] as { capability: string; ready: boolean; reason?: string }[],
    browsers: [] as { kind: string; ready: boolean; reason?: string }[],
  };
  /** The person's switches, and what each part needs, as its setup says them: a test may set them. */
  const setup: { capability: string; on: boolean; needs?: { need: string; state: string }[] }[] =
    [];
  // Its address as it listens: a request that comes as it closes is still answered.
  let base = "";
  const server = createServer(async (request, response) => {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const path = new URL(request.url ?? "/", "http://here").pathname;
    const given = request.headers.authorization?.replace(/^Bearer /, "");
    asked.push({
      method: request.method ?? "",
      path,
      at: Date.now(),
      ...(given ? { token: given } : {}),
      ...(raw ? { body: JSON.parse(raw) } : {}),
    });
    const send = (status: number, value?: unknown) => {
      response.statusCode = status;
      response.setHeader("content-type", "application/json");
      response.end(value === undefined ? undefined : JSON.stringify(value));
    };
    const endpoint = /^\/v1\/computers\/[^/]+\/(mcp|browser|screen)$/.test(path);
    if (mcp && endpoint && given === "its-own-token") {
      if (request.method !== "POST") return send(405);
      const message = JSON.parse(raw) as {
        id?: number;
        method: string;
        params?: { protocolVersion?: string };
      };
      if (message.id === undefined) {
        response.statusCode = 202;
        return response.end();
      }
      const result =
        message.method === "initialize"
          ? {
              protocolVersion: message.params?.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "stand-in", version: "0.0.0" },
            }
          : message.method === "tools/list"
            ? { tools: [{ name: "echo", inputSchema: { type: "object" } }] }
            : message.method === "tools/call"
              ? { content: [{ type: "text", text: "echoed" }] }
              : {};
      return send(200, { jsonrpc: "2.0", id: message.id, result });
    }
    if (given !== token)
      return send(401, { code: 401, message: "That isn't this service's token." });
    if (request.method === "GET" && path === "/v1/setup")
      return send(200, {
        capabilities: setup.map((one) => ({ ...one, ready: one.on, needs: one.needs ?? [] })),
      });
    if (request.method === "GET" && path === "/v1/info")
      return send(200, {
        version: info.version,
        ...(info.machine ? { machine: info.machine } : {}),
        thisComputer,
        made: [{ isolation: "container", ready: true, capabilities: [], browsers: [] }],
      });
    if (request.method === "POST" && path === "/v1/computers") {
      const asks = JSON.parse(raw) as Record<string, unknown>;
      // A copy as the service takes one: of a folder that is there, with no workspace or files.
      const from = asks.copyFrom;
      if (
        typeof from === "string" &&
        (asks.workspace !== undefined ||
          asks.access === "none" ||
          !statSync(from, { throwIfNoEntry: false })?.isDirectory())
      )
        return send(400, { code: 400, message: `That copy can't be made from ${from}.` });
      const id = `paper${computers.size + 1}`;
      const made = {
        computerID: id,
        name: asks.name,
        state: "running",
        access: asks.access,
        isolation: asks.isolation ?? "container",
        attached: false,
        browser: asks.browser ?? false,
        workspace:
          asks.workspace ?? (asks.access === "none" ? null : `/service/computers/${id}/workspace`),
        metadata: asks.metadata ?? {},
        surfaces: [],
        endpoints: {
          computer: `${base}/v1/computers/${id}/mcp`,
          ...(asks.browser ? { browser: `${base}/v1/computers/${id}/browser` } : {}),
        },
      };
      computers.set(id, made);
      return send(201, { ...made, accessToken: "its-own-token" });
    }
    if (request.method === "POST" && path === "/v1/computers/attach") {
      const asks = JSON.parse(raw) as Record<string, unknown>;
      const id = `paper${computers.size + 1}`;
      const made = {
        computerID: id,
        name: asks.name,
        state: "running",
        access: asks.access,
        isolation: "none",
        attached: true,
        browser: asks.browser ?? false,
        screen: asks.screen ?? false,
        workspace: asks.workspace,
        metadata: asks.metadata ?? {},
        surfaces: [],
        endpoints: {
          computer: asks.access === "none" ? null : `${base}/v1/computers/${id}/mcp`,
          browser: asks.browser ? `${base}/v1/computers/${id}/browser` : null,
          screen: asks.screen ? `${base}/v1/computers/${id}/screen` : null,
        },
      };
      computers.set(id, made);
      return send(201, { ...made, accessToken: "its-own-token" });
    }
    const [, id, more] = path.match(/^\/v1\/computers\/([^/]+)(\/live|\/stop|\/start)?$/) ?? [];
    const found = id ? computers.get(id) : undefined;
    if (!found || !id) return send(404, { code: 404, message: "There's no computer by that id." });
    if (more === "/stop" && request.method === "POST") {
      found.state = "stopped";
      return send(200, found);
    }
    // It fails as many starts as `failStarts` says, as when Docker isn't answering, and is left
    // stopped.
    if (more === "/start" && request.method === "POST") {
      await new Promise((resolve) => setTimeout(resolve, startMs));
      const failing = Number(found.failStarts ?? 0);
      found.failStarts = Math.max(failing - 1, 0);
      found.state = failing > 0 ? "stopped" : "running";
      return failing > 0
        ? send(409, { code: 409, message: "A container needs Docker, which isn't answering." })
        : send(200, found);
    }
    if (more === "/live" && request.method === "POST")
      return send(201, {
        url: `${base.replace("http", "ws")}/v1/live/once`,
        protocol: "terminal@1",
        surface: "terminal",
        mode: "watch",
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
    // What of it can be opened live is there while it runs.
    if (request.method === "GET")
      return send(200, { ...found, surfaces: found.state === "running" ? found.surfaces : [] });
    if (request.method === "DELETE") {
      computers.delete(id);
      return send(204);
    }
    send(405, { code: 405, message: "Not here." });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // The connection a core holds open, by the name it gives, with the service's own token only.
  const held: { name: string | null; socket: WebSocket }[] = [];
  const sockets = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    const url = new URL(request.url ?? "/", "http://here");
    if (url.pathname !== "/v1/connection" || request.headers.authorization !== `Bearer ${token}`)
      return void socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
    sockets.handleUpgrade(request, socket, head, (ws) =>
      held.push({ name: url.searchParams.get("name"), socket: ws }),
    );
  });
  t.after(() => {
    for (const { socket } of held) socket.terminate();
    sockets.close();
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address() as AddressInfo;
  return {
    apiUrl: base,
    apiKey: token,
    asked,
    computers,
    held,
    info,
    thisComputer,
    setup,
    /** Gone, as a service stopped is: nothing answers at its address. */
    stop() {
      for (const { socket } of held.splice(0)) socket.terminate();
      server.closeAllConnections();
      server.close();
    },
    /**
     * Back at the same address, as a service started again is; or, `elsewhere`, on another port,
     * as the AgentOrg app starts its service again. Its address, then.
     */
    listenAgain: async (elsewhere = false) => {
      await new Promise<void>((resolve) =>
        server.listen(elsewhere ? 0 : port, "127.0.0.1", resolve),
      );
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      return base;
    },
  };
}

export interface Service {
  data: string;
  apiUrl: string;
  apiKey: string;
  stop(): Promise<void>;
}
/** A real service, as the person would start it, stopped by the process this made. */
export async function startService(data: string): Promise<Service> {
  const child: ChildProcess = spawn(
    process.execPath,
    [
      SERVICE,
      "serve",
      "--listen",
      "127.0.0.1:0",
      "--data",
      data,
      "--browser-path",
      headlessShell(),
      ...(IMAGE ? ["--image", IMAGE] : []),
    ],
    { stdio: "ignore" },
  );
  const stop = async () => {
    if (child.exitCode !== null) return;
    child.kill("SIGTERM");
    await once(child, "exit");
  };
  const record = join(data, "server.json");
  try {
    await until(() => existsSync(record));
    const { url } = JSON.parse(readFileSync(record, "utf8")) as { url: string };
    return {
      data,
      apiUrl: url,
      apiKey: readFileSync(join(data, "control-token"), "utf8").trim(),
      stop,
    };
  } catch (error) {
    // A service that never says where it is goes too.
    await stop();
    throw error;
  }
}

export async function setup(
  t: test.TestContext,
  {
    service = true,
    webUrl = "",
    path = "",
    mendFirstMs = 200,
    mac = false,
    // A connection's first wait before it tries again, and how often it asks its server.
    firstDelayMs = 50,
    pingEveryMs = 200,
    // A provider that makes is there, so the form asks which computer, as these tests were
    // written for; without it, the form states this computer.
    makes = true,
    // How long a service has to answer. Long: the real one runs other programs, Docker among
    // them, each time it says what it offers, and on a busy machine it answers later than the
    // two seconds it has by default, which is no part of what these tests are about.
    answersMs = 20_000,
  } = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentorg-computer-")));
  // Where AgentOrg Mac keeps its record, for a test that has it; none looked for otherwise.
  const macRecord = join(root, "AgentOrg Mac");
  const dir = join(root, "provider");
  const data = join(root, "service");
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  writeFileSync(join(workspace, "seen.txt"), "the person's file\n");
  const leaving: (() => void | Promise<void>)[] = [];
  /** What the connector logs as an error, as the app's log keeps it. */
  const logged: string[] = [];
  const hub = await startHub(t);
  const server = { url: hub.url };
  t.after(async () => {
    for (const leave of leaving.reverse()) await leave();
    // A service the connector started in this test's folder, if one is still recorded there.
    try {
      process.kill(JSON.parse(readFileSync(join(data, "server.json"), "utf8")).pid);
    } catch {}
    rmSync(root, { recursive: true, force: true });
  });
  const running = service ? await startService(data) : undefined;
  if (running) leaving.push(() => running.stop());
  const made = await hub.createActor({
    name: "Computers",
    bindings: [{ slot: "actors", provider: "hub", export: "actors" }],
  });
  const start = (on = makes) =>
    startComputerProvider({
      hubUrl: server.url,
      actorId: made.actorId,
      credential: made.credential as string,
      dir,
      dataFolder: data,
      agentsFolder: join(root, "Agents"),
      // No `agentcomputer` to start unless a test gives one.
      path,
      ...(webUrl ? { webUrl } : {}),
      timing: { firstDelayMs, pingEveryMs },
      mendFirstMs,
      answersMs,
      macRecord: mac ? macRecord : null,
      makes: on,
      log: { info() {}, warn() {}, error: (line: string) => void logged.push(line) },
    });
  const provider = { current: await start() };
  leaving.push(() => provider.current.close());
  const asks = await hub.createActor({
    name: "Management stand-in",
    bindings: [
      { slot: "units", provider: made.actorId, export: "provider" },
      { slot: "capabilities", provider: made.actorId, export: "capabilities" },
    ],
  });
  const caller = await connect({
    hubUrl: server.url,
    actorId: asks.actorId,
    credential: asks.credential as string,
    slots: { units: unitProvider, capabilities: capabilityProvider },
  });
  leaving.push(() => caller.close());
  await until(() => caller.slots.units.bound && caller.slots.capabilities.bound);
  const units = caller.slots.units.call;
  const capabilities = caller.slots.capabilities.call;
  const apply = (values: Record<string, unknown>, secrets: Record<string, string> = {}) =>
    units.apply({
      unit: "computer",
      values: values as never,
      secrets,
      needs: {},
      agent: "act_agent",
      name: "Scout's computer",
    });
  /** This computer, attached, with its work in the test's folder. */
  const local = (access: string, more: object = {}) => ({
    kind: "this",
    access,
    workspace,
    ...more,
  });
  /** What management does next: expose the connection, here to a stand-in agent. */
  const asAgent = async (connection: string) => {
    const agent = await hub.createActor({
      name: "Agent",
      bindings: [{ slot: "computer", provider: connection, export: "tools" }],
    });
    const client = await connect({
      hubUrl: server.url,
      actorId: agent.actorId,
      credential: agent.credential as string,
      slots: { computer: tools },
    });
    leaving.push(() => client.close());
    await until(() => client.slots.computer.bound);
    return client.slots.computer.call;
  };
  const connected = (instance: string) =>
    until(async () => (await units.status({ instance })).state === "connected");
  /** What management does for the person: a slot of theirs to the Actor that is the computer. */
  const asPerson = async (actor: string) => {
    const person = await hub.createActor({
      name: "Person stand-in",
      bindings: [{ slot: "held", provider: actor, export: "capability" }],
    });
    const client = await connect({
      hubUrl: server.url,
      actorId: person.actorId,
      credential: person.credential as string,
      slots: { held: capability },
    });
    leaving.push(() => client.close());
    await until(() => client.slots.held.bound);
    return client.slots.held;
  };
  /** Closed and started again, as at the app's next start: `makes` as it is then. */
  const restart = async (now = makes) => {
    await provider.current.close();
    provider.current = await start(now);
  };
  return {
    hub,
    units,
    capabilities,
    apply,
    local,
    asAgent,
    asPerson,
    connected,
    provider,
    restart,
    workspace,
    dir,
    running,
    root,
    data,
    macRecord,
    logged,
  };
}

export const form = (unit: { form: { id: string }[] } | undefined, id: string) =>
  unit?.form.find((field) => field.id === id) as
    | {
        id: string;
        value: string;
        default?: unknown;
        required?: true;
        visible?: { field: string; in: unknown[] };
        options?: {
          value: string;
          description?: string;
          unavailable?: string;
          adds?: { skills: { name: string }[] };
        }[];
      }
    | undefined;

/** An `agentcomputer` on the path that only says it was run, and AgentComputer's record. */
export function onPathThatSays(t: test.TestContext) {
  const bin = realpathSync(mkdtempSync(join(tmpdir(), "agentorg-bin-")));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, "agentcomputer"), `#!/bin/sh\ntouch "${join(bin, "ran")}"\nexit 1\n`, {
    mode: 0o755,
  });
  return { bin, ran: () => existsSync(join(bin, "ran")) };
}
/** A service's record in `folder`, as a running one writes it, for a stand-in. */
export function recordIn(
  t: test.TestContext,
  folder: string,
  service: { apiUrl: string; apiKey: string },
) {
  const alive = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"]);
  t.after(() => alive.kill());
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "server.json"),
    JSON.stringify({ url: service.apiUrl, pid: alive.pid }),
  );
  writeFileSync(join(folder, "control-token"), service.apiKey);
  return alive;
}
