// The connector against a real Hub and a real AgentComputer: this repository's own service, on a
// port and in a folder of each test's own. The first half of AgentOrg's tests of the connector:
// the form, making a computer, starting a service, and keeping a computer running.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Computer } from "@agentorg/computer-sdk";
import { Unit } from "@agentorg/sdk/interfaces";
import {
  form,
  IMAGE,
  onPathThatSays,
  recordIn,
  refused,
  SERVICE,
  type Service,
  setup,
  standIn,
  until,
} from "./connector-setup.ts";

test("the form says which computer, found when it is read, and what each answer grants", async (t) => {
  const { units } = await setup(t);
  const unit = (await units.units({})).units.find((one) => one.id === "computer");
  Unit.parse(unit);
  const kind = form(unit, "kind");
  assert.equal((kind as { default?: unknown }).default, undefined, "the person chooses");
  assert.deepEqual(
    kind?.options?.map((one) => one.value),
    ["this", "new"],
  );
  assert.match(kind?.options?.[0]?.description ?? "", /acts as you/);
  assert.equal(kind?.options?.[0]?.unavailable, undefined);
  assert.deepEqual(
    form(unit, "made")?.options?.map((one) => one.value),
    ["container", "remote"],
  );
  // A container is ready or not as the service here says; either way, the form says which.
  const container = form(unit, "made")?.options?.[0]?.unavailable;
  assert.ok(container === undefined || container.length > 0);
  assert.deepEqual(form(unit, "workspace")?.visible, { field: "kind", in: ["this"] });
  assert.deepEqual(form(unit, "made")?.visible, { field: "kind", in: ["new"] });
  assert.equal(form(unit, "folder"), undefined, "a new computer has no folder of yours");
  for (const id of ["address", "token", "path"])
    assert.deepEqual(form(unit, id)?.visible, { field: "made", in: ["remote"] }, id);
  assert.equal(form(unit, "token")?.value, "secret");
  // What an agent may set: how far it reaches, within bounds. Which computer, never.
  const authority = (id: string) =>
    (form(unit, id) as { authority?: string } | undefined)?.authority;
  assert.deepEqual(
    ["kind", "workspace", "made", "address", "token", "path", "access", "browser"].map(authority),
    [undefined, undefined, undefined, undefined, undefined, undefined, "setting", "setting"],
  );
  assert.deepEqual(
    form(unit, "access")?.options?.[0]?.adds?.skills.map((one) => one.name),
    ["terminal", "files", "computer"],
  );
});

test("each skill the form names can be read, with what it shipped before, and an unknown one is refused", async (t) => {
  const { units } = await setup(t, { service: false });
  for (const name of ["terminal", "files", "computer", "browser"])
    assert.match(
      (await units.skill({ unit: "computer", name, path: "SKILL.md" })).text,
      new RegExp(`name: ${name}`),
    );
  const computer = await units.skill({ unit: "computer", name: "computer", path: "SKILL.md" });
  assert.match(computer.text, /another machine/);
  // With the sha256 of the texts it had before, and not of the one it has now.
  const now = createHash("sha256").update(computer.text).digest("hex");
  assert.ok((computer.shipped?.length ?? 0) > 0);
  assert.ok(!computer.shipped?.includes(now));
  assert.ok(computer.shipped?.every((hash) => /^[0-9a-f]{64}$/.test(hash)));
  await assert.rejects(
    units.skill({ unit: "computer", name: "nothing", path: "SKILL.md" }),
    refused("unknown"),
  );
  // What the computer skill always tells its agent is served as a file of it; a skill that lists
  // no such file has none to serve.
  const always = await units.skill({ unit: "computer", name: "computer", path: "ALWAYS.md" });
  assert.match(always.text, /^You have a computer, with a workspace folder/);
  await assert.rejects(
    units.skill({ unit: "computer", name: "files", path: "ALWAYS.md" }),
    refused("unknown"),
  );
});

test("with AgentComputer not installed, it says how to install it, and nothing is made", async (t) => {
  const { units, apply, local, hub } = await setup(t, { service: false });
  const unit = (await units.units({})).units.find((one) => one.id === "computer");
  const why = (field: string, value: string) =>
    form(unit, field)?.options?.find((one) => one.value === value)?.unavailable ?? "";
  assert.match(why("kind", "this"), /npm install -g/);
  assert.match(why("made", "container"), /npm install -g/);
  assert.equal(why("made", "remote"), "", "a service elsewhere needs nothing here");
  for (const values of [local("terminal"), { kind: "new", made: "container", access: "files" }]) {
    const { problems } = await units.check({ unit: "computer", values, secrets: [] });
    assert.deepEqual(
      problems.map((one) => one.field),
      ["kind"],
    );
    assert.match(problems[0]?.message ?? "", /npm install -g @agentorg\/computer/);
  }
  const before = (await hub.actors()).length;
  await assert.rejects(apply(local("terminal")), refused("invalid"));
  assert.equal((await hub.actors()).length, before);
});

test("with AgentComputer installed and none running, adding a computer starts it, and a restart starts it again for its computer", async (t) => {
  // An install puts `agentcomputer` on the path; this one listens where nothing else does.
  const bin = realpathSync(mkdtempSync(join(tmpdir(), "agentorg-bin-")));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const command = join(bin, "agentcomputer");
  writeFileSync(
    command,
    `#!/bin/sh\nexec "${process.execPath}" "${SERVICE}" "$@" --listen 127.0.0.1:0\n`,
    { mode: 0o755 },
  );
  const { units, apply, local, connected, restart, data } = await setup(t, {
    service: false,
    path: bin,
  });
  const down = () => promisify(execFile)(command, ["down", "--data", data]);
  try {
    // Nothing of this machine is greyed: it is started when a computer is added.
    const unit = (await units.units({})).units.find((one) => one.id === "computer");
    assert.equal(form(unit, "kind")?.options?.[0]?.unavailable, undefined);
    assert.deepEqual(
      (await units.check({ unit: "computer", values: local("read"), secrets: [] })).problems,
      [],
    );
    assert.equal(existsSync(join(data, "server.json")), false, "nothing is started by reading");
    const { instance } = await apply(local("read"));
    await connected(instance);
    // It is this computer, attached.
    const reached = {
      apiUrl: JSON.parse(readFileSync(join(data, "server.json"), "utf8")).url as string,
      apiKey: readFileSync(join(data, "control-token"), "utf8").trim(),
    };
    assert.deepEqual(
      (await Computer.list(reached)).map((one) => [one.isolation, one.attached]),
      [["none", true]],
    );
    // Gone, the service is started again when the connector starts, and its computer is back.
    await down();
    assert.equal(existsSync(join(data, "server.json")), false);
    await restart();
    await connected(instance);
  } finally {
    await down().catch(() => {});
  }
});

test("the service is started with no isolation asked of it, and one older than this build is said to need an update", async (t) => {
  // An install whose start fails, saying why, after noting what it was asked.
  const bin = realpathSync(mkdtempSync(join(tmpdir(), "agentorg-bin-")));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const asked = join(bin, "asked");
  writeFileSync(
    join(bin, "agentcomputer"),
    `#!/bin/sh\necho "$@" >> "${asked}"\necho "It couldn't start." >&2\nexit 1\n`,
    { mode: 0o755 },
  );
  const { units, apply, local, data } = await setup(t, { service: false, path: bin });
  const why = async () =>
    form(
      (await units.units({})).units.find((one) => one.id === "computer"),
      "kind",
    )?.options?.[0]?.unavailable;
  // A service answers here as one before this build did, saying only how it isolates.
  const old = createServer((_, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ version: "0.0.18", isolation: "none" }));
  });
  await new Promise<void>((resolve) => old.listen(0, "127.0.0.1", resolve));
  t.after(() => old.close());
  // A live pid, so the record isn't taken for a crashed service's.
  const alive = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"]);
  t.after(() => alive.kill());
  mkdirSync(data, { recursive: true });
  writeFileSync(
    join(data, "server.json"),
    JSON.stringify({
      url: `http://127.0.0.1:${(old.address() as AddressInfo).port}`,
      pid: alive.pid,
    }),
  );
  writeFileSync(join(data, "control-token"), "token");
  // Under npm's next tag, where AgentComputer is published: latest is much older.
  assert.match(
    (await why()) ?? "",
    /older than this AgentOrg needs.*npm install -g @agentorg\/computer@next,/,
  );
  await assert.rejects(apply(local("read")), /older than this AgentOrg needs/);
  // Gone, adding a computer starts one, asking for no isolation: the service's own is used.
  await new Promise((resolve) => old.close(resolve));
  rmSync(join(data, "server.json"));
  assert.equal(await why(), undefined);
  await assert.rejects(apply(local("read")), /It couldn't start/);
  assert.equal(readFileSync(asked, "utf8"), `up --data ${data}\n`);
});

test("check says what's wrong by field, and changes nothing", async (t) => {
  const { units, running, root, workspace } = await setup(t);
  const fields = async (values: object, secrets: string[] = []) =>
    (await units.check({ unit: "computer", values: values as never, secrets })).problems.map(
      (one) => one.field,
    );
  assert.deepEqual(await fields({ kind: "this", access: "terminal" }), []);
  assert.deepEqual(await fields({ kind: "this", access: "none" }), ["access"]);
  // A browser of its own is a made computer's.
  assert.deepEqual(await fields({ kind: "this", access: "none", browser: true }), ["access"]);
  assert.deepEqual(
    await fields({ kind: "new", made: "container", access: "none", browser: true }),
    [],
  );
  // A folder that isn't there yet will do: it is made with the computer. A path that isn't a
  // full one, and one where something that isn't a folder is, won't.
  const typed = (folder: string) => fields({ kind: "this", access: "terminal", workspace: folder });
  assert.deepEqual(await typed(join(root, "not", "yet")), []);
  assert.ok(!existsSync(join(root, "not")), "checking makes nothing");
  assert.deepEqual(await typed("not/a/full/path"), ["workspace"]);
  // What making the computer couldn't make is refused here too: a file in its place or above
  // it, a link to nothing, and a folder that can't be written in.
  symlinkSync(join(root, "nowhere"), join(root, "link"));
  mkdirSync(join(root, "closed"), { mode: 0o500 });
  for (const folder of [
    join(workspace, "seen.txt"),
    `${join(workspace, "seen.txt")}/`,
    join(workspace, "seen.txt", "under"),
    join(root, "link"),
    join(root, "closed", "new"),
  ])
    assert.deepEqual(await typed(folder), ["workspace"], folder);
  assert.deepEqual(await typed(join(root, "closed")), [], "a folder that is there will do");
  // How it's made defaults to a container.
  assert.deepEqual(await fields({ kind: "new", access: "read" }), []);
  assert.deepEqual(await fields({ kind: "other", access: "read" }), ["kind"]);
  assert.deepEqual(await fields({ kind: "new", made: "elsewhere", access: "read" }), ["made"]);
  const away = { kind: "new", made: "remote", access: "read" };
  assert.deepEqual(await fields({ ...away, address: "not an address" }, ["token"]), ["address"]);
  assert.deepEqual(await fields({ ...away, address: "http://far.example/" }, ["token"]), [
    "address",
  ]);
  assert.deepEqual(await fields({ ...away, address: "https://far.example/" }, ["token"]), []);
  await assert.rejects(
    units.check({ unit: "nothing", values: {}, secrets: [] }),
    refused("unknown"),
  );
  const reached = running as Service;
  assert.deepEqual(await Computer.list(reached), []);
});

test("on a real service, an agent runs a command, lists it and edits a file, through tools", async (t) => {
  const { apply, local, asAgent, connected, workspace, units } = await setup(t);
  const { instance, connections } = await apply(local("terminal"));
  assert.deepEqual(
    connections.map((one) => one.slot),
    ["computer"],
  );
  assert.match(connections[0]?.target ?? "", /This computer, as you: files and terminal/);
  await connected(instance);
  const computer = await asAgent(connections[0]?.connection as string);
  const ran = await computer.call({
    name: "exec_command",
    arguments: { cmd: "cat seen.txt && echo from-the-agent > made.txt" },
  });
  assert.equal(ran.failed, undefined);
  assert.match(ran.output, /the person's file/);
  assert.equal(readFileSync(join(workspace, "made.txt"), "utf8"), "from-the-agent\n");
  // It lists its sessions, the command it just ran among them.
  const sessions = await computer.call({ name: "list_sessions", arguments: {} });
  assert.equal(sessions.failed, undefined);
  assert.match(sessions.output, /cat seen\.txt/);
  const edited = await computer.call({
    name: "edit",
    arguments: { path: "seen.txt", old_text: "person's", new_text: "edited" },
  });
  assert.equal(edited.failed, undefined, edited.output);
  assert.equal(readFileSync(join(workspace, "seen.txt"), "utf8"), "the edited file\n");
  await units.remove({ instance });
});

test("on a real service, this computer with its files switched off can't be chosen, and its terminal switched off is the service's to refuse its agent", async (t) => {
  const { apply, local, asAgent, connected, units, running } = await setup(t);
  const service = running as Service;
  // The person's switch, as the AgentOrg app sets it: only the files and the terminal, which
  // need nothing to be asked for.
  const set = async (part: "files" | "terminal", on: boolean) => {
    const response = await fetch(`${service.apiUrl}/v1/setup/${part}`, {
      method: "PUT",
      headers: { Authorization: `Bearer ${service.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ on }),
    });
    assert.equal(response.status, 200);
  };
  const thisOne = async () =>
    form(
      (await units.units({})).units.find((one) => one.id === "computer"),
      "kind",
    )?.options?.find((one) => one.value === "this")?.unavailable;
  await set("files", false);
  assert.match(
    (await thisOne()) ?? "",
    /^The person turned off the files for agents on this \w+\.$/,
  );
  await set("files", true);
  await set("terminal", false);
  assert.equal(await thisOne(), undefined);
  const { instance, connections } = await apply(local("terminal"));
  await connected(instance);
  const computer = await asAgent(connections[0]?.connection as string);
  const ran = await computer.call({ name: "exec_command", arguments: { cmd: "echo ran" } });
  assert.match(ran.output, /^The person turned off the terminal for agents on this \w+\.$/m);
  assert.doesNotMatch(ran.output, /^ran$/m);
  await set("terminal", true);
  const again = await computer.call({ name: "exec_command", arguments: { cmd: "echo ran" } });
  assert.match(again.output, /^ran$/m);
  await units.remove({ instance });
});

test("access goes to the service: a read-only computer can't change or run anything", async (t) => {
  const { apply, local, asAgent, connected, workspace, units } = await setup(t);
  const { instance, connections } = await apply(local("read"));
  await connected(instance);
  const computer = await asAgent(connections[0]?.connection as string);
  assert.deepEqual((await computer.list({})).tools.map((one) => one.name).sort(), [
    "about",
    "list",
    "read",
    "search",
  ]);
  assert.equal(readFileSync(join(workspace, "seen.txt"), "utf8"), "the person's file\n");
  await units.remove({ instance });
});

test("on a real service, an agent reads a page with its browser, in a container of its own", {
  skip: !IMAGE && "a container needs AGENTCOMPUTER_TEST_IMAGE",
  timeout: 180_000,
}, async (t) => {
  const page = createServer((_, response) => {
    response.setHeader("content-type", "text/html");
    response.end("<title>A page</title><p>Words only a browser could fetch.</p>");
  });
  page.listen(0, "127.0.0.1");
  await once(page, "listening");
  t.after(() => page.close());
  const { port } = page.address() as AddressInfo;
  const { apply, asAgent, connected, units, running } = await setup(t);
  const { instance, connections } = await apply({
    kind: "new",
    made: "container",
    access: "none",
    browser: true,
  });
  assert.deepEqual(
    connections.map((one) => one.slot),
    ["browser"],
  );
  await connected(instance);
  // Its picture can be opened live: the service says so, and gives a ticket for it. How busy the
  // computer is, and who is acting on it, can only be watched.
  const { surfaces } = await units.status({ instance });
  assert.deepEqual(
    surfaces?.map(({ surface, protocol, operate }) => [surface, protocol, operate]),
    [
      ["browser", "screencast@1", true],
      ["load", "metrics@1", false],
      ["presence", "presence@1", false],
    ],
  );
  const ticket = await units.live({ instance, surface: "browser", mode: "watch" });
  assert.equal(ticket.protocol, "screencast@1");
  assert.match(ticket.url, /^ws:\/\/127\.0\.0\.1:\d+\//);
  const browser = await asAgent(connections[0]?.connection as string);
  const opened = await browser.call({
    name: "browser_navigate",
    arguments: { url: `http://127.0.0.1:${port}/` },
  });
  assert.equal(opened.failed, undefined, opened.output);
  const seen = await browser.call({ name: "browser_snapshot", arguments: {} });
  assert.match(`${opened.output}${seen.output}`, /Words only a browser could fetch/);
  await units.remove({ instance });
  // The service is still there for the next one.
  assert.equal((await Computer.serviceInfo(running as Service)).thisComputer.ready, true);
});

test("a typed workspace folder that is missing is made; one that can't be made is refused and leaves no computer", async (t) => {
  const { apply, root, workspace, running, dir } = await setup(t);
  const folder = join(root, "deep", "er", "work");
  const made = await apply({ kind: "this", access: "files", workspace: folder });
  assert.ok(statSync(folder).isDirectory());
  const kept = JSON.parse(readFileSync(join(dir, "instances.json"), "utf8"));
  const info = await Computer.getInfo(kept[made.instance].computer.id, running as Service);
  assert.equal(info.workspace, folder, "and it is the computer's folder");
  // Under a file nothing can be made.
  const before = (await Computer.list(running as Service)).length;
  await assert.rejects(
    apply({ kind: "this", access: "files", workspace: join(workspace, "seen.txt", "under") }),
    (error: Error & { code?: string }) =>
      error.code === "invalid" && /can't be made/.test(error.message),
  );
  assert.equal((await Computer.list(running as Service)).length, before);
});

test("removing detaches this computer: the service forgets it, and its folder stays", async (t) => {
  const { apply, local, connected, workspace, units, running, dir, root } = await setup(t);
  const reached = running as Service;
  const named = await apply(local("terminal"));
  // With no folder named, its work happens in one with its name.
  const unnamed = await apply({ kind: "this", access: "files" });
  await connected(named.instance);
  const kept = JSON.parse(readFileSync(join(dir, "instances.json"), "utf8"));
  const idOf = (instance: string) => kept[instance].computer.id as string;
  const [namedId, unnamedId] = [idOf(named.instance), idOf(unnamed.instance)];
  const folder = join(root, "Agents", "Scout's computer");
  assert.equal((await Computer.getInfo(unnamedId, reached)).workspace, folder);
  assert.ok(unnamed.connections[0]?.target.endsWith(`in ${folder}`), "so the person can find it");
  assert.ok(named.connections[0]?.target.endsWith(`in ${workspace}`));

  await units.remove({ instance: named.instance });
  await units.remove({ instance: unnamed.instance });
  for (const id of [namedId, unnamedId])
    await assert.rejects(Computer.getInfo(id, reached), /no computer/);
  assert.equal(readFileSync(join(workspace, "seen.txt"), "utf8"), "the person's file\n");
  assert.ok(statSync(folder).isDirectory());
  await assert.rejects(units.status({ instance: named.instance }), refused("unknown"));
});

test("a computer at another address is made there with its token, which stays in the private file", async (t) => {
  const { apply, units, dir, hub } = await setup(t, { service: false });
  const there = await standIn(t);
  const away = {
    kind: "new",
    made: "remote",
    address: there.apiUrl,
    access: "terminal",
    path: "/work",
  };
  const { instance, connections } = await apply(away, { token: there.apiKey });
  // Made there as that service makes them: nothing asks it how.
  const made = there.asked.find((one) => one.method === "POST" && one.path === "/v1/computers");
  assert.equal(made?.token, there.apiKey);
  assert.equal(made?.body?.isolation, undefined);
  assert.equal(made?.body?.workspace, "/work");
  assert.match(connections[0]?.target ?? "", /^127\.0\.0\.1:\d+: files and terminal in \/work$/);
  const status = await units.status({ instance });
  const file = readFileSync(join(dir, "instances.json"), "utf8");
  assert.ok(file.includes(there.apiKey), "kept to reach it again");
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  for (const seen of [
    JSON.stringify(status),
    JSON.stringify(connections),
    JSON.stringify(await hub.audit()),
  ])
    assert.ok(!seen.includes(there.apiKey));
  await units.remove({ instance });
  assert.equal(there.computers.size, 0);

  // A wrong token makes nothing.
  const actors = (await hub.actors()).length;
  await assert.rejects(apply(away, { token: "wrong" }));
  assert.equal((await hub.actors()).length, actors);
});

test("a computer is named as its agent on its service, which says who acts on it by that name, and its presence opens live", async (t) => {
  const { units, asPerson } = await setup(t, { service: false });
  const there = await standIn(t);
  const made = await units.apply({
    unit: "computer",
    values: { kind: "new", made: "remote", address: there.apiUrl, access: "terminal" },
    secrets: { token: there.apiKey },
    needs: {},
    agent: "act_agent",
    name: "Scout: Computer",
    agentName: "Scout",
  });
  const asked = there.asked.find((one) => one.method === "POST" && one.path === "/v1/computers");
  assert.equal(asked?.body?.name, "Scout");
  // Who acts on it is a live surface of its own, opened as any other.
  const held = await asPerson(made.capability?.actor as string);
  await held.call.live({ surface: "presence", mode: "watch" });
  const live = there.asked.find((one) => one.method === "POST" && one.path.endsWith("/live"));
  assert.deepEqual(live?.body, { surface: "presence", mode: "watch" });
  await units.remove({ instance: made.instance });
});

test("endpoints are at the address given, whatever the service calls itself", async (t) => {
  const { apply, dir, units } = await setup(t, { service: false });
  const there = await standIn(t);
  const { port } = new URL(there.apiUrl);
  const { instance } = await apply(
    { kind: "new", made: "remote", address: `http://localhost:${port}`, access: "terminal" },
    { token: there.apiKey },
  );
  const kept = JSON.parse(readFileSync(join(dir, "instances.json"), "utf8"));
  assert.match(kept[instance].links[0].url, new RegExp(`^http://localhost:${port}/`));
  // So is a live session's socket.
  const ticket = await units.live({ instance, surface: "terminal", mode: "watch" });
  assert.match(ticket.url, new RegExp(`^ws://localhost:${port}/`));
  await units.remove({ instance });
});

test("a computer's connections that are down say why in words: the service's own, or that it isn't running", async (t) => {
  const { apply, units } = await setup(t, { service: false });
  const there = await standIn(t);
  const away = { kind: "new", made: "remote", address: there.apiUrl, access: "terminal" };
  const downOf = async (instance: string) => {
    await until(async () => (await units.status({ instance })).state === "down");
    const { detail, connections } = await units.status({ instance });
    return [detail, ...connections.map((one) => one.detail)];
  };
  // Running, its tools refuse the computer's own token here: the service's message, as it says it.
  const running = await apply(away, { token: there.apiKey });
  assert.deepEqual(await downOf(running.instance), [
    "That isn't this service's token.",
    "That isn't this service's token.",
  ]);
  // One the service says has stopped says so, for it and each of its connections.
  const stopped = await apply(away, { token: there.apiKey });
  const record = [...there.computers.values()].at(-1) as Record<string, unknown>;
  record.state = "stopped";
  assert.deepEqual(await downOf(stopped.instance), [
    "Its computer has stopped.",
    "Its computer has stopped.",
  ]);
  // One being made or started says why in its service's words, or that it is being started.
  record.state = "starting";
  record.reason = "Its image is being fetched.";
  await until(
    async () =>
      (await units.status({ instance: stopped.instance })).detail === "Its image is being fetched.",
  );
  assert.ok(
    (await units.status({ instance: stopped.instance })).connections.every(
      (one) => one.detail === "Its image is being fetched.",
    ),
  );
  delete record.reason;
  await until(
    async () =>
      (await units.status({ instance: stopped.instance })).detail ===
      "Its computer is being started.",
  );
  await units.remove({ instance: running.instance });
  await units.remove({ instance: stopped.instance });
});

test("a computer its service says failed is stopped and started again by itself, after a restart too, until it runs", async (t) => {
  const { apply, units, dir, restart, logged } = await setup(t, {
    service: false,
    mendFirstMs: 60_000,
  });
  const there = await standIn(t);
  const away = { kind: "new", made: "remote", address: there.apiUrl, access: "terminal" };
  const { instance } = await apply(away, { token: there.apiKey });
  const record = [...there.computers.values()].at(-1) as Record<string, unknown>;
  const asked = () =>
    there.asked
      .filter((one) => one.method === "POST" && /\/(stop|start)$/.test(one.path))
      .map((one) => one.path.split("/").at(-1));
  const kept = () => JSON.parse(readFileSync(join(dir, "instances.json"), "utf8"))[instance];
  // It fails, and so does the start it is given at once, which leaves it stopped.
  record.state = "failed";
  record.failStarts = 1;
  await until(async () => (await units.status({ instance })).state === "down");
  await until(() => asked().length === 2);
  await until(
    async () =>
      (await units.status({ instance })).detail ===
      "Its computer failed, and is started again by itself.",
  );
  const between = await units.status({ instance });
  assert.ok(between.connections.every((one) => one.detail === between.detail));
  assert.equal(kept().restarting, true, "stopped here, it is kept to be started again");
  // The next try would be a minute on; a restart meanwhile starts it again at once.
  await restart();
  await until(() => record.state === "running");
  assert.deepEqual(asked(), ["stop", "start", "start"]);
  // Each try is in the app's log, with the one that didn't start and why, naming the instance.
  assert.deepEqual(
    logged.filter((line) => line.startsWith(`${instance}: `)),
    [
      `${instance}: its computer failed, and is stopped and started again.`,
      `${instance}: its computer didn't start again: A container needs Docker, which isn't answering.`,
      `${instance}: its computer failed, and is stopped and started again.`,
    ],
  );
  await until(() => kept().restarting === undefined);
  // Running, it says what its service says, and isn't tried again.
  await until(
    async () => (await units.status({ instance })).detail === "That isn't this service's token.",
  );
  // A mark left on one that runs, as when the app went down before clearing it, is cleared when
  // it is looked at, and nothing is started.
  const file = JSON.parse(readFileSync(join(dir, "instances.json"), "utf8"));
  file[instance].restarting = true;
  writeFileSync(join(dir, "instances.json"), JSON.stringify(file));
  await restart();
  await units.status({ instance });
  await until(() => kept().restarting === undefined);
  assert.equal(asked().length, 3);
  // Stopped by someone else, it is left so, a restart and its connections going down included.
  record.state = "stopped";
  await restart();
  await until(
    async () => (await units.status({ instance })).detail === "Its computer has stopped.",
  );
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.equal(asked().length, 3);
  await units.remove({ instance });
});

test("a computer that keeps failing waits longer each time, and one being made is left to be made", async (t) => {
  const { apply, units, restart } = await setup(t, { service: false, mendFirstMs: 400 });
  const there = await standIn(t);
  const away = { kind: "new", made: "remote", address: there.apiUrl, access: "terminal" };
  const { instance } = await apply(away, { token: there.apiKey });
  const record = [...there.computers.values()].at(-1) as Record<string, unknown>;
  const tries = () =>
    there.asked.filter((one) => one.method === "POST" && /\/(stop|start)$/.test(one.path));
  const starts = () => tries().filter((one) => one.path.endsWith("/start"));
  record.state = "failed";
  record.failStarts = 3;
  await until(async () => (await units.status({ instance })).state === "down");
  await until(() => record.state === "running", 10_000);
  // At once, then after 400 ms, 800 ms and 1.6 s: each wait twice the last.
  const at = starts().map((one) => one.at);
  assert.equal(at.length, 4);
  const waits = at.slice(1).map((time, i) => time - (at[i] as number));
  assert.ok(
    waits.every((wait, i) => wait >= 400 * 2 ** i && wait < 400 * 2 ** i + 1000),
    String(waits),
  );
  // Being made, as a later service says, it is neither stopped nor started when its connections
  // go down, as at a restart.
  const before = tries().length;
  const looked = there.asked.length;
  record.state = "starting";
  await restart();
  await until(() => there.asked.slice(looked).some((one) => one.method === "GET"));
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.equal(tries().length, before);
  await units.remove({ instance });
});

test("a computer that isn't running says so at once and keeps its windows' place, sampled as a page reads it through a failure, a start again and a stop", async (t) => {
  const { apply, units, asPerson, connected } = await setup(t, {
    service: false,
    mendFirstMs: 60_000,
  });
  // Its connections stay up throughout, as they did for 18 s in a real run before one found out.
  const there = await standIn(t, {}, { mcp: true, startMs: 500 });
  const away = { kind: "new", made: "remote", address: there.apiUrl, access: "terminal" };
  const made = await apply(away, { token: there.apiKey });
  const { instance } = made;
  const record = [...there.computers.values()].at(-1) as Record<string, unknown>;
  record.surfaces = [{ surface: "terminal", protocol: "terminal@1", operate: true }];
  await connected(instance);
  const held = await asPerson(made.capability?.actor as string);
  let changes = 0;
  held.on("changed", () => void changes++);
  const starts = () =>
    there.asked.filter((one) => one.method === "POST" && one.path.endsWith("/start")).length;
  /**
   * What a page is told at each read, every 100 ms until `done`: its unit's status, as the page's
   * own refresh reads it, then its capability's state, as the page reads it when it changes.
   */
  const sampled = async (done: () => boolean) => {
    const seen: { at: number; down: boolean; detail?: string; windows: boolean }[] = [];
    while (!done()) {
      for (const read of [() => units.status({ instance }), () => held.call.state({})]) {
        const stands = await read();
        seen.push({
          at: Date.now(),
          down: stands.state === "down",
          ...(stands.detail ? { detail: stands.detail } : {}),
          windows: (stands.surfaces?.length ?? 0) > 0,
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return seen;
  };
  const FAILED = "Its computer failed, and is started again by itself.";
  const TRYING = "Its computer is being started again.";
  const STOPPED = "Its computer has stopped.";

  // It fails, as a container killed does, and is stopped and started again, which takes a while.
  let back = false;
  const failedAt = Date.now();
  record.state = "failed";
  const failing = sampled(() => back);
  await until(() => record.state === "running");
  await until(async () => (await held.call.state({})).state === "connected");
  back = true;
  const seen = await failing;
  // Each read has its windows, or says it is down: the page keeps its Computer tab throughout.
  assert.ok(
    seen.every((one) => one.windows || one.down),
    JSON.stringify(seen),
  );
  // Down from the first read after it failed, saying what is happening, until it runs again.
  const first = seen.find((one) => one.down);
  // Within the second its service's answer is kept, and a read: before, that was ten seconds.
  assert.ok(first && first.at - failedAt < 5000, JSON.stringify(seen));
  const said = new Set(seen.filter((one) => one.down).map((one) => one.detail));
  assert.ok(said.has(TRYING), [...said].join(" | "));
  assert.ok(
    [...said].every((one) => one === FAILED || one === TRYING),
    [...said].join(" | "),
  );
  // Running again, with its windows.
  assert.ok((await held.call.state({})).surfaces.length > 0);
  assert.equal(starts(), 1);

  // Stopped by someone else: down at once in its words, and a page told so, though nothing is
  // tried on it; and told again when it runs again.
  const before = changes;
  back = false;
  const stoppedAt = Date.now();
  record.state = "stopped";
  const stopping = sampled(() => back);
  await until(async () => (await held.call.state({})).detail === STOPPED);
  await until(() => changes > before);
  record.state = "running";
  await until(async () => (await held.call.state({})).state === "connected");
  await until(() => changes > before + 1);
  back = true;
  const stopped = await stopping;
  assert.ok(
    stopped.every((one) => one.windows || one.down),
    JSON.stringify(stopped),
  );
  const down = stopped.filter((one) => one.down);
  assert.ok((down[0]?.at ?? Number.POSITIVE_INFINITY) - stoppedAt < 5000, JSON.stringify(stopped));
  assert.ok(
    down.every((one) => one.detail === STOPPED),
    JSON.stringify(down),
  );
  assert.equal(starts(), 1, "one stopped by someone else isn't started");
  await units.remove({ instance });
});

test("this computer whose service here has gone says so at once: AgentOrg Mac's, or the one this machine runs", async (t) => {
  for (const mac of [true, false])
    await t.test(mac ? "AgentOrg Mac" : "the service this machine runs", async (t) => {
      const command = onPathThatSays(t);
      const { units, apply, local, asPerson, connected, macRecord, data } = await setup(t, {
        service: false,
        path: command.bin,
        mac,
      });
      const app = await standIn(t, {}, { mcp: true });
      const folder = mac ? macRecord : data;
      const alive = recordIn(t, folder, app);
      const made = await apply(local("terminal"));
      await connected(made.instance);
      const held = await asPerson(made.capability?.actor as string);
      // It quits: its record stays, naming a process that has gone.
      alive.kill();
      await once(alive, "exit");
      const words = mac
        ? "The AgentOrg app isn't open on this Mac. Open it to use this computer."
        : "No AgentComputer is running on this machine. Start it with agentcomputer up.";
      await until(async () => (await held.call.state({})).detail === words, 3000);
      const status = await units.status({ instance: made.instance });
      assert.equal(status.state, "down");
      assert.ok(status.connections.every((one) => one.state === "down" && one.detail === words));
      // Open again, it is connected again; nothing of AgentComputer was started meanwhile.
      recordIn(t, folder, app);
      await until(async () => (await held.call.state({})).state === "connected", 3000);
      assert.equal(command.ran(), false);
      await units.remove({ instance: made.instance });
    });
});

test("a service here that goes and comes back: its computer is said gone, then reached again at once, never in a connection's own words", async (t) => {
  // A connection waits 20 s before it tries again: only being told makes it in time.
  const { units, apply, local, asPerson, connected, data } = await setup(t, {
    service: false,
    firstDelayMs: 20_000,
  });
  const app = await standIn(t, {}, { mcp: true });
  let alive = recordIn(t, data, app);
  const made = await apply(local("terminal"));
  const { instance } = made;
  await connected(instance);
  const held = await asPerson(made.capability?.actor as string);
  /** Every word the capability and the unit's status said, read every 100 ms until `done`. */
  const said = new Set<string>();
  let done = false;
  t.after(() => {
    done = true;
  });
  const sampling = (async () => {
    while (!done) {
      const read = await Promise.all([held.call.state({}), units.status({ instance })]).catch(
        () => undefined,
      );
      const [stands, status] = read ?? [];
      for (const one of [
        stands?.detail,
        status?.detail,
        ...(status?.connections ?? []).map((c) => c.detail),
      ])
        if (one) said.add(one);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  })();
  // It goes, as `agentcomputer down` makes it: its record names a process gone, and nothing
  // answers at its address.
  alive.kill();
  await once(alive, "exit");
  app.stop();
  const GONE = "No AgentComputer is running on this machine. Start it with agentcomputer up.";
  await until(async () => (await held.call.state({})).detail === GONE);
  await until(async () =>
    (await units.status({ instance })).connections.every((one) => one.state === "down"),
  );
  // Its words say down at once; its connection itself finds out at its next ping, each 200 ms:
  // gone for a second, it has, and has to be made again.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  // Back at the same address, as `agentcomputer up` makes it.
  await app.listenAgain();
  alive = recordIn(t, data, app);
  // In about a second; well before its own wait of 20 s, however slow the machine.
  await until(async () => (await units.status({ instance })).state === "connected", 10_000);
  done = true;
  await sampling;
  // Only the computer's own words were said meanwhile.
  assert.ok(
    [...said].every((one) => one === GONE || one === "Its computer is being reached again."),
    [...said].join(" | "),
  );
  await units.remove({ instance });
});

test("a service here started again on another port: its computer's tools come back within seconds, with nothing reading how it stands", async (t) => {
  // A connection waits 20 s before it tries again, and asks its server only each minute: only the
  // service coming back makes it in time.
  const { apply, local, asAgent, connected, data } = await setup(t, {
    service: false,
    firstDelayMs: 20_000,
    pingEveryMs: 60_000,
  });
  const app = await standIn(t, {}, { mcp: true });
  let alive = recordIn(t, data, app);
  const made = await apply(local("terminal"));
  await connected(made.instance);
  const tools = await asAgent(made.connections[0]?.connection as string);
  const echoes = () =>
    tools.call({ name: "echo", arguments: {} }).then(
      (answer) => !answer.failed && answer.output.includes("echoed"),
      () => false,
    );
  assert.ok(await echoes());
  // It goes, and comes back on another port, as the AgentOrg app starts its service again: its
  // connection hasn't noticed, and is still taken for connected.
  alive.kill();
  await once(alive, "exit");
  app.stop();
  const apiUrl = await app.listenAgain(true);
  const back = Date.now();
  alive = recordIn(t, data, { apiUrl, apiKey: app.apiKey });
  // With nothing asked of it, neither a call nor how it stands, it is connected again there, well
  // before its own wait of 20 s or its ping each minute, however slow the machine; and once
  // connected, its tool answers there.
  await until(
    () =>
      app.asked.some(
        (one) => one.at >= back && one.path.endsWith("/mcp") && one.body?.method === "initialize",
      ),
    15_000,
  );
  await until(echoes, 15_000);
});

test("a computer made before today's words says in its status what it is in them; one made now doesn't", async (t) => {
  const { apply, units, dir, restart } = await setup(t, { service: false });
  const there = await standIn(t);
  const away = { kind: "new", made: "remote", address: there.apiUrl, access: "files" };
  const { instance, capability } = await apply(away, { token: there.apiKey });
  assert.equal((await units.status({ instance })).now, undefined, "made in today's words");
  assert.deepEqual(capability?.rows?.where, [
    { label: "Computer", value: new URL(there.apiUrl).host, note: "At another address" },
  ]);
  // As kept by a version before: with no words, or with the words before its page showed who is
  // acting on it, the answers it was made with.
  for (const words of [undefined, 1]) {
    const file = JSON.parse(readFileSync(join(dir, "instances.json"), "utf8"));
    file[instance].words = words;
    writeFileSync(join(dir, "instances.json"), JSON.stringify(file));
    await restart();
    // Its folder the service made, which goes with it, isn't an answer.
    assert.deepEqual((await units.status({ instance })).now, {
      values: {
        kind: "new",
        made: "remote",
        address: there.apiUrl,
        access: "files",
        browser: false,
      },
      rows: {
        where: [
          { label: "Computer", value: new URL(there.apiUrl).host, note: "At another address" },
        ],
        workspace: [
          { label: "Reaches", value: "Files" },
          { label: "Browser", value: "None" },
        ],
      },
    });
  }
  await units.remove({ instance });
});

test("a container from before with a folder of yours says so in today's words", async (t) => {
  const { units, dir, data, root, hub, restart } = await setup(t, { service: false });
  const kept = join(root, "Agents", "Scout");
  mkdirSync(kept, { recursive: true });
  // As 0.0.13 made it, and as the service says of it now: a container, with that folder mounted.
  const here = await standIn(t, {
    old: {
      computerID: "old",
      name: "Scout's computer",
      state: "running",
      access: "files",
      isolation: "container",
      attached: false,
      browser: true,
      workspace: kept,
      metadata: { agent: "act_scout" },
      surfaces: [],
      endpoints: { computer: "http://127.0.0.1:9/mcp" },
    },
  });
  const alive = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"]);
  t.after(() => alive.kill());
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, "server.json"), JSON.stringify({ url: here.apiUrl, pid: alive.pid }));
  writeFileSync(join(data, "control-token"), here.apiKey);
  const link = await hub.createActor({ name: "Scout's computer" });
  writeFileSync(
    join(dir, "instances.json"),
    JSON.stringify({
      computer_old: {
        agent: "act_scout",
        links: [
          {
            slot: "computer",
            actor: link.actorId,
            credential: link.credential,
            url: "http://127.0.0.1:9/mcp",
          },
        ],
        computer: { id: "old", token: "its-own-token", service: { local: true } },
      },
    }),
  );
  await restart();
  assert.deepEqual((await units.status({ instance: "computer_old" })).now, {
    values: { kind: "new", made: "container", access: "files", browser: true },
    rows: {
      where: [{ label: "Computer", value: "A container", note: "Made for it on this machine" }],
      workspace: [
        {
          label: "Its work happens in",
          value: kept,
          path: true,
          note: "A folder of yours, kept from before",
        },
        { label: "Reaches", value: "Files" },
        { label: "Browser", value: "Its own browser" },
      ],
    },
  });
});
