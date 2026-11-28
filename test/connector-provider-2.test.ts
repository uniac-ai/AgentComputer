// The second half of AgentOrg's tests of the connector: AgentOrg Mac's service and this computer,
// computers made before, services' records, and the computer and web as units and capabilities.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Computer } from "@agentorg/computer-sdk";
import { Refused } from "@agentorg/sdk";
import { Unit } from "@agentorg/sdk/interfaces";
import type WebSocket from "ws";
import {
  form,
  onPathThatSays,
  recordIn,
  refused,
  type Service,
  setup,
  standIn,
  until,
} from "./connector-setup.ts";

test("a first start waits for AgentOrg Mac's service until it answers, the provider closes or the wait is called off, and switches its parts on", async (t) => {
  // No AgentOrg Mac anywhere to wait for: no wait at all.
  const none = await setup(t, { service: false });
  assert.equal(await none.provider.current.macService(), false);

  const { provider, restart, macRecord, running } = await setup(t, { mac: true });
  // Not there yet: the wait goes on until it is called off, or the provider closes.
  const calledOff = new AbortController();
  const waiting = provider.current.macService(calledOff.signal);
  let ended = false;
  void waiting.then(() => {
    ended = true;
  });
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(ended, false);
  calledOff.abort();
  assert.equal(await waiting, false);
  const closed = provider.current.macService();
  await restart();
  assert.equal(await closed, false);

  // AgentOrg Mac's service answers: the wait ends, and its parts are switched on when asked.
  const service = running as Service;
  recordIn(t, macRecord, service);
  const set = (part: string, on: boolean) =>
    fetch(`${service.apiUrl}/v1/setup/${part}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${service.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ on }),
    });
  assert.equal((await set("terminal", false)).status, 200);
  assert.equal(await provider.current.macService(), true);
  assert.deepEqual(await provider.current.switchOn(["terminal", "files"]), []);
  const parts = (await (
    await fetch(`${service.apiUrl}/v1/setup`, {
      headers: { Authorization: `Bearer ${service.apiKey}` },
    })
  ).json()) as { capabilities: { capability: string; on: boolean }[] };
  assert.equal(parts.capabilities.find((one) => one.capability === "terminal")?.on, true);
  // A part the service doesn't know is said back.
  assert.deepEqual(await provider.current.switchOn(["nonsense"]), ["nonsense"]);
});

test("AgentOrg Mac's service older than this build takes is said to be, with how to update it", async (t) => {
  const { units, macRecord } = await setup(t, { service: false, mac: true });
  const app = await standIn(t);
  recordIn(t, macRecord, app);
  const why = async () =>
    form(
      (await units.units({})).units.find((one) => one.id === "computer"),
      "kind",
    )?.options?.[0]?.unavailable;
  assert.equal(await why(), undefined);
  app.info.version = "0.0.28";
  assert.equal(
    await why(),
    "The AgentOrg app on this Mac is older than this AgentOrg. Run agentorg update, which updates both.",
  );
});

test("a service the person runs themselves has no floor: an older one is used as it is", async (t) => {
  const { units, data } = await setup(t, { service: false });
  const own = await standIn(t);
  own.info.version = "0.0.20";
  recordIn(t, data, own);
  assert.equal(
    form(
      (await units.units({})).units.find((one) => one.id === "computer"),
      "kind",
    )?.options?.[0]?.unavailable,
    undefined,
  );
});

test("on a Mac with AgentOrg Mac open, this computer is attached through it, nothing is started, and no container is offered", async (t) => {
  const command = onPathThatSays(t);
  const { units, dir, root, macRecord } = await setup(t, {
    service: false,
    path: command.bin,
    mac: true,
  });
  const app = await standIn(t);
  recordIn(t, macRecord, app);
  const unit = (await units.units({})).units.find((one) => one.id === "computer");
  const kind = form(unit, "kind")?.options?.find((one) => one.value === "this");
  assert.equal(kind?.unavailable, undefined);
  assert.deepEqual(
    form(unit, "made")?.options?.map((one) => one.value),
    ["remote"],
  );
  assert.equal(form(unit, "made")?.default, "remote");
  const workspace = join(root, "work");
  const made = await units.apply({
    unit: "computer",
    values: { kind: "this", access: "files", workspace },
    secrets: {},
    needs: {},
    agent: "act_agent",
    name: "Mine",
  });
  assert.ok(app.asked.some((one) => one.method === "POST" && one.path === "/v1/computers/attach"));
  const kept = JSON.parse(readFileSync(join(dir, "instances.json"), "utf8"));
  assert.deepEqual(kept[made.instance].computer.service, { local: true, mac: true });
  const { problems } = await units.check({
    unit: "computer",
    values: { kind: "new", made: "container", access: "files" },
    secrets: [],
  });
  assert.deepEqual(
    problems.map((one) => one.field),
    ["made"],
  );
  assert.equal(command.ran(), false, "nothing of AgentComputer was started");
  await units.remove({ instance: made.instance });
});

test("on a Mac with AgentOrg Mac not open, this computer says to open it, and nothing is started", async (t) => {
  const command = onPathThatSays(t);
  const { units, apply, local, macRecord } = await setup(t, {
    service: false,
    path: command.bin,
    mac: true,
  });
  // It has been opened once: its folder is there, with no service running.
  mkdirSync(macRecord, { recursive: true });
  const unit = (await units.units({})).units.find((one) => one.id === "computer");
  assert.equal(
    form(unit, "kind")?.options?.find((one) => one.value === "this")?.unavailable,
    "The AgentOrg app isn't open on this Mac. Open it to use this computer.",
  );
  await assert.rejects(apply(local("files")), /The AgentOrg app isn't open on this Mac/);
  assert.equal(command.ran(), false, "nothing of AgentComputer was started");
});

test("this computer with its files switched off can't be chosen, in the AgentOrg app's words on a Mac and its service's elsewhere; its terminal off is its service's to refuse", async (t) => {
  for (const mac of [true, false])
    await t.test(mac ? "AgentOrg Mac" : "the service this machine runs", async (t) => {
      const command = onPathThatSays(t);
      const { units, apply, local, macRecord, data } = await setup(t, {
        service: false,
        path: command.bin,
        mac,
      });
      const app = await standIn(t);
      recordIn(t, mac ? macRecord : data, app);
      const where = mac ? "this Mac" : "this machine";
      const off = (part: string) => ({
        capability: part,
        ready: false,
        reason: `The person turned off the ${part} for agents on ${where}.`,
      });
      const thisOne = async () =>
        form(
          (await units.units({})).units.find((one) => one.id === "computer"),
          "kind",
        )?.options?.find((one) => one.value === "this")?.unavailable;
      // All off, as a Mac lending itself starts: this computer can't be chosen, and says why.
      app.setup.push(
        ...["terminal", "files", "screen", "browser"].map((part) => ({
          capability: part,
          on: false,
        })),
      );
      app.thisComputer.capabilities = [
        { capability: "about", ready: true },
        off("terminal"),
        off("files"),
        off("screen"),
      ];
      assert.equal(
        await thisOne(),
        mac
          ? "Files are turned off in the AgentOrg app. Turn them on there to use this computer."
          : "The person turned off the files for agents on this machine.",
      );
      // Its files on and its terminal still off: chosen with its terminal, which its service
      // refuses the agent until the person turns it on.
      app.thisComputer.capabilities[2] = { capability: "files", ready: true };
      assert.equal(await thisOne(), undefined);
      const made = await apply(local("terminal"));
      assert.equal(command.ran(), false);
      await units.remove({ instance: made.instance });
    });
});

/**
 * A screen lacking Accessibility, in AgentComputer's words: where AgentOrg Mac runs Cua Driver, and
 * where Cua Driver runs on its own.
 */
const lacksAccessibility = (mac: boolean) =>
  mac
    ? "Screen Recording and Accessibility are needed, and AgentOrg is missing Accessibility. Set it up in AgentOrg."
    : "Screen Recording and Accessibility are needed, and Cua Driver is missing Accessibility. Grant it in System Settings, under Privacy & Security.";

test("this computer's screen lacking only a grant can be chosen through AgentOrg Mac, and elsewhere can't, in its service's words", async (t) => {
  for (const mac of [true, false])
    await t.test(mac ? "AgentOrg Mac" : "the service this machine runs", async (t) => {
      const command = onPathThatSays(t);
      const { units, macRecord, data } = await setup(t, { service: false, path: command.bin, mac });
      const app = await standIn(t);
      recordIn(t, mac ? macRecord : data, app);
      const needs = lacksAccessibility(mac);
      app.setup.push(
        ...["terminal", "files"].map((part) => ({ capability: part, on: true })),
        {
          capability: "screen",
          on: true,
          needs: [
            { need: "screen-recording", state: "granted" },
            { need: "accessibility", state: "not-granted" },
          ],
        },
        { capability: "browser", on: false },
      );
      app.thisComputer.capabilities = [
        { capability: "files", ready: true },
        { capability: "screen", ready: false, reason: needs },
      ];
      const screen = form(
        (await units.units({})).units.find((one) => one.id === "computer"),
        "screen",
      )?.options?.find((one) => one.value === "on")?.unavailable;
      // AgentOrg Mac's service attaches the screen while only macOS's grants are missing.
      assert.equal(screen, mac ? undefined : needs);
      assert.equal(command.ran(), false);
    });
});

test("this computer's screen that has lost a grant can't be opened live, in the AgentOrg app's words on a Mac and its service's elsewhere", async (t) => {
  for (const mac of [true, false])
    await t.test(mac ? "AgentOrg Mac" : "the service this machine runs", async (t) => {
      const command = onPathThatSays(t);
      const { units, macRecord, data, root } = await setup(t, {
        service: false,
        path: command.bin,
        mac,
      });
      const app = await standIn(t, {}, { mcp: true });
      recordIn(t, mac ? macRecord : data, app);
      app.thisComputer.capabilities = [
        { capability: "files", ready: true },
        { capability: "screen", ready: true },
      ];
      const made = await units.apply({
        unit: "computer",
        values: {
          kind: "this",
          access: "files",
          workspace: join(root, "work"),
          screen: "on",
          ownBrowser: "none",
        } as never,
        secrets: {},
        needs: {},
        agent: "act_agent",
        name: "Mine",
      });
      // Then macOS takes Accessibility away: the computer runs on, and its screen says why not.
      const needs = lacksAccessibility(mac);
      app.setup.push({
        capability: "screen",
        on: true,
        needs: [
          { need: "screen-recording", state: "granted" },
          { need: "accessibility", state: "not-granted" },
        ],
      });
      const record = [...app.computers.values()][0] as Record<string, unknown>;
      record.surfaces = [
        { surface: "screen", protocol: "screen@1", operate: true, unavailable: needs },
      ];
      const setupReads = () => app.asked.filter((one) => one.path === "/v1/setup").length;
      const before = setupReads();
      const said = async () =>
        (await units.status({ instance: made.instance })).surfaces?.find(
          (one) => one.surface === "screen",
        )?.unavailable;
      const words = mac
        ? "The AgentOrg app doesn't have Accessibility, which your screen needs. Set it up there, under Screen."
        : needs;
      assert.equal(await said(), words);
      // Read again once the computer is asked afresh: the app's setup, which checks the screen
      // each time, isn't asked again so soon. Elsewhere, it is never asked.
      await new Promise((resolve) => setTimeout(resolve, 1100));
      assert.equal(await said(), words);
      assert.equal(setupReads() - before, mac ? 1 : 0);
      assert.equal(command.ran(), false);
      await units.remove({ instance: made.instance });
    });
});

test("this computer with its screen and the person's browser: attached with both, each its own connection, and its row says whose browser it is", async (t) => {
  const command = onPathThatSays(t);
  const { units, macRecord, root } = await setup(t, {
    service: false,
    path: command.bin,
    mac: true,
  });
  const app = await standIn(t, {}, { mcp: true });
  recordIn(t, macRecord, app);
  app.thisComputer.capabilities = [
    { capability: "files", ready: true },
    { capability: "screen", ready: true },
  ];
  app.thisComputer.browsers = [{ kind: "own", ready: true }];
  const values = {
    kind: "this",
    access: "none",
    workspace: join(root, "work"),
    screen: "on",
    ownBrowser: "yours",
  };
  // With no files or terminal, its screen and browser are its computer.
  assert.deepEqual(
    (await units.check({ unit: "computer", values: values as never, secrets: [] })).problems,
    [],
  );
  const made = await units.apply({
    unit: "computer",
    values: values as never,
    secrets: {},
    needs: {},
    agent: "act_agent",
    name: "Mine",
  });
  const attached = app.asked.find(
    (one) => one.method === "POST" && one.path === "/v1/computers/attach",
  );
  assert.equal(attached?.body?.screen, true);
  assert.equal(attached?.body?.browser, "own");
  assert.deepEqual(
    made.connections.map((one) => [one.slot, one.target]),
    [
      ["browser", "This computer, as you: your browser"],
      ["screen", "This computer, as you: your screen"],
    ],
  );
  // It reaches the screen, and its browser is the person's, as the rows say.
  assert.deepEqual(made.capability?.rows?.workspace?.slice(-2), [
    { label: "Reaches", value: "Your screen" },
    { label: "Browser", value: "Your browser", note: "Signed in as you" },
  ]);
  // With neither, and no files or terminal, there's no computer.
  const none = await units.check({
    unit: "computer",
    values: { ...values, screen: "off", ownBrowser: "none" } as never,
    secrets: [],
  });
  assert.deepEqual(
    none.problems.map((one) => one.message),
    ["With no files, no commands, no screen and no browser, there's no computer."],
  );
  // On a Mac with AgentOrg Mac, what the person switched off was read from its setup.
  assert.ok(app.asked.some((one) => one.method === "GET" && one.path === "/v1/setup"));
  assert.equal(command.ran(), false);
  await units.remove({ instance: made.instance });
});

test("this computer made before it had a screen or the person's browser to answer for says it has neither, in today's words", async (t) => {
  const { apply, local, units, dir, data, restart } = await setup(t, { service: false });
  const app = await standIn(t);
  recordIn(t, data, app);
  const { instance } = await apply(local("files"));
  assert.equal((await units.status({ instance })).now, undefined, "made in today's words");
  const file = JSON.parse(readFileSync(join(dir, "instances.json"), "utf8"));
  file[instance].words = 2;
  writeFileSync(join(dir, "instances.json"), JSON.stringify(file));
  await restart();
  const { now } = await units.status({ instance });
  assert.equal(now?.values.screen, "off");
  assert.equal(now?.values.ownBrowser, "none");
  // The service here was never asked for its setup: this isn't a Mac with AgentOrg Mac.
  assert.ok(!app.asked.some((one) => one.path === "/v1/setup"));
  await units.remove({ instance });
});

test("on a Mac with AgentOrg Mac, this computer attached through the service you run gets the one way on; that service is never started", async (t) => {
  const command = onPathThatSays(t);
  const { units, dir, data, root, hub, restart, macRecord, asPerson } = await setup(t, {
    service: false,
    path: command.bin,
    mac: true,
  });
  mkdirSync(macRecord, { recursive: true });
  const kept = join(root, "Agents", "Kept");
  mkdirSync(kept, { recursive: true });
  const link = await hub.createActor({ name: "Kept's computer" });
  const windows = await hub.createActor({ name: "Kept's computer (windows)" });
  writeFileSync(
    join(dir, "instances.json"),
    JSON.stringify({
      computer_old: {
        agent: "act_kept",
        links: [
          {
            slot: "computer",
            actor: link.actorId,
            credential: link.credential,
            url: "http://127.0.0.1:9/mcp",
          },
        ],
        capability: { actor: windows.actorId, credential: windows.credential },
        computer: { id: "old", token: "its-own-token", service: { local: true } },
      },
    }),
  );
  // That service not running: it says so, with both ways on, since which kind it is can't be read.
  await restart();
  await until(async () => (await units.status({ instance: "computer_old" })).state === "down");
  assert.equal(
    (await units.status({ instance: "computer_old" })).detail,
    "The AgentComputer you run yourself isn't running. Start it with agentcomputer up. If this computer is this Mac, you can instead attach it again through the AgentOrg app.",
  );
  assert.equal(command.ran(), false, "nothing of AgentComputer was started");
  // Running: this computer is offered again, through AgentOrg Mac, with its folder.
  const own = await standIn(t, {
    old: {
      computerID: "old",
      name: "Kept's computer",
      state: "running",
      access: "files",
      isolation: "none",
      attached: true,
      browser: false,
      workspace: kept,
      metadata: { agent: "act_kept" },
      surfaces: [],
      endpoints: { computer: "http://127.0.0.1:9/mcp" },
    },
  });
  recordIn(t, data, own);
  await restart();
  const state = await (await asPerson(windows.actorId)).call.state({});
  assert.equal(state.state, "down");
  assert.equal(
    state.detail,
    `This computer was attached through the AgentComputer you run yourself. Attach it again through the AgentOrg app. Its folder stays ${kept}.`,
  );
  assert.deepEqual(state.ways, [
    {
      title: "Attach this computer",
      description: `Its work happens in ${kept}, as before.`,
      unit: "computer",
      values: { kind: "this", access: "files", workspace: kept },
    },
  ]);
});

test("on a Mac with AgentOrg Mac open, a container on the service you run is still reached at that service", async (t) => {
  const { dir, data, hub, restart, macRecord } = await setup(t, { service: false, mac: true });
  const app = await standIn(t);
  recordIn(t, macRecord, app);
  const own = await standIn(t, {
    c1: {
      computerID: "c1",
      name: "Its container",
      state: "running",
      access: "files",
      isolation: "container",
      attached: false,
      browser: false,
      workspace: "/service/computers/c1/workspace",
      metadata: {},
      surfaces: [],
      endpoints: { computer: "http://127.0.0.1:9/v1/computers/c1/mcp" },
    },
  });
  recordIn(t, data, own);
  const link = await hub.createActor({ name: "Its container" });
  writeFileSync(
    join(dir, "instances.json"),
    JSON.stringify({
      computer_c1: {
        agent: "act_one",
        links: [
          {
            slot: "computer",
            actor: link.actorId,
            credential: link.credential,
            url: "http://127.0.0.1:9/v1/computers/c1/mcp",
          },
        ],
        computer: { id: "c1", token: "its-own-token", service: { local: true } },
      },
    }),
  );
  await restart();
  const dialled = (service: { asked: { path: string }[] }) =>
    service.asked.some((one) => one.path === "/v1/computers/c1/mcp");
  await until(() => dialled(own));
  assert.equal(dialled(app), false);
});

test("a connection is held open to the service here, made again when it ends, and closed when the connector stops", async (t) => {
  const { macRecord, restart } = await setup(t, { service: false, mac: true });
  const app = await standIn(t);
  recordIn(t, macRecord, app);
  await restart();
  await until(() => app.held.length === 1);
  assert.equal(app.held[0]?.name, "AgentOrg");
  // Ended by the service, as when the connector stops answering it: made again.
  app.held[0]?.socket.terminate();
  await until(() => app.held.length === 2);
  // The connector stopping closes it, and makes no more: the next one opens with the next start.
  const second = app.held[1]?.socket as WebSocket;
  const closed = once(second, "close");
  await restart();
  await closed;
  await until(() => app.held.length === 3);
  await new Promise((resolve) => setTimeout(resolve, 2_500));
  assert.equal(app.held.length, 3, "none from the connector that stopped");
});

test("a new computer here is a container with a workspace of its own, and no folder of yours", async (t) => {
  const { units, dir, data } = await setup(t, { service: false });
  // The service here, as the stand-in, recorded where the connector looks for it.
  const here = await standIn(t);
  const alive = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"]);
  t.after(() => alive.kill());
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, "server.json"), JSON.stringify({ url: here.apiUrl, pid: alive.pid }));
  writeFileSync(join(data, "control-token"), here.apiKey);
  const made = await units.apply({
    unit: "computer",
    values: { kind: "new", made: "container", access: "files", browser: true },
    secrets: {},
    needs: {},
    agent: "act_agent",
    name: "Docs' computer",
  });
  const asked = here.asked.find((one) => one.method === "POST" && one.path === "/v1/computers");
  assert.deepEqual(
    [asked?.body?.isolation, asked?.body?.workspace, asked?.body?.copyFrom, asked?.body?.browser],
    ["container", undefined, undefined, true],
  );
  assert.deepEqual(
    made.connections.map((one) => [one.slot, one.target]),
    [
      ["computer", "A container on this machine: reads and changes files"],
      ["browser", "A browser, A container on this machine"],
    ],
  );
  assert.deepEqual(made.capability?.rows, {
    where: [{ label: "Computer", value: "A container", note: "Made for it on this machine" }],
    workspace: [
      { label: "Reaches", value: "Files" },
      { label: "Browser", value: "Its own browser" },
    ],
  });
  assert.ok(JSON.parse(readFileSync(join(dir, "instances.json"), "utf8"))[made.instance]);
});

/** The stand-in recorded as the service this machine runs, where the connector looks for it. */
function recordHere(t: test.TestContext, data: string, here: Awaited<ReturnType<typeof standIn>>) {
  const alive = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"]);
  t.after(() => alive.kill());
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, "server.json"), JSON.stringify({ url: here.apiUrl, pid: alive.pid }));
  writeFileSync(join(data, "control-token"), here.apiKey);
}

test("where no provider that makes is there, the form states this computer, refuses which computer, and attaches it", async (t) => {
  const { units, data, workspace } = await setup(t, { service: false, makes: false });
  const here = await standIn(t);
  here.info.machine = "Studio Mac";
  here.thisComputer.capabilities.push(
    { capability: "files", ready: true },
    { capability: "screen", ready: true },
  );
  here.thisComputer.browsers.push({ kind: "own", ready: true });
  recordHere(t, data, here);
  const unit = (await units.units({})).units.find((one) => one.id === "computer");
  Unit.parse(unit);
  assert.equal(
    unit?.description,
    "Studio Mac, whole: your files and apps, its screen and your signed-in browser. It acts as you, with everything you can reach.",
  );
  assert.deepEqual(
    unit?.form.map((one) => one.id),
    ["workspace", "access", "screen", "ownBrowser"],
  );
  // Which computer is no answer of its: a new one least of all.
  const values = { kind: "new", made: "container", access: "files" };
  assert.deepEqual((await units.check({ unit: "computer", values, secrets: [] })).problems, [
    { field: "kind", message: "This unit has no field kind." },
  ]);
  // Without it, the computer is this one, attached.
  const made = await units.apply({
    unit: "computer",
    values: { access: "files", workspace },
    secrets: {},
    needs: {},
    agent: "act_agent",
    name: "Scout's computer",
  });
  // What was asked to attach or make, by its path.
  const posted = here.asked
    .filter((one) => one.method === "POST" && /^\/v1\/computers(\/attach)?$/.test(one.path))
    .map((one) => one.path);
  assert.deepEqual(posted, ["/v1/computers/attach"]);
  assert.deepEqual(made.capability?.rows?.where, [{ label: "Computer", value: "This computer" }]);
});

test("the computer capability's description is fixed, whatever this machine has now: how it stands, and why a part can't be had, are in its arguments", async (t) => {
  const { capabilities, data } = await setup(t, { service: false, makes: false });
  const here = await standIn(t);
  here.info.machine = "Studio Mac";
  here.thisComputer.capabilities.push(
    { capability: "files", ready: true },
    { capability: "screen", ready: true },
  );
  recordHere(t, data, here);
  const listed = async () => {
    const offered = (await capabilities.capabilities({})).capabilities;
    const computer = offered.find((one) => one.id === "computer");
    return { description: computer?.description, line: computer?.arguments.description };
  };
  const withScreen = await listed();
  assert.equal(withScreen.description, "Where it runs commands, keeps files and acts on a screen.");
  assert.match(String(withScreen.line), /^Studio Mac, whole: your files and apps and its screen\./);
  // Its screen gone, and the machine named otherwise: the same description, another line.
  here.info.machine = "Other Mac";
  here.thisComputer.capabilities = [{ capability: "files", ready: true }];
  const withoutScreen = await listed();
  assert.equal(withoutScreen.description, withScreen.description);
  assert.notEqual(withoutScreen.line, withScreen.line);
  assert.match(String(withoutScreen.line), /^Other Mac, whole: your files and apps\./);
});

test("from a home with one agent on this computer and one in a container, the form asks which while the container is there, a change keeps it one, and once its agent is gone the form states this computer", async (t) => {
  const { units, data, workspace, dir, hub, restart, connected } = await setup(t, {
    service: false,
  });
  // Its computers' endpoints answer, so their connections are made.
  const here = await standIn(t, {}, { mcp: true });
  recordHere(t, data, here);
  // Two agents, as management makes them: each an Actor of its own.
  const agentOf = async (name: string) => (await hub.createActor({ name })).actorId;
  const [mine, boxed] = [await agentOf("Scout"), await agentOf("Docs")];
  const applied = (agent: string, values: Record<string, unknown>) =>
    units.apply({
      unit: "computer",
      values: values as never,
      secrets: {},
      needs: {},
      agent,
      name: "A computer",
    });
  const whole = await applied(mine, { kind: "this", access: "files", workspace });
  const boxedValues = { kind: "new", made: "container", access: "files", browser: false };
  const box = await applied(boxed, boxedValues);
  // As today's release keeps them: nothing says which computer each is.
  const path = join(dir, "instances.json");
  const kept = JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, unknown>>;
  for (const entry of Object.values(kept)) delete entry.kind;
  writeFileSync(path, JSON.stringify(kept));
  // Started again with no provider that makes: both come back, and the form asks which.
  await restart(false);
  await connected(whole.instance);
  await connected(box.instance);
  const fieldIds = async () =>
    (await units.units({})).units.find((one) => one.id === "computer")?.form.map((f) => f.id);
  assert.ok((await fieldIds())?.includes("kind"));
  // A change in Setup takes its unit out and puts it back as answered: it is a container still.
  await units.remove({ instance: box.instance });
  assert.ok((await fieldIds())?.includes("kind"));
  const changed = await applied(boxed, boxedValues);
  // What was asked to attach or make, by its path.
  const posted = here.asked
    .filter((one) => one.method === "POST" && /^\/v1\/computers(\/attach)?$/.test(one.path))
    .map((one) => one.path);
  assert.deepEqual(posted, ["/v1/computers/attach", "/v1/computers", "/v1/computers"]);
  // Its agent removed, the form states this computer, which the other agent has still.
  await units.remove({ instance: changed.instance });
  await hub.closeActor(boxed);
  assert.deepEqual(await fieldIds(), ["workspace", "access", "screen", "ownBrowser"]);
  await connected(whole.instance);
  await units.remove({ instance: whole.instance });
  assert.equal(here.computers.size, 0);
});

test("a computer an earlier version made with no isolation isn't started: its capability says the two ways on, and removing it keeps its folder", async (t) => {
  const bin = realpathSync(mkdtempSync(join(tmpdir(), "agentorg-bin-")));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, "agentcomputer"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const { hub, units, asPerson, restart, data, dir, root } = await setup(t, {
    service: false,
    path: bin,
  });
  const kept = join(root, "Agents", "Support");
  mkdirSync(kept, { recursive: true });
  // As 0.0.18 made it, and as the service now says of it: no isolation, not attached.
  const here = await standIn(t, {
    old: {
      computerID: "old",
      name: "Support's computer",
      state: "failed",
      access: "files",
      isolation: "none",
      attached: false,
      browser: true,
      workspace: kept,
      metadata: { agent: "act_support" },
      surfaces: [],
      endpoints: { computer: "http://127.0.0.1:9/mcp" },
    },
  });
  const alive = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"]);
  t.after(() => alive.kill());
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, "server.json"), JSON.stringify({ url: here.apiUrl, pid: alive.pid }));
  writeFileSync(join(data, "control-token"), here.apiKey);
  // Kept here as the connector kept it then.
  const link = await hub.createActor({ name: "Support's computer" });
  const windows = await hub.createActor({ name: "Support's computer (windows)" });
  writeFileSync(
    join(dir, "instances.json"),
    JSON.stringify({
      computer_old: {
        agent: "act_support",
        links: [
          {
            slot: "computer",
            actor: link.actorId,
            credential: link.credential,
            url: "http://127.0.0.1:9/mcp",
          },
        ],
        capability: { actor: windows.actorId, credential: windows.credential },
        computer: { id: "old", token: "its-own-token", service: { local: true } },
      },
    }),
  );
  await restart();
  const held = await asPerson(windows.actorId);
  const state = await held.call.state({});
  assert.equal(state.state, "down");
  assert.equal(
    state.detail,
    `A computer with no isolation is no longer made. Its folder is kept at ${kept}. Either way, its own browser and what it was signed in to aren't kept.`,
  );
  assert.deepEqual(state.surfaces, []);
  assert.deepEqual(state.ways, [
    {
      title: "Attach this computer",
      description: `Its work happens in ${kept}, as before. Unlike before, it reaches the whole machine, as you.`,
      unit: "computer",
      values: { kind: "this", access: "files", workspace: kept },
    },
    {
      title: "Make a container",
      description: `Its workspace starts with what's in ${kept}.`,
      unit: "computer",
      values: { kind: "new", made: "container", access: "files", browser: true },
    },
  ]);
  // Nothing of it is reached: its unit's status says the same, and nothing of it opens.
  const status = await units.status({ instance: "computer_old" });
  assert.equal(status.state, "down");
  assert.deepEqual(status.surfaces, []);
  await assert.rejects(held.call.live({ surface: "files", mode: "watch" }), refused("state"));
  assert.ok(!here.asked.some((one) => one.path.endsWith("/live")));
  // Removing it is the first step either way: the service forgets it, and keeps its folder.
  await units.remove({ instance: "computer_old" });
  assert.equal(here.computers.size, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "instances.json"), "utf8")), {});
  // The agent's next computer, as a container, starts with what's in it, and only that one.
  const next = () =>
    units.apply({
      unit: "computer",
      values: { kind: "new", made: "container", access: "files", browser: true },
      secrets: {},
      needs: {},
      agent: "act_support",
      name: "Support's computer",
    });
  await next();
  await next();
  const copies = here.asked
    .filter((one) => one.method === "POST" && one.path === "/v1/computers")
    .map((one) => one.body?.copyFrom);
  assert.deepEqual(copies, [kept, undefined]);
  // A folder kept from before that is gone since is forgotten, and the container is made empty.
  writeFileSync(
    join(dir, "earlier-folders.json"),
    JSON.stringify({ act_gone: join(root, "gone") }),
  );
  await restart();
  await units.apply({
    unit: "computer",
    values: { kind: "new", made: "container", access: "files", browser: false },
    secrets: {},
    needs: {},
    agent: "act_gone",
    name: "Gone's computer",
  });
  const last = here.asked.filter((one) => one.method === "POST" && one.path === "/v1/computers");
  assert.equal(last.at(-1)?.body?.copyFrom, undefined);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "earlier-folders.json"), "utf8")), {});
});

test("a computer the service says is from before, found only once it is read, is ended and says the ways on", async (t) => {
  const { hub, asPerson, restart, data, dir } = await setup(t, { service: false });
  const here = await standIn(t, {
    late: {
      computerID: "late",
      name: "Late's computer",
      state: "running",
      access: "read",
      isolation: "container",
      attached: false,
      browser: false,
      workspace: "/Users/someone/Agents/Late",
      metadata: { agent: "act_late" },
      surfaces: [],
      endpoints: { computer: "http://127.0.0.1:9/mcp" },
    },
  });
  const alive = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"]);
  t.after(() => alive.kill());
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, "server.json"), JSON.stringify({ url: here.apiUrl, pid: alive.pid }));
  writeFileSync(join(data, "control-token"), here.apiKey);
  const link = await hub.createActor({ name: "Late's computer" });
  const windows = await hub.createActor({ name: "Late's computer (windows)" });
  writeFileSync(
    join(dir, "instances.json"),
    JSON.stringify({
      computer_late: {
        agent: "act_late",
        links: [
          {
            slot: "computer",
            actor: link.actorId,
            credential: link.credential,
            url: "http://127.0.0.1:9/mcp",
          },
        ],
        capability: { actor: windows.actorId, credential: windows.credential },
        computer: { id: "late", token: "its-own-token", service: { local: true } },
      },
    }),
  );
  // With no `agentcomputer` here, nothing is looked at as the connector starts: it is opened.
  await restart();
  await until(() => hub.connected(link.actorId));
  const held = await asPerson(windows.actorId);
  let changed = 0;
  held.on("changed", () => void changed++);
  // The service is updated meanwhile, and now says it is from before.
  Object.assign(here.computers.get("late") as object, { isolation: "none" });
  await until(async () => (await held.call.state({})).state === "down");
  assert.ok(changed > 0, "the person is told");
  assert.match(
    (await held.call.state({})).detail ?? "",
    /Its folder is kept at \/Users\/someone\/Agents\/Late\./,
  );
  await until(async () => !(await hub.connected(link.actorId)));
  assert.deepEqual(
    (await held.call.state({})).ways?.map((one) => one.title),
    ["Attach this computer", "Make a container"],
  );
});

test("an agent with no folder named works in one with its name, which stays", async (t) => {
  const { units, connected, running, root } = await setup(t);
  const reached = running as Service;
  const unit = (await units.units({})).units.find((one) => one.id === "computer");
  assert.equal(
    (form(unit, "workspace") as { placeholder?: string }).placeholder,
    "~/Agents/{name}",
  );
  const make = (agentName?: string) =>
    units.apply({
      unit: "computer",
      values: { kind: "this", access: "files" },
      secrets: {},
      needs: {},
      agent: "act_agent",
      name: "Its computer",
      ...(agentName ? { agentName } : {}),
    });
  const { instance } = await make("Scout / ../two");
  await connected(instance);
  const folder = join(root, "Agents", "Scout - ..-two");
  assert.ok(statSync(folder).isDirectory());
  assert.deepEqual(
    (await Computer.list(reached)).map((one) => one.workspace),
    [folder],
  );
  await units.remove({ instance });
  assert.ok(existsSync(folder));
  // An agent's own child gets no name to go by: its folder has its computer's.
  const child = await make();
  const [made] = await Computer.list(reached);
  assert.equal(made?.workspace, join(root, "Agents", "Its computer"));
  await units.remove({ instance: child.instance });
  // A name that would be somewhere else stays a folder in there.
  for (const odd of [" ..", " ."]) {
    const made2 = await make(odd);
    const [one] = await Computer.list(reached);
    assert.equal(one?.workspace, join(root, "Agents", "agent"));
    await units.remove({ instance: made2.instance });
  }
  writeFileSync(join(root, "Agents", "taken"), "a file");
  await assert.rejects(make("taken"), refused("invalid"));
});

test("a service's record that names anywhere but this machine is no service, says so, and gets no token", async (t) => {
  const { units, apply, local, data } = await setup(t, { service: false });
  const app = await standIn(t);
  const { port } = new URL(app.apiUrl);
  const thisOne = async () =>
    form(
      (await units.units({})).units.find((one) => one.id === "computer"),
      "kind",
    )?.options?.find((one) => one.value === "this")?.unavailable;
  const words = (host: string) =>
    `The AgentComputer here gives its address as ${host}. AgentOrg sends its tokens only to this machine, at 127.0.0.1, ::1 or localhost: its computers can be added at that address instead.`;
  for (const [apiUrl, host] of [
    [`http://someone:secret@127.0.0.1:${port}`, `127.0.0.1:${port}`],
    [`http://127.0.0.2:${port}`, `127.0.0.2:${port}`],
    [`http://example.invalid:${port}`, `example.invalid:${port}`],
    // Each of these reaches this machine all the same, but isn't named as it.
    [`http://localhost.:${port}`, `localhost.:${port}`],
    [`http://0.0.0.0:${port}`, `0.0.0.0:${port}`],
    ["not an address", "something that isn't an address"],
  ] as const) {
    recordIn(t, data, { apiUrl, apiKey: app.apiKey });
    assert.equal(await thisOne(), words(host), apiUrl);
    await assert.rejects(apply(local("files")), (error: Error) =>
      error.message.includes(words(host)),
    );
  }
  assert.equal(app.asked.length, 0, "nothing reached the service, its token least of all");
  // https on this machine is this machine: not refused as somewhere else.
  recordIn(t, data, { apiUrl: `https://127.0.0.1:${port}`, apiKey: app.apiKey });
  assert.notEqual(await thisOne(), words(`127.0.0.1:${port}`));
  // Named as this machine, it is the service here; one made on it, whose record then names
  // somewhere else, says so on its page.
  recordIn(t, data, { apiUrl: `http://localhost:${port}`, apiKey: app.apiKey });
  assert.equal(await thisOne(), undefined);
  assert.ok(app.asked.some((one) => one.path === "/v1/info" && one.token === app.apiKey));
  const made = await apply(local("files"));
  recordIn(t, data, { apiUrl: `http://example.invalid:${port}`, apiKey: app.apiKey });
  await until(
    async () =>
      (await units.status({ instance: made.instance })).detail === words(`example.invalid:${port}`),
    3000,
  );
});

test("at a start, a service here whose record names somewhere else isn't started again", async (t) => {
  const command = onPathThatSays(t);
  const { apply, local, data, restart, units } = await setup(t, {
    service: false,
    path: command.bin,
  });
  const app = await standIn(t);
  recordIn(t, data, app);
  const made = await apply(local("files"));
  // Its record now names elsewhere, its service still running: a start doesn't start another.
  recordIn(t, data, { apiUrl: "http://example.invalid:7878", apiKey: app.apiKey });
  await restart();
  await until(
    async () =>
      ((await units.status({ instance: made.instance })).detail ?? "").startsWith(
        "The AgentComputer here gives its address as example.invalid:7878.",
      ),
    3000,
  );
  assert.equal(command.ran(), false, "agentcomputer wasn't run");
});

test("a service on this machine has a while to answer, and is taken as not there after it", async (t) => {
  // One that takes a moment to say what it offers, as the real one does on a busy machine.
  const slow = createServer((_, response) => {
    setTimeout(() => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ version: "0.0.41", thisComputer: { ready: true }, made: [] }));
    }, 300);
  });
  await new Promise<void>((resolve) => slow.listen(0, "127.0.0.1", resolve));
  t.after(() => slow.close());
  const apiUrl = `http://127.0.0.1:${(slow.address() as AddressInfo).port}`;
  /** Why this computer can't be had, as the form says it to a provider that waits `answersMs`. */
  const why = async (answersMs: number) => {
    const { units, data } = await setup(t, { service: false, answersMs });
    recordIn(t, data, { apiUrl, apiKey: "token" });
    const unit = (await units.units({})).units.find((one) => one.id === "computer");
    return form(unit, "kind")?.options?.[0]?.unavailable;
  };
  // Given less than it takes, it is as no service: with no `agentcomputer` to start, the form
  // says to install one. Given longer, it is found.
  assert.match((await why(100)) ?? "", /npm install -g/);
  assert.equal(await why(5_000), undefined);
});

test("a service that crashed isn't found, and its port gets no token", async (t) => {
  const { units, root } = await setup(t, { service: false });
  mkdirSync(join(root, "service"), { recursive: true });
  writeFileSync(
    join(root, "service", "server.json"),
    JSON.stringify({ url: "http://127.0.0.1:9", pid: 999_999 }),
  );
  writeFileSync(join(root, "service", "control-token"), "stale\n");
  const unit = (await units.units({})).units.find((one) => one.id === "computer");
  assert.match(form(unit, "kind")?.options?.[0]?.unavailable ?? "", /npm install -g/);
});

test("a computer whose Actors are gone is killed, not forgotten", async (t) => {
  const { apply, local, connected, dir, running, restart, hub } = await setup(t);
  const reached = running as Service;
  const { instance, connections } = await apply(local("read"));
  await connected(instance);
  const id = JSON.parse(readFileSync(join(dir, "instances.json"), "utf8"))[instance].computer.id;
  await hub.closeActor(connections[0]?.connection as string);
  await restart();
  await assert.rejects(Computer.getInfo(id, reached), /no computer/);
});

test("a computer whose capability's Actor is gone is killed and forgotten, with nothing left running", async (t) => {
  const { apply, local, connected, dir, running, restart, hub, units } = await setup(t);
  const reached = running as Service;
  const made = await apply(local("read"));
  await connected(made.instance);
  const id = JSON.parse(readFileSync(join(dir, "instances.json"), "utf8"))[made.instance].computer
    .id;
  await hub.closeActor(made.capability?.actor as string);
  await restart();
  await assert.rejects(Computer.getInfo(id, reached), /no computer/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "instances.json"), "utf8")), {});
  await assert.rejects(units.status({ instance: made.instance }), refused("unknown"));
});

test("an agent can go even when its service no longer takes the token", async (t) => {
  const { apply, dir, restart, units } = await setup(t, { service: false });
  const there = await standIn(t);
  const { instance } = await apply(
    { kind: "new", made: "remote", address: there.apiUrl, access: "read" },
    { token: there.apiKey },
  );
  const file = join(dir, "instances.json");
  writeFileSync(file, readFileSync(file, "utf8").replaceAll(there.apiKey, "rotated"));
  await restart();
  await units.remove({ instance });
  await assert.rejects(units.status({ instance }), refused("unknown"));
});

test("a computer comes back after a restart, and goes even if its service has", async (t) => {
  const { apply, local, asAgent, connected, restart, units, running, workspace } = await setup(t);
  const { instance, connections } = await apply(local("terminal"));
  await connected(instance);
  await restart();
  await connected(instance);
  const computer = await asAgent(connections[0]?.connection as string);
  await computer.call({ name: "exec_command", arguments: { cmd: "echo back > back.txt" } });
  assert.equal(readFileSync(join(workspace, "back.txt"), "utf8"), "back\n");
  await (running as Service).stop();
  await units.remove({ instance });
  await assert.rejects(units.status({ instance }), refused("unknown"));
});

test("the web unit gives its slot and skill, at the service's address", async (t) => {
  const { units } = await setup(t, {
    service: false,
    webUrl: "http://127.0.0.1:9/mcp?tools=web_search_exa",
  });
  const web = (await units.units({})).units.find((unit) => unit.id === "web");
  assert.deepEqual(web?.gives.slots, [{ name: "web" }]);
  assert.match(web?.form[0]?.options?.[0]?.description ?? "", /sees what it looks for/);
  assert.deepEqual(
    (await units.check({ unit: "web", values: { service: "other" }, secrets: [] })).problems.map(
      (problem) => problem.field,
    ),
    ["service"],
  );
  const { instance, connections } = await units.apply({
    unit: "web",
    values: { service: "exa" },
    secrets: {},
    needs: {},
    agent: "act_agent",
    name: "Scout's web",
  });
  assert.deepEqual(
    connections.map((one) => [one.slot, one.target]),
    [["web", "127.0.0.1:9"]],
  );
  await until(async () => (await units.status({ instance })).state === "down");
  await units.remove({ instance });
});

test("a computer's capability is an Actor of its own: its fixed rows, how it stands, its windows, the agent's about, a restart, and its removal", async (t) => {
  const { hub, apply, local, asAgent, asPerson, connected, restart, workspace, units } =
    await setup(t);
  const made = await apply(local("terminal"));
  // What the person reads beside its windows is fixed as it is made.
  assert.deepEqual(made.capability?.rows, {
    where: [{ label: "Computer", value: "This computer" }],
    workspace: [
      { label: "Acts as", value: "You, with all you can reach", caution: true },
      {
        label: "Its work happens in",
        value: workspace,
        path: true,
        note: "Said to it, not a wall",
      },
      { label: "Reaches", value: "Files and terminal" },
      { label: "Browser", value: "None" },
    ],
  });
  const actor = made.capability?.actor as string;
  assert.ok(
    !made.connections.some((one) => one.connection === actor),
    "not one of its connections",
  );
  await connected(made.instance);

  // The person asks the Actor, and no unit: its state as the unit's own status has it.
  const held = await asPerson(actor);
  const state = await held.call.state({});
  assert.equal(state.state, "connected");
  assert.deepEqual(state.surfaces, (await units.status({ instance: made.instance })).surfaces);
  assert.deepEqual(state.surfaces.map((one) => `${one.surface} ${one.protocol}`).sort(), [
    "files files@1",
    "load metrics@1",
    "presence presence@1",
    "terminal terminal@1",
  ]);
  const ticket = await held.call.live({ surface: "terminal", mode: "watch" });
  assert.equal(ticket.protocol, "terminal@1");
  assert.match(ticket.url, /^ws:\/\/127\.0\.0\.1:/);
  await assert.rejects(held.call.live({ surface: "nothing", mode: "watch" }), refused("unknown"));

  // That it acts as the person is the agent's own tool's to say too.
  const computer = await asAgent(made.connections[0]?.connection as string);
  const about = JSON.parse((await computer.call({ name: "about", arguments: {} })).output) as {
    rows: { label: string; value: string; caution?: true }[];
  };
  const isolation = about.rows.find((row) => row.label === "Isolation");
  assert.match(isolation?.value ?? "", /acts as you/);
  assert.equal(isolation?.caution, true);

  // After the provider has been away the Actor is there again, and says its state changed
  // when its connection came back.
  let changed = 0;
  held.on("changed", () => void changed++);
  await restart();
  await until(
    async () => (await held.call.state({}).catch(() => undefined))?.state === "connected",
  );
  await until(() => changed > 0);

  // It goes with the instance.
  await units.remove({ instance: made.instance });
  assert.equal(
    (await hub.actors()).some((one) => one.actorId === actor && one.state !== "closed"),
    false,
  );
});

test("a computer's rows say its browser apart from what it reaches, and a browser alone", async (t) => {
  const { apply, units } = await setup(t, { service: false });
  const there = await standIn(t);
  const away = { kind: "new", made: "remote", address: there.apiUrl };
  const both = await apply({ ...away, access: "files", browser: true }, { token: there.apiKey });
  assert.deepEqual(both.capability?.rows?.workspace?.slice(-2), [
    { label: "Reaches", value: "Files" },
    { label: "Browser", value: "Its own browser" },
  ]);
  await units.remove({ instance: both.instance });
  const alone = await apply({ ...away, access: "none", browser: true }, { token: there.apiKey });
  assert.deepEqual(
    alone.capability?.rows?.workspace?.map((row) => row.label),
    ["Browser"],
  );
  await units.remove({ instance: alone.instance });
});

test("the computer and web are capabilities too: each unit's form as its arguments, the token secret; mounted on an agent, a computer makes what its unit makes, with the same functions, skills and views, and comes off with no restart", async (t) => {
  const { hub, units, capabilities, apply, local, asAgent, connected } = await setup(t);
  const { capabilities: offered } = await capabilities.capabilities({});
  assert.deepEqual(
    offered.map(({ id, title }) => [id, title]),
    [
      ["computer", "Computer"],
      ["web", "Web search"],
    ],
  );
  const computer = offered[0];
  const properties = computer?.arguments.properties as Record<string, Record<string, unknown>>;
  assert.equal(properties.token?.secret, true);
  assert.deepEqual(properties.kind?.enum, ["this", "new"]);
  assert.match(String(properties.workspace?.description), /Only when kind is this\./);
  assert.equal(properties.access?.default, "terminal");

  // What the unit makes, and what the agent is offered through it.
  const byUnit = await apply(local("terminal"));
  await connected(byUnit.instance);
  const listedByUnit = (await (await asAgent(byUnit.connections[0]?.connection as string)).list({}))
    .tools;
  await units.remove({ instance: byUnit.instance });

  // The same, mounted on a running agent.
  const agent = (await hub.createActor({ name: "Scout" })).actorId;
  const mounted = await capabilities.mount({
    agent,
    capability: "computer",
    arguments: local("terminal"),
  });
  assert.ok("mounted" in mounted, JSON.stringify(mounted));
  const { made } = mounted;
  assert.deepEqual(
    made?.connections?.map(({ slot }) => slot),
    byUnit.connections.map(({ slot }) => slot),
  );
  assert.deepEqual(made?.skills, [
    { name: "terminal", files: ["SKILL.md"] },
    { name: "files", files: ["SKILL.md"] },
    { name: "computer", files: ["SKILL.md", "ALWAYS.md"] },
  ]);
  assert.deepEqual(
    Object.keys(made?.capability?.rows ?? {}).sort(),
    Object.keys(byUnit.capability?.rows ?? {}).sort(),
  );
  // The person's capability: its title, and the surfaces and views the unit gives with these
  // answers, what it always gives and then what "terminal" adds, in that order.
  const unit = (await units.units({})).units.find((one) => one.id === "computer");
  const terminal = form(unit, "access")?.options?.find((one) => one.value === "terminal") as
    | { adds?: { surfaces?: unknown[] } }
    | undefined;
  const gives = unit?.gives as { surfaces?: unknown[]; views?: unknown[] } | undefined;
  assert.equal(made?.capability?.title, "Computer");
  assert.deepEqual(made?.capability?.surfaces, [
    ...(gives?.surfaces ?? []),
    ...(terminal?.adds?.surfaces ?? []),
  ]);
  assert.deepEqual(made?.capability?.views, gives?.views);
  assert.deepEqual(
    made?.capability?.surfaces?.map(({ surface }) => surface),
    ["load", "presence", "terminal", "files"],
  );
  await connected(mounted.mounted);
  // Byte for byte: the same functions, names, descriptions and arguments.
  const listedByMount = (
    await (await asAgent(made?.connections?.[0]?.connection as string)).list({})
  ).tools;
  assert.deepEqual(listedByMount, listedByUnit);
  // A skill's files are read by the capability, as by the unit.
  assert.deepEqual(
    await capabilities.skill({ capability: "computer", name: "computer", path: "ALWAYS.md" }),
    await units.skill({ unit: "computer", name: "computer", path: "ALWAYS.md" }),
  );

  // Taken off with no restart: its Actors close, and it is gone.
  await assert.rejects(
    capabilities.unmount({ agent: "act_other", mounted: mounted.mounted }),
    (error: Error) => error instanceof Refused && error.code === "unknown",
  );
  await capabilities.unmount({ agent, mounted: mounted.mounted });
  for (const { connection } of made?.connections ?? [])
    assert.equal((await hub.actor(connection)).state, "closed");
  assert.equal((await hub.actor(made?.capability?.actor as string)).state, "closed");
  await assert.rejects(
    capabilities.unmount({ agent, mounted: mounted.mounted }),
    (error: Error) => error instanceof Refused && error.code === "unknown",
  );
});

test("a capability's arguments that don't fit give each problem, at its path, and make nothing; web is mounted with its skill", async (t) => {
  const { hub, capabilities } = await setup(t, { webUrl: "http://127.0.0.1:9/mcp" });
  const agent = (await hub.createActor({ name: "Scout" })).actorId;
  const away = await capabilities.mount({
    agent,
    capability: "computer",
    arguments: { kind: "new", made: "remote", address: "https://far.example/" },
  });
  assert.ok("problems" in away);
  assert.ok(
    away.problems.some(({ path }) => path === "/token"),
    JSON.stringify(away),
  );
  const web = await capabilities.mount({ agent, capability: "web", arguments: {} });
  assert.ok("mounted" in web, JSON.stringify(web));
  assert.deepEqual(
    web.made?.connections?.map(({ slot }) => slot),
    ["web"],
  );
  assert.deepEqual(web.made?.skills, [{ name: "web-research", files: ["SKILL.md"] }]);
  assert.equal(web.made?.capability, undefined);
  await capabilities.unmount({ agent, mounted: web.mounted });
  await assert.rejects(
    capabilities.mount({ agent, capability: "printer", arguments: {} }),
    (error: Error) => error instanceof Refused && error.code === "unknown",
  );
});

test("a mounted computer says how it stands: down in its service's words while it is being made, mounted once it runs, and another agent's is refused", async (t) => {
  const { hub, capabilities, local } = await setup(t);
  const agent = (await hub.createActor({ name: "Scout" })).actorId;
  const other = (await hub.createActor({ name: "Other" })).actorId;
  // Here, once its connections are up, it is mounted.
  const here = await capabilities.mount({
    agent,
    capability: "computer",
    arguments: local("terminal"),
  });
  assert.ok("mounted" in here, JSON.stringify(here));
  await until(
    async () => (await capabilities.status({ agent, mounted: here.mounted })).state === "mounted",
  );
  await assert.rejects(
    capabilities.status({ agent: other, mounted: here.mounted }),
    (error: Error) => error instanceof Refused && error.code === "unknown",
  );
  await capabilities.unmount({ agent, mounted: here.mounted });
  await assert.rejects(
    capabilities.status({ agent, mounted: here.mounted }),
    (error: Error) => error instanceof Refused && error.code === "unknown",
  );

  // One its service is still making is down, in the service's words.
  const there = await standIn(t);
  const away = await capabilities.mount({
    agent,
    capability: "computer",
    arguments: {
      kind: "new",
      made: "remote",
      address: there.apiUrl,
      access: "terminal",
      token: there.apiKey,
    },
  });
  assert.ok("mounted" in away, JSON.stringify(away));
  const record = [...there.computers.values()].at(-1) as Record<string, unknown>;
  record.state = "starting";
  record.reason = "Its image is being fetched.";
  await until(async () => {
    const now = await capabilities.status({ agent, mounted: away.mounted });
    return now.state === "down" && now.detail === "Its image is being fetched.";
  });
  await capabilities.unmount({ agent, mounted: away.mounted });
});
