// The connector as @agentorg/computer-sdk publishes it, both ways: its entry `./connector`, started in
// this process, and its program, as a process of its own, each joining a real Hub from the published
// @agentorg/cli. Beside it, the connector that cli carries: what an agent is offered from each, what
// happens when two run for one Actor, and how many copies of the contracts one process holds when the
// connector runs beside the cli's own Hub.
import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { connect } from "@agentorg/sdk/client";
import { capabilityProvider, tools, unitProvider } from "@agentorg/sdk/interfaces";
import { IMAGE, startService } from "./connector-setup.ts";
import { startHub, type TestHub, until } from "./hub.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
/** The connector as the SDK's package has it, built: its entry and its program. */
const ENTRY = join(ROOT, "packages", "sdk", "dist", "connector", "index.js");
const PROGRAM = join(ROOT, "packages", "sdk", "dist", "connector", "program.js");
/** The connector, and the Hub, that the published @agentorg/cli carries in its own files. */
const CLI_MODULES = join(
  ROOT,
  "node_modules",
  "@agentorg",
  "cli",
  "dist",
  "node_modules",
  "@agentorg",
);
const THE_CLIS_CONNECTOR = join(CLI_MODULES, "computer-connector", "dist", "src", "index.js");
const THE_CLIS_HUB = join(CLI_MODULES, "hub", "dist", "src", "index.js");
const run = promisify(execFile);

type Start = typeof import("@agentorg/computer-connector").startComputerProvider;
const load = async (file: string) =>
  ((await import(pathToFileURL(file).href)) as { startComputerProvider: Start })
    .startComputerProvider;
const quiet = { info() {}, warn() {}, error() {} };

/** A folder of the test's own, gone after it. */
function folder(t: test.TestContext, name: string) {
  const made = realpathSync(mkdtempSync(join(tmpdir(), `agentcomputer-${name}-`)));
  t.after(() => rmSync(made, { recursive: true, force: true }));
  return made;
}

/**
 * The Actor "Computers" on `hub`, as AgentOrg makes it, with its identity file and private folder
 * where AgentOrg keeps them in a home: `programs/computer.identity` and `programs/computer/`.
 */
async function computers(hub: TestHub, home: string) {
  const made = await hub.createActor({
    name: "Computers",
    bindings: [{ slot: "actors", provider: "hub", export: "actors" }],
  });
  const programs = join(home, "programs");
  mkdirSync(programs, { recursive: true, mode: 0o700 });
  const identity = join(programs, "computer.identity");
  writeFileSync(identity, JSON.stringify(made), { mode: 0o600 });
  return { ...made, identity, dir: join(programs, "computer") };
}

/** Management's side, as a stand-in: the provider's units and capabilities, bound. */
async function management(t: test.TestContext, hub: TestHub, provider: string) {
  const asks = await hub.createActor({
    name: "Management stand-in",
    bindings: [
      { slot: "units", provider, export: "provider" },
      { slot: "capabilities", provider, export: "capabilities" },
    ],
  });
  const client = await connect({
    hubUrl: hub.url,
    ...asks,
    slots: { units: unitProvider, capabilities: capabilityProvider },
  });
  t.after(() => client.close());
  await until(() => client.slots.units.bound && client.slots.capabilities.bound);
  return { units: client.slots.units.call, capabilities: client.slots.capabilities.call };
}

/** The program, started as AgentOrg would start it, with nothing of this machine's to find. */
function program(
  t: test.TestContext,
  hub: TestHub,
  made: { identity: string; dir: string },
  root: string,
) {
  const empty = join(root, "empty");
  mkdirSync(empty, { recursive: true });
  const child = spawn(
    process.execPath,
    [PROGRAM, "--hub", hub.url, "--identity", made.identity, "--dir", made.dir],
    {
      // A home and data folder of the test's own, and no `agentcomputer` on the path to start.
      env: { ...process.env, HOME: root, AGENTCOMPUTER_DATA: join(root, "data"), PATH: empty },
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  let said = "";
  child.stderr?.on("data", (chunk) => {
    said += String(chunk);
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      await once(child, "exit");
    }
  });
  return { child: child as ChildProcess, said: () => said };
}

test("the entry, in this process, joins as Computers with its two exports, and answers both", async (t) => {
  const hub = await startHub(t);
  const root = folder(t, "entry");
  const made = await computers(hub, root);
  const start = await load(ENTRY);
  const provider = await start({
    hubUrl: hub.url,
    actorId: made.actorId,
    credential: made.credential,
    dir: made.dir,
    dataFolder: join(root, "data"),
    agentsFolder: join(root, "Agents"),
    path: "",
    macRecord: null,
    log: quiet,
  });
  t.after(() => provider.close());
  const { exports } = await hub.person.slots.exports.call.list({ actor: made.actorId });
  assert.deepEqual(exports.map((one) => [one.export, one.interface]).sort(), [
    ["capabilities", "capability.provider@1"],
    ["provider", "unit.provider@1"],
  ]);
  const { units, capabilities } = await management(t, hub, made.actorId);
  assert.deepEqual((await units.units({})).units.map((unit) => unit.id).sort(), [
    "computer",
    "web",
  ]);
  assert.deepEqual((await capabilities.capabilities({})).capabilities.map((one) => one.id).sort(), [
    "computer",
    "web",
  ]);
  await provider.close();
  await until(async () => !(await hub.connected(made.actorId)));
});

test("the program joins with its identity by path alone, answers, and goes on SIGTERM", async (t) => {
  const hub = await startHub(t);
  const root = folder(t, "program");
  const made = await computers(hub, root);
  const began = performance.now();
  const { child, said } = program(t, hub, made, root);
  await until(() => hub.connected(made.actorId));
  t.diagnostic(`joined in ${Math.round(performance.now() - began)} ms from its start`);
  // Its credential is in no argument: only the identity file's path is.
  const { stdout } = await run("ps", ["-o", "args=", "-p", String(child.pid)]);
  assert.ok(stdout.includes(made.identity));
  assert.ok(!stdout.includes(made.credential));
  const { units } = await management(t, hub, made.actorId);
  assert.deepEqual((await units.units({})).units.map((unit) => unit.id).sort(), [
    "computer",
    "web",
  ]);
  child.kill("SIGTERM");
  const [code] = await once(child, "exit");
  assert.equal(code, 0, said());
  await until(async () => !(await hub.connected(made.actorId)));
  assert.ok(!said().includes(made.credential));
});

test("the program refuses an identity it can't read, and says what it takes", async (t) => {
  const root = folder(t, "refused");
  const missing = await run(process.execPath, [PROGRAM, "--hub", "ws://127.0.0.1:9"]).catch(
    (error: { code: number; stderr: string }) => error,
  );
  assert.equal((missing as { code: number }).code, 2);
  assert.match((missing as { stderr: string }).stderr, /--identity <file>/);
  const bad = join(root, "computer.identity");
  writeFileSync(bad, "{}");
  chmodSync(bad, 0o600);
  const unread = await run(process.execPath, [
    PROGRAM,
    "--hub",
    "ws://127.0.0.1:9",
    "--identity",
    bad,
    "--dir",
    join(root, "dir"),
  ]).catch((error: { code: number; stderr: string }) => error);
  assert.equal((unread as { code: number }).code, 2);
  assert.match((unread as { stderr: string }).stderr, /doesn't hold an actorId and credential/);
});

test("two for one Actor: the one that joins later has its channel, and the other never dials again", async (t) => {
  const hub = await startHub(t);
  const root = folder(t, "both");
  const made = await computers(hub, root);
  const earlier = program(t, hub, made, root);
  await until(() => hub.connected(made.actorId));
  // The same Actor, in this process: its channel closes the program's.
  const start = await load(ENTRY);
  const later = await start({
    hubUrl: hub.url,
    actorId: made.actorId,
    credential: made.credential,
    dir: join(root, "later"),
    dataFolder: join(root, "data"),
    path: "",
    macRecord: null,
    log: quiet,
  });
  const { units } = await management(t, hub, made.actorId);
  assert.ok((await units.units({})).units.length > 0);
  // The later one goes: the earlier, still running, doesn't come back to the Hub.
  await later.close();
  await until(async () => !(await hub.connected(made.actorId)));
  await new Promise((resolve) => setTimeout(resolve, 3000));
  assert.equal(earlier.child.exitCode, null, "the earlier is still running");
  assert.equal(await hub.connected(made.actorId), false, "and has not dialled again");
});

/**
 * What an agent is offered from one connector for this computer, on a real service: the units, the
 * capabilities, and each connection's tools with their descriptions and input schemas.
 */
async function offered(
  t: test.TestContext,
  start: Start,
  service: { data: string },
  computer: (workspace: string) => Record<string, unknown>,
) {
  const hub = await startHub(t);
  const root = folder(t, "offered");
  const made = await computers(hub, root);
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const provider = await start({
    hubUrl: hub.url,
    actorId: made.actorId,
    credential: made.credential,
    dir: made.dir,
    dataFolder: service.data,
    agentsFolder: join(root, "Agents"),
    path: "",
    macRecord: null,
    makes: true,
    answersMs: 20_000,
    log: quiet,
  });
  t.after(() => provider.close());
  const { units, capabilities } = await management(t, hub, made.actorId);
  const { instance, connections } = await units.apply({
    unit: "computer",
    values: computer(workspace) as never,
    secrets: {},
    needs: {},
    agent: "act_agent",
    name: "Scout's computer",
  });
  await until(async () => (await units.status({ instance })).state === "connected");
  const each: Record<string, unknown> = {};
  for (const { slot, connection } of connections) {
    const agent = await hub.createActor({
      name: `Agent on ${slot}`,
      bindings: [{ slot: "tools", provider: connection, export: "tools" }],
    });
    const client = await connect({ hubUrl: hub.url, ...agent, slots: { tools } });
    t.after(() => client.close());
    await until(() => client.slots.tools.bound);
    each[slot] = (await client.slots.tools.call.list({})).tools;
  }
  await units.remove({ instance });
  // The form, apart from what this machine's service says of itself today.
  return {
    units: (await units.units({})).units.map((unit) => ({ id: unit.id, title: unit.title })),
    capabilities: (await capabilities.capabilities({})).capabilities.map((one) => ({
      id: one.id,
      description: one.description,
      arguments: one.arguments,
    })),
    tools: each,
  };
}

/** This computer, with its files and terminal. */
const THIS = (workspace: string) => ({ kind: "this", access: "terminal", workspace });
/** A container of its own, with its files and its own browser. */
const CONTAINER = () => ({ kind: "new", made: "container", access: "files", browser: true });

test("for this computer, an agent is offered the same by the cli's connector and by this one", async (t) => {
  const service = await startService(folder(t, "service"));
  t.after(() => service.stop());
  const before = await offered(t, await load(THE_CLIS_CONNECTOR), service, THIS);
  const now = await offered(t, await load(ENTRY), service, THIS);
  assert.ok(Object.keys(now.tools).length > 0);
  t.diagnostic(
    `compared: ${Object.entries(now.tools)
      .map(([slot, listed]) => `${slot}, ${(listed as unknown[]).length} tools`)
      .join("; ")}; ${now.units.length} units, ${now.capabilities.length} capabilities`,
  );
  assert.deepEqual(now, before);
});

test("for a container with its browser, an agent is offered the same by the cli's connector and by this one", {
  skip: !IMAGE && "a container needs AGENTCOMPUTER_TEST_IMAGE",
  timeout: 300_000,
}, async (t) => {
  const service = await startService(folder(t, "service"));
  t.after(() => service.stop());
  const before = await offered(t, await load(THE_CLIS_CONNECTOR), service, CONTAINER);
  const now = await offered(t, await load(ENTRY), service, CONTAINER);
  assert.deepEqual(Object.keys(now.tools).sort(), ["browser", "computer"]);
  t.diagnostic(
    `compared: ${Object.entries(now.tools)
      .map(([slot, listed]) => `${slot}, ${(listed as unknown[]).length} tools`)
      .join("; ")}`,
  );
  assert.deepEqual(now, before);
});

test("beside the cli's own Hub in one process, the connector's contracts are a second copy that hashes the same", async (t) => {
  const root = folder(t, "one-process");
  const { Hub, listen, PERSON } = (await import(pathToFileURL(THE_CLIS_HUB).href)) as {
    Hub: {
      open(home: string): {
        state: {
          createActor(by: string, input: object): { actorId: string; credential: string };
          exports(actor: string): { interface: string; hash: string }[];
        };
        close(): void;
      };
    };
    listen(hub: unknown): Promise<{ url: string; close(): Promise<void> }>;
    PERSON: string;
  };
  const hub = Hub.open(join(root, "home"));
  const server = await listen(hub);
  t.after(async () => {
    await server.close();
    hub.close();
  });
  const made = hub.state.createActor(PERSON, {
    name: "Computers",
    bindings: [{ slot: "actors", provider: "hub", export: "actors" }],
  });
  const began = performance.now();
  const provider = await (await load(ENTRY))({
    hubUrl: server.url,
    actorId: made.actorId,
    credential: made.credential,
    dir: join(root, "dir"),
    dataFolder: join(root, "data"),
    path: "",
    macRecord: null,
    log: quiet,
  });
  t.after(() => provider.close());
  t.diagnostic(`joined in process in ${Math.round(performance.now() - began)} ms`);

  // Each copy of the contracts, its own describeInterface and zod, and what it hashes each to.
  type Describe = (iface: unknown) => { id: string; hash: string };
  const isInterface = (value: unknown) =>
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: unknown }).kind === "rpc" &&
    typeof (value as { name?: unknown }).name === "string";
  const hashesOf = (describe: Describe, contracts: Record<string, unknown>) =>
    Object.fromEntries(
      Object.values(contracts)
        .filter(isInterface)
        .map((iface) => describe(iface))
        .map(({ id, hash }) => [id, hash]),
    );
  const theClis = {
    interfaces: join(CLI_MODULES, "interfaces", "dist", "src", "index.js"),
    sdk: join(CLI_MODULES, "sdk", "dist", "src", "index.js"),
  };
  const fromEntry = createRequire(ENTRY);
  const ours = {
    interfaces: fromEntry.resolve("@agentorg/sdk/interfaces"),
    sdk: fromEntry.resolve("@agentorg/sdk"),
  };
  const read = async (paths: { interfaces: string; sdk: string }) => {
    const { describeInterface } = (await import(pathToFileURL(paths.sdk).href)) as {
      describeInterface: Describe;
    };
    return hashesOf(
      describeInterface,
      (await import(pathToFileURL(paths.interfaces).href)) as Record<string, unknown>,
    );
  };
  const [cli, connector] = [await read(theClis), await read(ours)];
  const zod = {
    cli: createRequire(theClis.interfaces).resolve("zod"),
    connector: createRequire(ours.interfaces).resolve("zod"),
  };
  t.diagnostic(`the contracts: ${theClis.interfaces} and ${realpathSync(ours.interfaces)}`);
  t.diagnostic(`zod: ${realpathSync(zod.cli)} and ${realpathSync(zod.connector)}`);
  assert.notEqual(realpathSync(theClis.interfaces), realpathSync(ours.interfaces), "two copies");
  assert.equal(Object.keys(connector).length, 18);
  assert.deepEqual(connector, cli, "the same 18 hashes from each");
  // And the Hub has the connector's exports at the hashes its own copy makes.
  const exported = hub.state.exports(made.actorId);
  assert.equal(exported.length, 2);
  for (const one of exported) assert.equal(one.hash, cli[one.interface], one.interface);
});
