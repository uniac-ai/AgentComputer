// What the two files of the screen's tests share: a stand-in for Cua Driver, the agent's tools
// over it, each stopped at its test's end, and a run inside the screen test image, which goes
// with its container.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Screen } from "@agentorg/computer-screen/screen";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

export const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const IMAGE = process.env.AGENTCOMPUTER_TEST_SCREEN_IMAGE;
export const run = promisify(execFile);

/** The agent's screen tools over a stand-in for the driver, on a lent machine or not. */
/**
 * The stand-in driver as a program, with `env` set for it, writing each call it is asked to
 * `record`, a file in a folder of the test's own unless given: and the calls since the last time.
 */
export function standInProgram(
  t: test.TestContext,
  env: Record<string, string> = {},
  record?: string,
) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "ac-")));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const program = join(folder, "cua-driver");
  const standIn = join(root, "test", "fixtures", "driver-stand-in.mjs");
  const written = record ?? join(folder, "calls");
  const vars = Object.entries({ STANDIN_CALLS: written, ...env })
    .map(([name, value]) => `${name}="${value}"`)
    .join(" ");
  writeFileSync(program, `#!/bin/sh\n${vars} exec "${process.execPath}" "${standIn}" "$@"\n`);
  chmodSync(program, 0o755);
  /** The calls the driver was asked since the last time, each its tool and arguments. */
  let read = 0;
  const calls = () => {
    const lines = existsSync(written) ? readFileSync(written, "utf8").trim().split("\n") : [];
    const since = lines.slice(read).filter(Boolean);
    read = lines.length;
    return since.map(
      (line) => JSON.parse(line) as { name: string; args: Record<string, unknown>; who?: string },
    );
  };
  return { program, record: written, calls };
}

export async function overStandIn(t: test.TestContext, onlyBackground: boolean, record?: string) {
  const { program, calls } = standInProgram(t, {}, record);
  const logged: string[] = [];
  const screen = new Screen(
    () => ({ program }),
    (line) => logged.push(line),
    () => ({ line: undefined, ended: () => {} }),
    async () => undefined,
    onlyBackground,
    "darwin",
  );
  t.after(() => screen.stop());
  await screen.ready();
  const server = createServer((request, response) => void screen.handle(request, response));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const client = new Client({ name: "screen", version: "1" });
  const { port } = server.address() as AddressInfo;
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/`)));
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { text?: string }[];
      structuredContent?: Record<string, unknown>;
    };
  const { tools } = await client.listTools();
  const [act, apps, see] = ["act", "apps", "see"].map((name) =>
    tools.find((one) => one.name === name),
  );
  return { call, act, apps, see, calls, logged };
}
export const window = { pid: 19249, window_id: 12895 };

export type Answer = { isError: boolean; kinds: string[]; text: string; structured?: unknown };
export type Ran = Record<string, Answer> & {
  error?: string;
  ran: string;
  screenOffered: unknown;
  attached: { tools: string[]; screen: boolean; surface: unknown };
  liveError?: string;
  watched: { texts: unknown[]; frames: string[]; settled: boolean };
  pointer: Record<"before" | "clicked" | "afterAll", { x: number; y: number }>;
  frontRan: string;
  besideRan: boolean;
  liveRan: string;
  watchTyped: boolean;
  operated: unknown[];
  aboutAfter: unknown;
  logs: string[];
  tools: string[];
  about: unknown;
  other: unknown;
  otherAbout: unknown;
};
/** The driver did it, and what it said. */
export const done = (answer: Answer | undefined) => {
  assert.equal(answer?.isError, false, answer?.text);
  return answer.text;
};
/** Refused, and why. */
export const refused = (answer: Answer | undefined) => {
  assert.equal(answer?.isError, true, answer?.text);
  return answer.text;
};

/** One run of the built service and its modules, read-only, inside the image: what it answered. */
export async function ranInImage(...args: string[]): Promise<Ran> {
  const { stdout } = await run(
    "docker",
    [
      "run",
      "--rm",
      "-v",
      `${root}:/repo:ro`,
      IMAGE as string,
      "node",
      "/repo/test/fixtures/screen-run.mjs",
      ...args,
    ],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  const out: Ran = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}");
  assert.equal(out.error, undefined, out.error);
  return out;
}
