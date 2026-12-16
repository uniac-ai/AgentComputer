import assert from "node:assert/strict";
import { once } from "node:events";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createAgentExec } from "@agentorg/exec";
import { connectHttp } from "../packages/exec/test/clients.ts";
import { workFolder } from "../src/work-folder.ts";
import { WorkFolders } from "../src/work-folders.ts";

const subject = "a".repeat(64);
const agent = `act_${"1".repeat(16)}`;
const sibling = `act_${"2".repeat(16)}`;

function setup(t: test.TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ac-desktop-")));
  const parent = join(home, "computer");
  mkdirSync(parent, { mode: 0o700 });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, parent };
}

test("grant or attach never creates a new identity for an unmarked or orphaned directory", (t) => {
  const { parent } = setup(t);
  assert.throws(() => workFolder(parent, "../not-an-identity"));
  const value = workFolder(parent, subject);
  const record = `${value.path}.identity`;
  const info = readFileSync(record);
  rmSync(record);
  assert.throws(() => workFolder(parent, subject));
  writeFileSync(record, info, { mode: 0o600 });
  assert.throws(() => value.check());
  rmSync(value.path, { recursive: true });
  assert.throws(() => workFolder(parent, subject));
});

test("an issued identity must match the actual worker descriptor before use", (t) => {
  const { home, parent } = setup(t);
  const first = workFolder(parent, subject);
  const next = workFolder(parent, "b".repeat(64));
  const genuine = lstatSync(first.path, { bigint: true });
  const different = lstatSync(next.path, { bigint: true });
  first.check(genuine);
  // The name still passes validation, but the open descriptor is for a different directory.
  assert.throws(() =>
    createAgentExec({
      workspace: next.path,
      level: "files",
      folder: {
        program: join(home, "unreached"),
        signal: new AbortController().signal,
        check: first.check,
      },
    }),
  );
  assert.throws(() => first.check(genuine));
  next.check(different);
});

for (const part of ["parent", "container", "workspace", "marker"] as const) {
  test(`a changed ${part} permanently retires its grant on observation`, (t) => {
    const { home, parent } = setup(t);
    const value = workFolder(parent, subject);
    const target = {
      parent,
      container: join(parent, "workspaces"),
      workspace: value.path,
      marker: `${value.path}.identity`,
    }[part];
    const previous = join(home, "old");
    renameSync(target, previous);
    symlinkSync(previous, target);
    assert.throws(() => value.check());
    rmSync(target);
    renameSync(previous, target);
    assert.throws(() => value.check());
    const fresh = workFolder(parent, subject);
    fresh.check();
    assert.equal(value.path, fresh.path);
  });
}

test("the service checks a single reserved identity before it looks up an attachment", async (t) => {
  const { home, parent } = setup(t);
  const folders = new WorkFolders(parent, join(home, "unreached"), "test");
  const workspace = join(parent, "workspaces", subject);
  const input = {
    access: "files" as const,
    workspace,
    browser: false as const,
    screen: false,
    metadata: { grant: agent },
  };
  assert.throws(() => folders.admit("unknown", input));
  assert.deepEqual(await folders.offer().then((o) => o.capabilities.map((c) => c.ready)), [false]);
  folders.grant(agent, subject);
  for (const patch of [
    { workspace: home },
    { access: "terminal" as const },
    { browser: true },
    { screen: true },
    { timeout: 1 },
    { metadata: { grant: sibling } },
  ])
    assert.throws(() => folders.admit("refused", { ...input, ...patch }));
  folders.admit("computer", input);
  assert.throws(() => folders.admit("duplicate", input));
  assert.throws(() => folders.grant(sibling, subject));
  await folders.retire(agent);
  assert.throws(() => folders.grant(agent, subject));
  folders.grant(`act_${"3".repeat(16)}`, subject);
  folders.close();
  assert.throws(() => folders.grant(`act_${"4".repeat(16)}`, "f".repeat(64)));
});

for (const part of ["parent", "marker"] as const) {
  test(`a prepared edit cannot commit after ${part} replacement, even if restored`, async (t) => {
    const { home, parent } = setup(t);
    const issued = workFolder(parent, subject);
    const sibling = workFolder(parent, "b".repeat(64));
    const file = join(issued.path, "notes");
    writeFileSync(file, "before");
    const target = part === "parent" ? parent : `${issued.path}.identity`;
    const saved = join(home, "saved");
    let interrupted = false;
    const exec = createAgentExec({
      workspace: issued.path,
      level: "files",
      folder: {
        program: fileURLToPath(new URL("./desktop-worker.js", import.meta.url)),
        signal: new AbortController().signal,
        check(pin) {
          if (
            !interrupted &&
            readdirSync(issued.path).some((name) => name.startsWith(".agentexec-"))
          ) {
            interrupted = true;
            renameSync(target, saved);
            if (part === "marker") writeFileSync(target, readFileSync(saved), { mode: 0o600 });
            else mkdirSync(target, { mode: 0o700 });
          }
          issued.check(pin);
        },
      },
    });
    const server = createServer((req, res) => void exec.handle(req, res));
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    try {
      const client = await connectHttp(`http://127.0.0.1:${port}/mcp`, "-");
      try {
        const result = await client.call("edit", {
          path: "notes",
          old_text: "before",
          new_text: "after",
        });
        assert.equal(result.isError, true);
        assert.ok(interrupted);
        rmSync(target, { recursive: true });
        renameSync(saved, target);
        assert.equal((await client.call("read", { path: "notes" })).isError, true);
      } finally {
        await client.close();
      }
    } finally {
      await exec.close();
      await new Promise<void>((done) => server.close(() => done()));
    }
    assert.equal(readFileSync(file, "utf8"), "before");
    assert.deepEqual(readdirSync(issued.path), ["notes"]);
    assert.deepEqual(readdirSync(sibling.path), []);
  });
}
