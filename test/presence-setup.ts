// What the two files of presence's tests share: the service each test runs, with a folder of its
// own, which the test stops at its end, and the kinds with a browser.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import WebSocket from "ws";
import { CONTAINER, type Kind } from "./kinds.ts";

export type Sdk = typeof import("@agentorg/computer-sdk");
export type Acting = import("@agentorg/computer-contract/schema").components["schemas"]["Acting"];
export const dist = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "dist");

export const BROWSER = process.env.AGENTCOMPUTER_BROWSER_PATH;
/** With a browser: this computer's the headless shell, never the Chrome installed here. */
export const WITH_BROWSER: [Kind, string[] | undefined][] = [
  ["this", BROWSER ? ["--browser-name", "chromium", "--browser-path", BROWSER] : undefined],
  ["container", CONTAINER],
];

export async function setup(t: test.TestContext, extra: string[]) {
  const root = realpathSync(
    mkdtempSync(join(process.env.AGENTCOMPUTER_TEST_ROOT ?? tmpdir(), "ac-")),
  );
  const data = join(root, "data");
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const child: ChildProcess = spawn(
    process.execPath,
    [
      join(dist, "agentcomputer.js"),
      "serve",
      "--listen",
      "127.0.0.1:0",
      "--data",
      data,
      "--screen-driver",
      "/nonexistent/cua-driver",
      ...extra,
    ],
    {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: root,
        SHELL: "/bin/bash",
        ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
      },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const url = await new Promise<string>((done, failed) => {
    child.once("exit", (code) => failed(new Error(`The service exited ${code}.`)));
    createInterface({ input: child.stdout as NodeJS.ReadableStream }).on("line", (line) => {
      const found = /^AgentComputer on (\S+),/.exec(line);
      if (found) done(found[1] as string);
    });
  });
  child.removeAllListeners("exit");
  const { Computer } = (await import(pathToFileURL(join(dist, "sdk.js")).href)) as Sdk;
  const to = { apiUrl: url, apiKey: readFileSync(join(data, "control-token"), "utf8").trim() };
  const sockets: WebSocket[] = [];
  const clients: Client[] = [];
  t.after(async () => {
    for (const ws of sockets) ws.close();
    for (const client of clients) await client.close().catch(() => {});
    for (const computer of await Computer.list(to).catch(() => []))
      await Computer.kill(computer.computerID, to).catch(() => {});
    const gone = once(child, "exit");
    child.kill("SIGTERM");
    await gone;
    rmSync(root, { recursive: true, force: true });
  });
  /** A socket, and each JSON message it is sent, as it comes. */
  const open = async (target: string) => {
    const ws = new WebSocket(target);
    sockets.push(ws);
    const heard: Record<string, unknown>[] = [];
    ws.on("message", (data: Buffer, binary: boolean) => {
      if (!binary) heard.push(JSON.parse(data.toString()) as Record<string, unknown>);
    });
    await once(ws, "open");
    return { ws, heard };
  };
  /** The agent's own client, which gives each answer's texts. */
  const agent = async (endpoint: string, token: string) => {
    const client = new Client({ name: "agent", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(endpoint), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    clients.push(client);
    return async (name: string, args: Record<string, unknown> = {}) => {
      const { content } = (await client.callTool({ name, arguments: args })) as {
        content: { text?: string }[];
      };
      return content.map((one) => one.text ?? "");
    };
  };
  return { Computer, to, workspace, open, agent };
}

export async function until(check: () => boolean, what: string) {
  const deadline = Date.now() + 15_000;
  while (!check()) {
    assert.ok(Date.now() < deadline, `Waited too long for ${what}.`);
    await new Promise((done) => setTimeout(done, 25));
  }
}

/** Who, by what name, on what: an Acting without its time. */
export const shape = ({ who, name, capability, terminal }: Acting) => ({
  who,
  name,
  capability,
  terminal,
});
