// The connector against a real Hub and a real AgentComputer: this repository's own service, on a
// port and in a folder of each test's own. AgentOrg's tests of the connector, in their order, in
// four files so that none nears Node 22's limit for one file; this is the first: the form, making
// a computer, and starting a service.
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
  // The page is given whole: the browser is in the container, where this machine's own addresses
  // aren't reached, and this computer has no terminal to serve one from inside it.
  const page = `data:text/html,${encodeURIComponent("<title>A page</title><p>Words only a browser could fetch.</p>")}`;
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
    arguments: { url: page },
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
