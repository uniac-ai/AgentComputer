// However one computer ends, the service and every other computer carry on. The computers that end
// have a real browser: on this computer the one AGENTCOMPUTER_BROWSER_PATH names, never the Chrome
// installed on this machine, and in a container the image's.
// In two files so that neither nears Node 22's limit for one file; this is the first: killing a
// browser computer, once its client has gone and with one still connected.
import assert from "node:assert/strict";
import test from "node:test";
import { make, named, needs } from "./kinds.ts";
import { KINDS, setup } from "./survival-setup.ts";

for (const [kind, given] of KINDS) {
  const options = {
    timeout: 120_000,
    skip: !given && needs(kind),
  };
  const extra = given ?? [];

  test(
    `on ${named(kind)}: killing a browser computer once its client has gone`,
    options,
    async (t) => {
      const { Computer, to, workspace, connect, survived } = await setup(t, extra);
      const other = await make(Computer, kind, { ...to, access: "files", workspace });
      t.after(() => other.close());
      const computer = await make(Computer, kind, {
        ...to,
        access: "none",
        browser: true,
        workspace,
      });
      const client = await connect(computer.getMcpUrl("browser"), computer.getMcpToken());
      await client.close();
      await computer.kill();
      await survived(other);
      assert.ok(!(await Computer.list(to)).some((one) => one.computerID === computer.computerID));
    },
  );

  test(
    `on ${named(kind)}: killing a browser computer with a client still connected`,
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
      await connect(computer.getMcpUrl(), computer.getMcpToken());
      await computer.kill();
      await survived(other);
    },
  );
}
