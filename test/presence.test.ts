// Who is acting on a computer now, shown both ways: to the person on a presence@1 socket, and to
// the agent in about and in a line on the answer to its next call on what the person acted on,
// which isn't in what the SDK's file calls return. The same on this computer and in a container.
// In two files so that neither nears Node 22's limit for one file; this is the first: what the
// person sees and the agent is told, and the person's use of the browser.
import assert from "node:assert/strict";
import test from "node:test";
import { CONTAINER, type Kind, make, named, needs } from "./kinds.ts";
import { type Acting, setup, shape, until, WITH_BROWSER } from "./presence-setup.ts";

const KINDS: [Kind, string[]][] = [
  ["this", []],
  ...(CONTAINER ? [["container", CONTAINER] as [Kind, string[]]] : []),
];

for (const [kind, extra] of KINDS)
  test(`on ${named(kind)}: the person sees who acts, and the agent is told what the person did`, {
    timeout: 120_000,
  }, async (t) => {
    const { Computer, to, workspace, open, agent } = await setup(t, extra);
    const computer = await make(Computer, kind, {
      ...to,
      access: "terminal",
      workspace,
      name: "Scout",
    });
    const call = await agent(computer.getMcpUrl(), computer.getMcpToken());
    await assert.rejects(computer.liveSession("presence", "operate"), /watched, not operated/);
    const presence = await open((await computer.liveSession("presence")).url);
    const latest = () => ((presence.heard.at(-1)?.acting ?? []) as Acting[]).map(shape);
    await until(() => presence.heard.length > 0, "who acts, at first");
    assert.deepEqual(presence.heard[0], { type: "presence", acting: [] });

    // The agent starts a command, and is seen acting on its terminal by its name.
    const [started = ""] = await call("exec_command", { cmd: "cat", yield_time_ms: 250 });
    const id = /session_id: (\S+)/.exec(started)?.[1] as string;
    const agentOnIt = { who: "agent", name: "Scout", capability: "terminal", terminal: id };
    await until(() => latest().length > 0, "the agent acting");
    assert.deepEqual(latest(), [agentOnIt]);
    // A command it leaves to run is acting until it ends, and its end is its last act there, as
    // this machine's list of who is acting gives it.
    if (kind === "this") {
      const acting = async () =>
        (await (
          await fetch(new URL("/v1/acting", to.apiUrl), {
            headers: { Authorization: `Bearer ${to.apiKey}` },
          })
        ).json()) as Acting[];
      const [slept = ""] = await call("exec_command", { cmd: "sleep 3", yield_time_ms: 250 });
      const sleeping = /session_id: (\S+)/.exec(slept)?.[1] as string;
      const at = async () =>
        Date.parse((await acting()).find((one) => one.terminal === sleeping)?.at ?? "");
      const started = await at();
      assert.ok(!Number.isNaN(started), "the agent acting on its command");
      let ended = started;
      for (const deadline = Date.now() + 15_000; ended === started; ) {
        assert.ok(Date.now() < deadline, "Waited too long for the command to end.");
        await new Promise((done) => setTimeout(done, 100));
        ended = await at();
      }
      assert.ok(ended - started >= 2_500, "its end is its last act");
    }

    // A person opens a shell of their own: that is the person's, not the agent's.
    const terminals = await open((await computer.liveSession("terminal", "operate")).url);
    terminals.ws.send(JSON.stringify({ type: "open", columns: 80, rows: 24 }));
    await until(() => latest().some((one) => one.who === "person"), "the person's shell");
    const shell = latest().find((one) => one.who === "person")?.terminal;
    assert.notEqual(shell, id);
    assert.deepEqual(
      latest()
        .filter((one) => one.terminal === shell)
        .map((one) => one.who),
      ["person"],
    );

    // A person types into the agent's. The agent's next call on it is told, the one after isn't.
    terminals.ws.send(JSON.stringify({ type: "input", id, text: "hi\n" }));
    await until(
      () => latest().some((one) => one.who === "person" && one.terminal === id),
      "the person typing",
    );
    const type = () => call("write_stdin", { session_id: id, chars: "a", yield_time_ms: 250 });
    assert.match((await type()).at(-1) ?? "", /^The person used this terminal \d+ s ago\.$/);
    assert.equal((await type()).length, 1);
    const [about = "{}"] = await call("about");
    const { rows } = JSON.parse(about) as { rows: { label: string; value: string }[] };
    assert.deepEqual(
      rows.find((row) => row.label === "Acting now"),
      { label: "Acting now", value: `The person: terminal ${id}, terminal ${shell}` },
    );

    // A person writes a file. The agent's next call on the files is told.
    // A write that is refused is not acting; one that is written is.
    const files = await open((await computer.liveSession("files", "operate")).url);
    const write = { type: "write", id: "w", path: "note.txt", offset: 0, length: 2, last: true };
    files.ws.send(JSON.stringify({ ...write, id: "out", path: "../outside.txt" }));
    files.ws.send(Buffer.from("hi"));
    await until(() => files.heard.some((one) => one.id === "out"), "the refusal");
    assert.equal(files.heard.find((one) => one.id === "out")?.type, "refused");
    assert.ok(!latest().some((one) => one.capability === "files"));
    files.ws.send(JSON.stringify(write));
    files.ws.send(Buffer.from("hi"));
    await until(
      () => latest().some((one) => one.who === "person" && one.capability === "files"),
      "the person on the files",
    );
    const read = await call("read", { path: "note.txt" });
    assert.match(read.at(-1) ?? "", /^The person wrote a file here \d+ s ago\.$/);
    // Through the SDK, what is read is the file alone, though the answer carries that line again.
    files.ws.send(JSON.stringify({ ...write, id: "again", path: "again.txt" }));
    files.ws.send(Buffer.from("hi"));
    await until(() => files.heard.some((one) => one.id === "again"), "the second write");
    assert.equal(files.heard.find((one) => one.id === "again")?.type, "written");
    assert.equal(await computer.files.read("note.txt"), "hi");
  });

for (const [kind, extra] of WITH_BROWSER)
  test(`on ${named(kind)}: the agent is told the person used the browser`, {
    timeout: 120_000,
    skip: !extra && needs(kind),
  }, async (t) => {
    const { Computer, to, workspace, open, agent } = await setup(t, extra as string[]);
    const computer = await make(Computer, kind, {
      ...to,
      access: "read",
      browser: true,
      workspace,
      name: "Scout",
    });
    const call = await agent(computer.getMcpUrl("browser"), computer.getMcpToken());
    assert.equal((await call("browser_navigate", { url: "about:blank" })).length, 1);
    const presence = await open((await computer.liveSession("presence")).url);
    const person = () =>
      ((presence.heard.at(-1)?.acting ?? []) as Acting[]).some(
        (one) => one.who === "person" && one.capability === "browser",
      );
    // Moving the pointer over it is not acting; pressing a key is.
    const screen = await open((await computer.liveSession("browser", "operate")).url);
    await until(() => screen.heard.length > 0, "the page shown");
    screen.ws.send(JSON.stringify({ type: "mouse", action: "move", x: 1, y: 1 }));
    screen.ws.send(JSON.stringify({ type: "key", action: "down", key: "Shift" }));
    screen.ws.send(JSON.stringify({ type: "key", action: "up", key: "Shift" }));
    await until(person, "the person in the browser");
    const told = await call("browser_snapshot");
    assert.match(told.at(-1) ?? "", /^The person used the browser \d+ s ago\.$/);
  });
