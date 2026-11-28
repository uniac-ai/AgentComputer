// The third of the four files of AgentOrg's tests of the connector, in their order: AgentOrg Mac's
// service and this computer, the connection held to the service here, and the form where no
// provider that makes computers is there.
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
