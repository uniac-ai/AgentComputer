// However one computer ends, the service and every other computer carry on, the second of their two
// files: a browser computer reaching its timeout with a client connected, and a container dying
// with one connected.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { promisify } from "node:util";
import { CONTAINER, make, named, needs } from "./kinds.ts";
import { KINDS, settle, setup } from "./survival-setup.ts";

const docker = promisify(execFile);

for (const [kind, given] of KINDS) {
  const options = {
    timeout: 120_000,
    skip: !given && needs(kind),
  };
  const extra = given ?? [];

  test(
    `on ${named(kind)}: a browser computer reaching its timeout with a client connected`,
    options,
    async (t) => {
      const { Computer, to, workspace, connect, survived } = await setup(t, extra);
      const other = await make(Computer, kind, { ...to, access: "files", workspace });
      t.after(() => other.close());
      const computer = await make(Computer, kind, {
        ...to,
        access: "terminal",
        browser: true,
        workspace,
      });
      await connect(computer.getMcpUrl("browser"), computer.getMcpToken());
      // Timed from here, with the client connected: a timeout given at creation also counts the
      // time its browser takes to start, and can run out before a client is on it.
      await computer.setTimeout(1000);
      await settle();
      await survived(other);
      assert.equal(await computer.isRunning(), false);
    },
  );
}

test("a container dying with a client connected", {
  skip: !CONTAINER && "needs AGENTCOMPUTER_TEST_IMAGE",
  timeout: 120_000,
}, async (t) => {
  const kind = "container";
  const { Computer, to, workspace, connect, survived } = await setup(t, CONTAINER as string[]);
  const other = await make(Computer, kind, { ...to, access: "files", workspace });
  t.after(() => other.close());
  const computer = await make(Computer, kind, {
    ...to,
    access: "terminal",
    browser: true,
    workspace,
  });
  await connect(computer.getMcpUrl("browser"), computer.getMcpToken());
  await docker("docker", ["kill", `agentcomputer-${computer.computerID}`]);
  await survived(other);
  const dead = await computer.getInfo();
  assert.equal(dead.state, "failed");
  assert.ok(dead.surfaces.length > 0);
  for (const one of dead.surfaces) assert.match(one.unavailable ?? "", /container has stopped/);
});
