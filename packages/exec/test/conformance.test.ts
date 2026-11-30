// What any client of AgentExec can rely on, run against two independent MCP clients and the
// bundled server, as a host runs it.
// In two files so that neither nears Node 22's limit for one file; this is the first: a command's
// exit code, its yield, what is typed to it, and long output.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

  test(`${name}: a command that ends answers with its exit code, in the workspace`, async (t) => {
    const { exec, workspace } = await setup(t);
    const done = await exec({ cmd: "pwd; echo err >&2" });
    assert.equal(done.exit_code, "0");
    assert.equal(done.session_id, "none");
    assert.equal(done.text, `${workspace}\nerr\n`);
    assert.ok(done.seconds >= 0 && done.seconds < 10);
    assert.equal((await exec({ cmd: "exit 3" })).exit_code, "3");
    mkdirSync(join(workspace, "sub"));
    assert.equal(
      (await exec({ cmd: "pwd", workdir: join(workspace, "sub") })).text,
      `${workspace}/sub\n`,
    );
  });

  test(`${name}: a command outlives its yield, and a poll collects the rest`, async (t) => {
    const { stdin, client, workspace } = await setup(t);
    // It runs on until the test makes the file `go`.
    const answer = await client.call("exec_command", {
      cmd: "echo before; until [ -e go ]; do sleep 0.05; done; echo after",
      yield_time_ms: 250,
    });
    const first = fields(answer);
    assert.equal(first.exit_code, "running");
    assert.match(first.session_id, /^s_/);
    // What it has written so far, taken until `before` has come, the command still running.
    assert.equal(await textUntil(client, answer, "before\n"), "before\n");
    writeFileSync(join(workspace, "go"), "");
    const rest = await stdin({ session_id: first.session_id });
    assert.equal(rest.exit_code, "0");
    assert.equal(rest.session_id, "none");
    assert.equal(rest.text, "after\n");
    // It has ended: its session has gone.
    const gone = await client.call("write_stdin", { session_id: first.session_id });
    assert.equal(gone.isError, true);
  });

  test(`${name}: what is typed reaches the command, and Ctrl-D and Ctrl-C work`, async (t) => {
    const { exec, stdin, client } = await setup(t);
    const cat = await exec({ cmd: "cat", yield_time_ms: 250 });
    const typed = client.call("write_stdin", {
      session_id: cat.session_id,
      chars: "hello\n",
      yield_time_ms: 2000,
    });
    assert.equal(await textUntil(client, typed, "hello\n"), "hello\n");
    const ended = await stdin({ session_id: cat.session_id, chars: "\u0004", yield_time_ms: 5000 });
    assert.equal(ended.exit_code, "0");

    // Interrupted once it has written that it runs, not while its shell may still be starting.
    const sleeping = await client.call("exec_command", {
      cmd: "echo up; exec sleep 100",
      yield_time_ms: 250,
    });
    await textUntil(client, sleeping, "up\n");
    const stopped = await stdin({
      session_id: fields(sleeping).session_id,
      chars: "\u0003",
      yield_time_ms: 5000,
    });
    assert.equal(stopped.exit_code, "130");
  });

  test(`${name}: long output is cut head and tail`, async (t) => {
    const { exec } = await setup(t);
    const done = await exec({ cmd: "seq 1 200000", max_output_tokens: 100 });
    assert.equal(done.exit_code, "0");
    assert.ok(done.text.startsWith("1\n2\n"));
    assert.ok(done.text.endsWith("199999\n200000\n"));
    assert.match(done.text, /… \d+ characters cut …/);
    assert.ok(done.text.length < 500);
  });
}
