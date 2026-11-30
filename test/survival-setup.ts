// What the two files of the survival tests share: the service each test runs, with a folder of its
// own, which the test stops at its end with the computers it made, and the kinds with a browser.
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
import { CONTAINER, type Kind } from "./kinds.ts";

export type Sdk = typeof import("@agentorg/computer-sdk");
export const here = dirname(fileURLToPath(import.meta.url));
export const dist = join(here, "..", "..", "dist");
export const CLI = join(dist, "agentcomputer.js");
export const BROWSER = process.env.AGENTCOMPUTER_BROWSER_PATH;
export const KINDS: [Kind, string[] | undefined][] = [
  ["this", BROWSER ? ["--browser-name", "chromium", "--browser-path", BROWSER] : undefined],
  ["container", CONTAINER],
];
/** Longer than a failure on the socket to a server that has just gone takes to surface. */
export const SETTLE_MS = 2500;
export const settle = () => new Promise((done) => setTimeout(done, SETTLE_MS));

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
      env: {
        PATH: process.env.PATH ?? "",
        HOME: root,
        SHELL: "/bin/bash",
        ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let exited: number | string | null | undefined;
  let stderr = "";
  (child.stderr as NodeJS.ReadableStream).on("data", (chunk) => {
    stderr += String(chunk);
  });
  const url = await new Promise<string>((done, failed) => {
    child.once("exit", (code) => failed(new Error(`The service exited ${code}: ${stderr}`)));
    createInterface({ input: child.stdout as NodeJS.ReadableStream }).on("line", (line) => {
      const found = /^AgentComputer on (\S+),/.exec(line);
      if (found) done(found[1] as string);
    });
  });
  child.removeAllListeners("exit");
  child.once("exit", (code, signal) => {
    exited = code ?? signal;
  });
  const { Computer } = (await import(pathToFileURL(join(dist, "sdk.js")).href)) as Sdk;
  const to = { apiUrl: url, apiKey: readFileSync(join(data, "control-token"), "utf8").trim() };
  const clients: Client[] = [];
  t.after(async () => {
    for (const client of clients) await client.close().catch(() => {});
    if (exited === undefined) {
      for (const computer of await Computer.list(to).catch(() => []))
        await Computer.kill(computer.computerID, to).catch(() => {});
      const gone = once(child, "exit");
      child.kill("SIGTERM");
      await gone;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const connect = async (endpoint: string, token: string) => {
    const client = new Client({ name: "by-hand", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(endpoint), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    await client.listTools();
    clients.push(client);
    return client;
  };
  /** The service is up, and the computer that was left alone still works. */
  const survived = async (other: Awaited<ReturnType<Sdk["Computer"]["create"]>>) => {
    await settle();
    assert.equal(exited, undefined, `The service ended: ${stderr}`);
    assert.ok((await Computer.serviceInfo(to)).version);
    assert.equal(await other.isRunning(), true);
    assert.deepEqual(await other.files.list(), []);
  };
  return { Computer, to, workspace, connect, survived };
}
