// What any client of AgentExec can rely on, the second of its two files: sessions, the file tools,
// edits, reading, and a connection that closes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CLIENTS, type McpClient, textUntil } from "./clients.ts";
import { fields } from "./conformance-setup.ts";

for (const [name, connect] of Object.entries(CLIENTS)) {
  const setup = async (t: test.TestContext, level = "terminal") => {
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), "agentexec-")));
    const client: McpClient = await connect(workspace, level);
    t.after(async () => {
      await client.close();
      rmSync(workspace, { recursive: true, force: true });
    });
    const exec = async (args: Record<string, unknown>) =>
      fields(await client.call("exec_command", args));
    const stdin = async (args: Record<string, unknown>) =>
      fields(await client.call("write_stdin", args));
    return { workspace, client, exec, stdin };
  };

  test(`${name}: two sessions don't collide, and an unknown one is refused`, async (t) => {
    const { exec, stdin, client } = await setup(t);
    const [one, two] = await Promise.all([
      exec({ cmd: "cat", yield_time_ms: 250 }),
      exec({ cmd: "cat", yield_time_ms: 250 }),
    ]);
    assert.notEqual(one.session_id, two.session_id);
    const typed = (session_id: string, chars: string) =>
      textUntil(
        client,
        client.call("write_stdin", { session_id, chars, yield_time_ms: 2000 }),
        chars,
      );
    const [a, b] = await Promise.all([
      typed(one.session_id, "first\n"),
      typed(two.session_id, "second\n"),
    ]);
    assert.equal(a, "first\n");
    assert.equal(b, "second\n");
    const unknown = await client.call("write_stdin", { session_id: "s_000000" });
    assert.equal(unknown.isError, true);
    for (const session_id of [one.session_id, two.session_id])
      await stdin({ session_id, chars: "\u0004", yield_time_ms: 5000 });
  });

  test(`${name}: list_sessions gives a command's id, and write_stdin takes it`, async (t) => {
    const { exec, stdin, client } = await setup(t);
    const none = await client.call("list_sessions", {});
    assert.deepEqual(none, { text: "No sessions.", isError: false });
    await exec({ cmd: "cat", yield_time_ms: 250 });
    const listed = await client.call("list_sessions", {});
    assert.equal(listed.isError, false);
    const match =
      /^session_id: (s_\S+)\nstarted_by: agent\nsince: \S+\nexit_code: running\ncmd: cat$/.exec(
        listed.text,
      );
    assert.ok(match, listed.text);
    const session_id = match[1] as string;
    assert.equal(
      (await stdin({ session_id, chars: "found\n\u0004", yield_time_ms: 5000 })).text,
      "found\n",
    );
    assert.match((await client.call("list_sessions", {})).text, /\nexit_code: 0\ncmd: cat$/);
  });

  for (const [level, tools] of [
    ["read", ["list", "read", "search"]],
    ["files", ["edit", "list", "read", "search"]],
    [
      "terminal",
      ["edit", "exec_command", "list", "list_sessions", "read", "search", "write_stdin"],
    ],
  ] as const)
    test(`${name}: the ${level} level offers its tools and no others`, async (t) => {
      const { client } = await setup(t, level);
      assert.deepEqual((await client.tools()).sort(), [...tools]);
    });

  test(`${name}: file tools stay inside the workspace, following links`, async (t) => {
    const { client, workspace } = await setup(t, "files");
    const outside = realpathSync(mkdtempSync(`${workspace}-outside-`));
    t.after(() => rmSync(outside, { recursive: true, force: true }));
    writeFileSync(join(outside, "secret.txt"), "needle\n");
    writeFileSync(join(workspace, "own.txt"), "needle\n");
    mkdirSync(join(workspace, "sub"));
    symlinkSync(join(outside, "secret.txt"), join(workspace, "file-link"));
    symlinkSync(outside, join(workspace, "folder-link"));
    symlinkSync(join(workspace, "own.txt"), join(workspace, "inner-link"));
    symlinkSync(join(outside, "not-yet.txt"), join(workspace, "dangling-link"));

    const blocked = [
      ["read", { path: join(outside, "secret.txt") }],
      ["read", { path: "../" }],
      ["read", { path: "file-link" }],
      ["read", { path: "folder-link/secret.txt" }],
      ["list", { path: outside }],
      ["list", { path: "folder-link" }],
      ["search", { pattern: "needle", path: outside }],
      ["search", { pattern: "needle", path: "folder-link" }],
      ["edit", { path: join(outside, "secret.txt"), old_text: "needle", new_text: "x" }],
      ["edit", { path: "file-link", old_text: "needle", new_text: "x" }],
      ["edit", { path: "folder-link/new.txt", old_text: "", new_text: "x" }],
      ["edit", { path: "dangling-link", old_text: "", new_text: "x" }],
      ["edit", { path: join(outside, "new.txt"), old_text: "", new_text: "x" }],
    ] as const;
    for (const [tool, args] of blocked) {
      const refused = await client.call(tool, args);
      assert.equal(refused.isError, true, `${tool} ${JSON.stringify(args)}: ${refused.text}`);
      assert.match(refused.text, /outside the workspace/);
    }
    assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "needle\n");
    assert.deepEqual(readdirSync(outside), ["secret.txt"]);

    // Inside is fine, by any name, and a search doesn't follow a link out.
    assert.equal((await client.call("read", { path: "inner-link" })).isError, false);
    assert.equal((await client.call("read", { path: join(workspace, "own.txt") })).isError, false);
    assert.equal((await client.call("read", { path: "sub/../own.txt" })).isError, false);
    assert.equal((await client.call("search", { pattern: "needle" })).text, "own.txt:1:needle");
    const made = await client.call("edit", { path: "sub/new.txt", old_text: "", new_text: "x" });
    assert.equal(made.isError, false, made.text);
  });

  test(`${name}: an edit changes nothing at the read level`, async (t) => {
    const { client, workspace } = await setup(t, "read");
    writeFileSync(join(workspace, "a.txt"), "one\n");
    const attempt = await client
      .call("edit", { path: "a.txt", old_text: "one", new_text: "two" })
      .catch((error: unknown) => ({ text: String(error), isError: true }));
    assert.equal(attempt.isError, true);
    assert.equal(readFileSync(join(workspace, "a.txt"), "utf8"), "one\n");
  });

  test(`${name}: an edit replaces exact text and answers with a diff`, async (t) => {
    const { client, workspace } = await setup(t);
    const file = join(workspace, "a.txt");
    writeFileSync(file, "one\ntwo\ntwo\n");
    // A mode the usual umask would cut, were the new file only made with it.
    chmodSync(file, 0o666);
    const done = await client.call("edit", { path: "a.txt", old_text: "one\n", new_text: "ONE\n" });
    assert.equal(done.isError, false);
    assert.match(done.text, /--- a\.txt/);
    assert.match(done.text, /-one\n\+ONE/);
    assert.equal(readFileSync(file, "utf8"), "ONE\ntwo\ntwo\n");
    assert.equal(statSync(file).mode & 0o777, 0o666);

    const twice = await client.call("edit", { path: "a.txt", old_text: "two", new_text: "x" });
    assert.equal(twice.isError, true);
    assert.match(twice.text, /2 times/);
    const absent = await client.call("edit", { path: "a.txt", old_text: "three", new_text: "x" });
    assert.equal(absent.isError, true);
    assert.equal(readFileSync(file, "utf8"), "ONE\ntwo\ntwo\n");

    const all = await client.call("edit", {
      path: "a.txt",
      old_text: "two",
      new_text: "2",
      replace_all: true,
    });
    assert.equal(all.isError, false);
    assert.equal(readFileSync(file, "utf8"), "ONE\n2\n2\n");

    const made = await client.call("edit", { path: "new.txt", old_text: "", new_text: "hi\n" });
    assert.equal(made.isError, false);
    assert.equal(readFileSync(join(workspace, "new.txt"), "utf8"), "hi\n");
    const refused = await client.call("edit", { path: "new.txt", old_text: "", new_text: "more" });
    assert.equal(refused.isError, true);
  });

  test(`${name}: read, list and search`, async (t) => {
    const { client, workspace } = await setup(t);
    writeFileSync(join(workspace, ".gitignore"), "skipped.txt\n");
    writeFileSync(join(workspace, "skipped.txt"), "needle\n");
    writeFileSync(join(workspace, "a.txt"), "l1\nneedle two\nl3\n");
    mkdirSync(join(workspace, "node_modules"));
    writeFileSync(join(workspace, "node_modules", "x.txt"), "needle\n");
    mkdirSync(join(workspace, "sub"));
    writeFileSync(join(workspace, "sub", "b.txt"), "a NEEDLE\n");

    const read = await client.call("read", { path: "a.txt", offset: 2, limit: 1 });
    assert.equal(read.text, "lines 2-2 of 4\n2\tneedle two");
    const missing = await client.call("read", { path: "nope.txt" });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /No such file/);

    const listed = await client.call("list", {});
    assert.deepEqual(listed.text.split("\n").slice(0, 2), ["node_modules/", "sub/"]);
    assert.ok(listed.text.includes("a.txt\t"));

    assert.equal((await client.call("search", { pattern: "needle" })).text, "a.txt:2:needle two");
    const any = await client.call("search", { pattern: "needle", ignore_case: true });
    assert.deepEqual(any.text.split("\n").sort(), ["a.txt:2:needle two", "sub/b.txt:1:a NEEDLE"]);
    const pattern = await client.call("search", { pattern: "^l\\d$", regex: true });
    assert.deepEqual(pattern.text.split("\n"), ["a.txt:1:l1", "a.txt:3:l3"]);
    // Taken as exact text unless asked: the dot is a dot.
    assert.equal((await client.call("search", { pattern: "l.$" })).text, "");
  });

  test(`${name}: read answers a picture as an image, and refuses one too large`, async (t) => {
    const { client, workspace } = await setup(t);
    const dot = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
      "base64",
    );
    // By how its bytes begin, whatever it is called.
    writeFileSync(join(workspace, "shot"), dot);
    assert.deepEqual(await client.call("read", { path: "shot" }), {
      text: "shot: image/png",
      isError: false,
      images: [{ mimeType: "image/png", data: dot.toString("base64") }],
    });
    for (const [start, mimeType] of [
      ["\xff\xd8\xff\xe0\0", "image/jpeg"],
      ["GIF89a\0", "image/gif"],
      ["RIFF\0\0\0\0WEBP\0", "image/webp"],
    ] as const) {
      writeFileSync(join(workspace, "picture"), Buffer.from(start, "latin1"));
      const read = await client.call("read", { path: "picture" });
      assert.equal(read.images?.[0]?.mimeType, mimeType);
    }
    // What only begins like one of them is a binary file like any other.
    writeFileSync(join(workspace, "sound.wav"), Buffer.from("RIFF\0\0\0\0WAVE\0", "latin1"));
    assert.equal(
      (await client.call("read", { path: "sound.wav" })).text,
      "sound.wav is a binary file.",
    );

    // The largest that is answered, and one byte more.
    const most = 3 * 1024 * 1024;
    writeFileSync(
      join(workspace, "large.png"),
      Buffer.concat([dot, Buffer.alloc(most - dot.length)]),
    );
    assert.equal(
      (await client.call("read", { path: "large.png" })).images?.[0]?.data.length,
      (most / 3) * 4,
    );
    writeFileSync(
      join(workspace, "larger.png"),
      Buffer.concat([dot, Buffer.alloc(most - dot.length + 1)]),
    );
    assert.deepEqual(await client.call("read", { path: "larger.png" }), {
      text: `larger.png is too large to read as a picture: ${(most + 1).toLocaleString("en-US")} bytes, and the most is ${most.toLocaleString("en-US")}.`,
      isError: true,
    });

    const edited = await client.call("edit", { path: "shot", old_text: "a", new_text: "b" });
    assert.equal(edited.text, "shot is a binary file.");
  });

  test(`${name}: only a file is opened, so a folder and a pipe are refused at once`, async (t) => {
    const { client, workspace } = await setup(t);
    mkdirSync(join(workspace, "sub"));
    execFileSync("mkfifo", [join(workspace, "pipe")]);

    const folder = await client.call("read", { path: "sub" });
    assert.equal(folder.isError, true);
    assert.equal(folder.text, "sub is a folder.");
    const pipe = await client.call("read", { path: "pipe" });
    assert.equal(pipe.isError, true);
    assert.equal(pipe.text, "pipe isn't a file that can be read.");
    writeFileSync(join(workspace, "sub", "data.bin"), new Uint8Array([1, 0, 2]));
    const binary = await client.call("read", { path: "sub/data.bin" });
    assert.equal(binary.isError, true);
    assert.equal(binary.text, "sub/data.bin is a binary file.");

    const edited = await client.call("edit", { path: "pipe", old_text: "a", new_text: "b" });
    assert.equal(edited.isError, true);
    assert.equal(edited.text, "pipe isn't a file that can be read.");
    const onto = await client.call("edit", { path: "sub", old_text: "a", new_text: "b" });
    assert.equal(onto.isError, true);
    assert.equal(onto.text, "sub is a folder.");

    assert.equal((await client.call("search", { pattern: "x", path: "pipe" })).text, "");
    // Nor is a pipe read for a folder's ignore rules.
    execFileSync("mkfifo", [join(workspace, "sub", ".gitignore")]);
    writeFileSync(join(workspace, "sub", "a.txt"), "x marks\n");
    assert.equal((await client.call("search", { pattern: "x" })).text, "sub/a.txt:1:x marks");
  });
}

test("closing the connection stops the commands still running", async (t) => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "agentexec-")));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const client = await CLIENTS.typescript(workspace, "terminal");
  // Its pid, taken from its answers once the shell has written it.
  const text = await textUntil(
    client,
    client.call("exec_command", { cmd: "echo $$; exec sleep 100", yield_time_ms: 250 }),
    "\n",
  );
  const pid = Number(text.trim());
  assert.ok(pid > 0);
  process.kill(pid, 0);
  await client.close();
  for (let i = 0; i < 300; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((done) => setTimeout(done, 20));
  }
  assert.fail("The command outlived the connection.");
});
