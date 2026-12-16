import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { paths } from "@agentorg/computer-contract/schema";
import { defineActor } from "@agentorg/sdk";
import { tools } from "@agentorg/sdk/interfaces";
import { createTestContext } from "@agentorg/sdk/testing";
import {
  agentDigest,
  fileTools,
  folderFor,
  permitFile,
} from "../packages/connector/src/desktop-access.ts";
import { type Attach, attachFolder } from "../packages/connector/src/desktop-attach.ts";
import { desktopProvider } from "../packages/connector/src/desktop-unit.ts";

test("the work folder admits only flat files and the three advertised operations", () => {
  assert.deepEqual(
    fileTools.map((tool) => tool.name),
    ["list", "read", "edit"],
  );
  permitFile("list", {});
  permitFile("read", { path: "notes.txt", offset: 1 });
  const edit = { path: "new file.txt", old_text: "", new_text: "notes" };
  permitFile("edit", edit);
  for (const path of ["", ".", "..", "/outside", "~/x", "../x", "d/x", "d\\x", "x\0y"]) {
    assert.throws(() => permitFile("read", { path }));
    assert.throws(() => permitFile("edit", { ...edit, path }));
  }
  assert.throws(() => permitFile("list", { path: "." }));
  assert.throws(() => permitFile("read", { path: "a", workspace: "other" }));
  assert.throws(() => permitFile("read", { path: "a", offset: 0 }));
  for (const name of ["search", "exec_command", "browser", "web", "live", "upload"]) {
    assert.throws(() => permitFile(name, {}));
  }
});

test("only the service's physical folder for the scoped agent is admitted", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "work-folders-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const digest = agentDigest("root", "agent");
  const own = join(root, digest);
  const sibling = join(root, "sibling");
  mkdirSync(sibling, { mode: 0o700 });
  assert.throws(() => folderFor(root, digest, sibling));
  assert.throws(() => folderFor(root, "../sibling", sibling));
  symlinkSync(sibling, own);
  assert.throws(() => folderFor(root, digest, own));
  rmSync(own);
  mkdirSync(own, { mode: 0o700 });
  const verify = folderFor(root, digest, own);
  verify();
  renameSync(own, join(root, "previous"));
  mkdirSync(own, { mode: 0o700 });
  assert.throws(verify);
});

test("only Setup can add the work folder and loss during lookup blocks issuance", async () => {
  const { provider, hub: ctx, stop, state, grants } = setup();
  await ctx.start();
  const call = (method: string, input = {}, caller = "manager") =>
    ctx.call("provider", method, input, caller);
  assert.deepEqual(await ctx.call("capabilities", "capabilities", {}), { capabilities: [] });
  await assert.rejects(
    ctx.call(
      "capabilities",
      "mount",
      {
        agent: "agent",
        capability: "computer",
        arguments: {},
      },
      "manager",
    ),
  );
  assert.deepEqual(await call("units", {}, "other"), { units: [] });
  const offer = (await call("units")) as {
    units: Array<{ id: string; once: boolean; form: unknown[] }>;
  };
  assert.deepEqual(
    offer.units.map(({ id, once, form }) => ({ id, once, form })),
    [{ id: "work-folder", once: true, form: [] }],
  );
  const unit = "work-folder";
  const apply = { agent: "a", unit, name: "Work folder", values: {}, secrets: {}, needs: {} };
  const check = { unit, values: {}, secrets: [] };
  assert.deepEqual(await call("check", check), { problems: [] });
  await assert.rejects(call("apply", apply, "other"));
  await assert.rejects(call("apply", { ...apply, agent: "person" }));
  await assert.rejects(call("apply", { ...apply, unit: "web" }));
  for (const key of ["workspace", "address", "browser", "screen", "access"]) {
    const values = { [key]: "other" };
    const checked = (await call("check", { ...check, values })) as { problems: unknown[] };
    assert.equal(checked.problems.length, 1);
    await assert.rejects(call("apply", { ...apply, values }));
  }
  await assert.rejects(call("apply", { ...apply, secrets: { token: "unused" } }));
  await assert.rejects(call("apply", { ...apply, needs: { computer: "unused" } }));
  assert.equal(state.lookups, 0);
  state.withdrawOnLookup = true;
  await assert.rejects(call("apply", apply));
  assert.deepEqual([state.lookups, state.created, grants.length], [1, 0, 0]);
  assert.deepEqual(await call("units"), { units: [] });
  state.ready = true;
  await assert.rejects(call("status", { instance: "old" }));
  await assert.rejects(call("remove", { instance: "old" }));
  await assert.rejects(call("live", { instance: "old", surface: "screen", mode: "watch" }));
  stop.abort();
  await provider.close();
  assert.deepEqual(await call("units"), { units: [] });
});

test("a replacement enrollment or agent has a different work folder", () => {
  assert.equal(
    agentDigest("root", "agent"),
    createHash("sha256").update('["root","agent"]').digest("hex"),
  );
  assert.notEqual(agentDigest("root", "agent"), agentDigest("root2", "agent"));
  assert.notEqual(agentDigest("root", "agent"), agentDigest("root", "other"));
  assert.notEqual(agentDigest("a:b", "c"), agentDigest("a", "b:c"));
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function setup(hold?: Promise<void>) {
  const stop = new AbortController();
  const assigned = new Set(["a", "b"]);
  const children: ReturnType<typeof child>[] = [];
  const grants: { digest: string; id: string; signal: AbortSignal }[] = [];
  const requested = deferred<void>();
  const complete = deferred<string>();
  const retirement = deferred<void>();
  const state = {
    ready: true,
    manager: "manager",
    withdrawOnLookup: false,
    lookups: 0,
    created: 0,
  };
  const joining = deferred<void>();
  function child(methods: Parameters<Parameters<typeof desktopProvider>[1]>[1]) {
    const closed = deferred<void>();
    const peer = createTestContext(
      defineActor({
        slots: {},
        exports: { tools },
        start(ctx) {
          ctx.exports.tools.implement(methods);
        },
      }),
    );
    return {
      start: () => peer.start(),
      list: (agent: string) => peer.call("tools", "list", {}, agent),
      call: (agent: string, name = "list", args = {}) =>
        peer.call("tools", "call", { name, arguments: args }, agent),
      closed: closed.promise,
      close: () => closed.resolve(),
    };
  }
  const provider = desktopProvider(
    {
      hubUrl: "unused",
      actorId: "root",
      credential: "unused",
      signal: stop.signal,
      ready: (caller) => state.ready && (!caller || caller === state.manager),
      service: {
        port: 41234,
        apiKey: "unused",
        workspaces: "unused",
        grant(digest, id, signal) {
          grants.push({ digest, id, signal });
          requested.resolve();
          return { folder: complete.promise, retired: retirement.promise };
        },
      },
    },
    async (_, methods) => {
      const peer = child(methods);
      await peer.start();
      children.push(peer);
      joining.resolve();
      await hold;
      return peer;
    },
  );
  const hub = createTestContext(provider.definition);
  hub.bind("actors", {
    get({ actorId }) {
      state.lookups++;
      if (state.withdrawOnLookup) state.ready = false;
      if (!assigned.has(actorId)) throw new Error("withdrawn");
      return { actorId, name: "agent", state: "running", package: "external", connected: true };
    },
    create: () => ({ actorId: `child${++state.created}`, credential: "unused" }),
  });
  const apply = async (agent: string) => {
    const reply = (await hub.call(
      "provider",
      "apply",
      {
        unit: "work-folder",
        agent,
        name: "Work folder",
        values: {},
        secrets: {},
        needs: {},
      },
      "manager",
    )) as { instance: string; connections: { connection: string; slot: string }[] };
    assert.equal(reply.connections.length, 1);
    assert.equal(reply.connections[0]?.slot, "work_folder");
    assert.notEqual(reply.connections[0]?.connection, reply.instance);
    return {
      instance: reply.instance,
      peer: children.at(-1) as ReturnType<typeof child>,
      remove: (caller = "manager") =>
        hub.call("provider", "remove", { instance: reply.instance }, caller),
    };
  };
  return {
    provider,
    hub,
    stop,
    assigned,
    apply,
    grants,
    complete,
    retirement,
    requested,
    joining,
    children,
    state,
  };
}

test("only the selected agent can request access and removing it retires a pending grant", async () => {
  const { provider, hub, apply, grants, requested, complete, retirement } = setup();
  await hub.start();
  const a = await apply("a");
  const b = await apply("b");
  await assert.rejects(apply("a"));
  await assert.rejects(a.remove("a"));
  await a.peer.list("a");
  await assert.rejects(a.peer.call("b"));
  await assert.rejects(a.peer.call("a", "search"));
  await assert.rejects(a.peer.call("a", "read", { path: "/outside" }));
  assert.equal(grants.length, 0);
  const call = assert.rejects(a.peer.call("a"));
  await requested.promise;
  assert.equal(grants.length, 1);
  assert.equal(grants[0]?.digest, agentDigest("root", "a"));
  assert.equal(grants[0]?.id, "child1");
  let removed = false;
  const removing = a.remove().then(() => {
    removed = true;
  });
  await a.peer.closed;
  assert.equal(grants[0]?.signal.aborted, true);
  complete.resolve("unused");
  await call;
  await b.peer.list("b");
  await assert.rejects(apply("a"));
  assert.equal(removed, false);
  retirement.resolve();
  await removing;
  await assert.rejects(a.peer.call("a"));
  const next = await apply("a");
  await next.peer.list("a");
  await b.peer.list("b");
  assert.equal(grants.length, 1);
  await provider.close();
});

test("assignment and child loss do not restore old tools on reappearance", async () => {
  const { provider, hub, assigned, apply, grants, stop } = setup();
  await hub.start();
  const a = await apply("a");
  const b = await apply("b");
  assigned.delete("a");
  await assert.rejects(a.peer.call("a"));
  assigned.add("a");
  await assert.rejects(a.peer.list("a"));
  await b.peer.list("b");
  b.peer.close();
  await b.peer.closed;
  await assert.rejects(b.peer.list("b"));
  stop.abort();
  await Promise.all([provider.close(), provider.close()]);
  assert.equal(grants.length, 0);
});

test("management loss while joining retires the late child without publishing a unit", async () => {
  const hold = deferred<void>();
  const { hub, apply, provider, children, joining, grants } = setup(hold.promise);
  await hub.start();
  const refused = assert.rejects(apply("a"));
  await joining.promise;
  hub.unbind("actors");
  assert.equal(provider.signal.aborted, true);
  const closed = provider.close();
  hold.resolve();
  await Promise.all([closed, refused]);
  assert.equal(children.length, 1);
  const [child] = children;
  assert.ok(child);
  await child.closed;
  await assert.rejects(child.call("a"));
  assert.equal(grants.length, 0);
});

test("a replacement manager channel cannot inherit a still-bound grant", async () => {
  const { hub, apply, provider, grants } = setup();
  await hub.start();
  const a = await apply("a");
  await a.peer.list("a");
  hub.usable("actors");
  assert.equal(provider.signal.aborted, true);
  await assert.rejects(a.peer.list("a"));
  await assert.rejects(apply("b"));
  await provider.close();
  assert.equal(grants.length, 0);
});

for (const via of ["Off", "root loss", "child loss"] as const) {
  test(`${via} fences work immediately and drains the exact late grant`, async () => {
    const { provider, hub, apply, grants, requested, complete, retirement, stop } = setup();
    await hub.start();
    const a = await apply("a");
    const call = assert.rejects(a.peer.call("a"));
    await requested.promise;
    if (via === "Off") stop.abort();
    else if (via === "root loss") hub.unbind("actors");
    else a.peer.close();
    await a.peer.closed;
    await assert.rejects(a.peer.call("a"));
    assert.equal(grants[0]?.signal.aborted, true);
    complete.resolve("unused");
    await call;
    let drained = false;
    const closing =
      via === "child loss"
        ? Promise.resolve()
        : provider.close().then(() => {
            drained = true;
          });
    await assert.rejects(apply("a"));
    assert.equal(drained, false);
    retirement.resolve();
    await closing;
    if (via === "child loss") {
      await new Promise<void>((done) => setImmediate(done));
      const next = await apply("a");
      await next.peer.list("a");
      await provider.close();
    } else assert.equal(drained, true);
    assert.equal(grants.length, 1);
  });
}

test("a retired child accepts exact Remove retries until a successor is installed", async () => {
  const { provider, hub, apply, assigned, requested, complete, retirement, grants } = setup();
  await hub.start();
  const a = await apply("a");
  const b = await apply("b");
  const call = assert.rejects(a.peer.call("a"));
  await requested.promise;
  a.peer.close();
  await a.peer.closed;
  complete.resolve("unused");
  await call;
  retirement.resolve();
  await new Promise<void>((done) => setImmediate(done));
  await assert.rejects(a.remove("a"));
  assert.deepEqual(await a.remove(), {});
  assigned.delete("a");
  await assert.rejects(apply("a"));
  assigned.add("a");
  assert.deepEqual(await a.remove(), {});
  const next = await apply("a");
  await assert.rejects(a.remove());
  await next.peer.list("a");
  await b.peer.list("b");
  assert.equal(grants.length, 1);
  await provider.close();
});

test("a lost Remove reply can be confirmed only at its issuing root and manager", async () => {
  const { hub, provider, state, apply, grants } = setup();
  const other = setup();
  await Promise.all([hub.start(), other.hub.start()]);
  const a = await apply("a");
  await a.remove();
  await assert.rejects(other.hub.call("provider", "remove", { instance: a.instance }, "manager"));
  await assert.rejects(hub.call("provider", "remove", { instance: "unknown" }, "manager"));
  assert.deepEqual(await a.remove(), {});
  state.manager = "replacement";
  await assert.rejects(a.remove("replacement"));
  await assert.rejects(a.remove());
  assert.equal(grants.length, 0);
  await Promise.all([provider.close(), other.provider.close()]);
});

for (const loss of ["manager", "root"] as const) {
  test(`Remove rechecks the ${loss} after waiting for retirement`, async () => {
    const { provider, hub, apply, requested, complete, retirement, state } = setup();
    await hub.start();
    const a = await apply("a");
    const call = assert.rejects(a.peer.call("a"));
    await requested.promise;
    const refused = assert.rejects(a.remove());
    await a.peer.closed;
    if (loss === "root") hub.unbind("actors");
    else state.manager = "replacement";
    complete.resolve("unused");
    retirement.resolve();
    await Promise.all([call, refused]);
    await assert.rejects(a.remove("replacement"));
    await provider.close();
  });
}

test("failed retirement cannot acknowledge removal or admit another grant", async () => {
  const { provider, hub, apply, requested, complete, retirement } = setup();
  await hub.start();
  const a = await apply("a");
  const call = assert.rejects(a.peer.call("a"));
  await requested.promise;
  const refused = assert.rejects(a.remove());
  await a.peer.closed;
  complete.resolve("unused");
  retirement.reject(new Error("unconfirmed"));
  await Promise.all([call, refused]);
  await assert.rejects(a.remove());
  await assert.rejects(apply("a"));
  await assert.rejects(provider.close());
});

// The connector only knows the SDK. At this boundary the narrower outbound
// body must fit the schema, and the success projection must match both ways.
type Operation = paths[keyof Attach]["post"];
type Projection = Attach[keyof Attach]["post"];
type RequestBody = Operation["requestBody"]["content"]["application/json"];
type Success = Operation["responses"][201]["content"]["application/json"];
type Body = Projection["requestBody"]["content"]["application/json"];
type Created = Projection["responses"][201]["content"]["application/json"];
type Fits<Expected, Actual extends Expected> = Actual;
type _Request = Fits<RequestBody, Body>;
type _Response = [Fits<Created, Success>, Fits<Success, Created>];

// The real typed request builder with a fully inert transport.
const service = { port: 41234, apiKey: "unused" };
const target = "http://127.0.0.1:41234/v1/computers/attach";
const child = "act_0123456789abcdef";
const workspace = "/synthetic/work-folder";

function accepted() {
  const computerID = "c_0123456789abcdef01";
  const response = Response.json(
    {
      computerID,
      attached: true,
      screen: false,
      browser: false,
      workspace,
      access: "files",
      state: "running",
      metadata: { grant: child },
      accessToken: "unused",
      endpoints: {
        computer: `http://127.0.0.1:41234/v1/computers/${computerID}/mcp/computer`,
        browser: null,
        screen: null,
      },
    },
    { status: 201 },
  );
  Object.defineProperty(response, "url", { value: target });
  return response;
}

test("attachment uses only the current service and cannot follow a redirect", async (t) => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async (request: Request) => {
    requests++;
    assert.equal(request.url, target);
    assert.equal(request.redirect, "error");
    assert.equal(request.method, "POST");
    assert.deepEqual(await request.json(), {
      access: "files",
      browser: false,
      screen: false,
      metadata: { grant: child },
      workspace,
    });
    if (requests === 1) return Response.redirect("http://127.0.0.1:41235/", 302);
    return accepted();
  });
  const attempt = () =>
    attachFolder(service, child, workspace, new AbortController().signal, () => {});
  await assert.rejects(attempt());
  assert.equal(requests, 1);
  await attempt();
  assert.equal(requests, 2);
});

for (const cause of ["withdrawal", "deadline"] as const) {
  test(`a stalled attachment is aborted on ${cause}`, async (t) => {
    const stop = new AbortController();
    const deadline = new AbortController();
    const sent = deferred<void>();
    t.mock.method(AbortSignal, "timeout", (ms: number) => {
      assert.ok(ms > 0 && ms <= 5000);
      return deadline.signal;
    });
    t.mock.method(globalThis, "fetch", (request: Request) => {
      sent.resolve();
      return new Promise<Response>((_, reject) => {
        request.signal.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
      });
    });
    const call = attachFolder(service, child, workspace, stop.signal, () => {});
    await sent.promise;
    (cause === "deadline" ? deadline : stop).abort();
    await assert.rejects(call);
  });
}

test("late success cannot hand an endpoint to a withdrawn grant", async (t) => {
  const stop = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    stop.abort();
    return accepted();
  });
  await assert.rejects(attachFolder(service, child, workspace, stop.signal, () => {}));
});
