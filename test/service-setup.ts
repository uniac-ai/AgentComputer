// What the two files of the service's tests share: the service each test runs, with a folder of
// its own, which the test stops at its end, and a hand-run MCP client's first request.
import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

export const here = dirname(fileURLToPath(import.meta.url));
export const CLI = join(here, "..", "..", "dist", "agentcomputer.js");
export const realBrowser = process.env.AGENTCOMPUTER_BROWSER_PATH;
/** The headless shell, never the Chrome installed on this machine. */
export const BROWSER_ARGS = realBrowser
  ? ["--browser-name", "chromium", "--browser-path", realBrowser]
  : [];
export const withBrowser = { skip: !realBrowser && "needs AGENTCOMPUTER_BROWSER_PATH" };
export const run = promisify(execFile);

export interface Created {
  computerID: string;
  state: string;
  isolation: string;
  attached: boolean;
  version: string | null;
  accessToken: string;
  workspace: string | null;
  endpoints: { computer: string | null; browser: string | null };
}

export async function setup(
  t: test.TestContext,
  extra: string[] = BROWSER_ARGS,
  env: Record<string, string> = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentcomputer-")));
  const data = join(root, "data");
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  let child: ChildProcess;
  let url = "";
  const start = async () => {
    child = spawn(
      process.execPath,
      [
        CLI,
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
        env: { PATH: process.env.PATH ?? "", HOME: root, SHELL: "/bin/bash", ...env },
        stdio: ["ignore", "pipe", "inherit"],
      },
    );
    url = await new Promise<string>((done, failed) => {
      child.once("exit", (code) => failed(new Error(`The service exited ${code}.`)));
      createInterface({ input: child.stdout as NodeJS.ReadableStream }).on("line", (line) => {
        const found = /^AgentComputer on (\S+),/.exec(line);
        if (found) done(found[1] as string);
      });
    });
  };
  const stop = async () => {
    child.removeAllListeners("exit");
    const gone = once(child, "exit");
    child.kill("SIGTERM");
    await gone;
  };
  await start();
  const clients: Client[] = [];
  t.after(async () => {
    for (const client of clients) await client.close().catch(() => {});
    await stop();
    rmSync(root, { recursive: true, force: true });
  });
  const cli = async (...args: string[]) =>
    (await run(process.execPath, [CLI, ...args, "--data", data])).stdout;
  const create = async (...args: string[]) => JSON.parse(await cli("create", ...args)) as Created;
  const attach = async (...args: string[]) => JSON.parse(await cli("attach", ...args)) as Created;
  const control = readFileSync(join(data, "control-token"), "utf8").trim();
  const api = (path: string, init: RequestInit = {}, token = control) =>
    fetch(`${url}/v1/computers${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    });
  const mcp = async (endpoint: string, token: string) => {
    const client = new Client({ name: "by-hand", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(endpoint), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    clients.push(client);
    const names = async () => (await client.listTools()).tools.map((tool) => tool.name).sort();
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const { content, isError } = (await client.callTool({ name, arguments: args })) as {
        content: { type: string; text?: string; mimeType?: string; data?: string }[];
        isError?: boolean;
      };
      return {
        text: content.map((b) => b.text ?? "").join(""),
        isError: !!isError,
        images: content.filter((b) => b.type === "image"),
      };
    };
    return { names, call, client };
  };
  /** Stop it and start it again, doing this to its data folder in between. */
  const restart = async (between: () => void = () => {}) => {
    await stop();
    between();
    await start();
    // What it brings back starts after it is up: wait until none is starting.
    const deadline = Date.now() + 60_000;
    while (
      ((await (await api("")).json()) as { state: string }[]).some(
        (computer) => computer.state === "starting",
      )
    ) {
      assert.ok(Date.now() < deadline, "Waited too long for the computers brought back.");
      await new Promise((done) => setTimeout(done, 100));
    }
  };
  return {
    root,
    data,
    workspace,
    cli,
    create,
    attach,
    control,
    api,
    mcp,
    restart,
    url: () => url,
  };
}

export const initialize = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "x", version: "1" },
  },
});
export const raw = (endpoint: string, token: string) =>
  fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: initialize,
  });
