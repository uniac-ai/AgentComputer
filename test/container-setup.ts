// What the two files of the containers' tests share: the service each test runs, with a folder of
// its own, which the test stops at its end with the computers it made, and Docker, asked.
import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

export type Sdk = typeof import("@agentorg/computer-sdk");
export const here = dirname(fileURLToPath(import.meta.url));
export const dist = join(here, "..", "..", "dist");
export const CLI = join(dist, "agentcomputer.js");
export const IMAGE = process.env.AGENTCOMPUTER_TEST_IMAGE;
export const run = promisify(execFile);
export const options = { skip: !IMAGE, timeout: 180_000 };

export const environment = () => ({
  PATH: process.env.PATH ?? "",
  HOME: process.env.HOME ?? "",
  ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
});

export async function until(check: () => Promise<boolean>, what: string, ms = 30_000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    assert.ok(Date.now() < deadline, `Waited too long for ${what}.`);
    await new Promise((done) => setTimeout(done, 200));
  }
}

export async function setup(t: test.TestContext, extra: string[] = []) {
  const root = realpathSync(
    mkdtempSync(join(process.env.AGENTCOMPUTER_TEST_ROOT ?? tmpdir(), "ac-")),
  );
  const data = join(root, "data");
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  let child: ChildProcess;
  let url = "";
  const start = async (env: Record<string, string> = {}, image = IMAGE as string) => {
    child = spawn(
      process.execPath,
      [
        CLI,
        "serve",
        "--listen",
        "127.0.0.1:0",
        "--data",
        data,
        "--image",
        image,
        "--screen-driver",
        "/nonexistent/cua-driver",
        ...extra,
      ],
      { env: { ...environment(), ...env }, stdio: ["ignore", "pipe", "inherit"] },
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
  const { Computer } = (await import(pathToFileURL(join(dist, "sdk.js")).href)) as Sdk;
  const apiKey = readFileSync(join(data, "control-token"), "utf8").trim();
  const to = () => ({ apiUrl: url, apiKey });
  const clients: Client[] = [];
  t.after(async () => {
    for (const client of clients) await client.close().catch(() => {});
    for (const computer of await Computer.list(to()).catch(() => []))
      await Computer.kill(computer.computerID, to()).catch(() => {});
    await stop();
    rmSync(root, { recursive: true, force: true });
  });
  const mcp = async (endpoint: string, token: string) => {
    const client = new Client({ name: "by-hand", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(endpoint), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    clients.push(client);
    return client;
  };
  /** Stop it, do what is given to do while it is stopped, and start it again. */
  const restart = async (
    env?: Record<string, string>,
    image?: string,
    between: () => Promise<unknown> = async () => {},
  ) => {
    await stop();
    await between();
    await start(env, image);
    // What it brings back starts after it is up: wait until none is starting.
    await until(
      async () => (await Computer.list(to())).every((computer) => computer.state !== "starting"),
      "the computers brought back",
      120_000,
    );
  };
  return { Computer, to, root, data, workspace, mcp, restart, control: apiKey };
}

export const docker = async (...args: string[]) => (await run("docker", args)).stdout.trim();
export const running = async (id: string) =>
  (await docker("inspect", "--format", "{{.State.Running}}", `agentcomputer-${id}`)) === "true";
