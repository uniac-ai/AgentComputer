// Computers as containers, for real, the second of their two files: a timeout, a container that
// ends by itself, its port, the service stopped and started again, this computer beside a
// container, Docker that stops answering, and an update. Needs Docker and the computer image, as
// container.test.ts says.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { docker, IMAGE, options, running, setup, until } from "./container-setup.ts";
import { type Kind, make } from "./kinds.ts";

test("a computer that reaches its timeout has its container stopped", options, async (t) => {
  const { Computer, to } = await setup(t);
  const computer = await Computer.create({ ...to(), access: "read", timeoutMs: 1000 });
  await until(async () => !(await computer.isRunning()), "its timeout");
  await until(async () => !(await running(computer.computerID)), "its container to stop");
});

test(
  "a container that ends by itself shows as failed, and stop and start recover it",
  options,
  async (t) => {
    const { Computer, to } = await setup(t);
    const computer = await Computer.create({ ...to(), access: "terminal" });
    t.after(() => computer.close());
    await docker("kill", `agentcomputer-${computer.computerID}`);
    await until(async () => (await computer.getInfo()).state === "failed", "it to show as failed");
    await computer.stop();
    await computer.close();
    await computer.start();
    assert.equal((await computer.commands.run("echo back")).output, "back\n");
  },
);

test(
  "its port is on loopback and takes neither the computer's token nor the control token",
  options,
  async (t) => {
    const { Computer, to, control } = await setup(t);
    const computer = await Computer.create({ ...to(), access: "read" });
    const ports = JSON.parse(
      await docker(
        "inspect",
        "--format",
        "{{json .NetworkSettings.Ports}}",
        `agentcomputer-${computer.computerID}`,
      ),
    ) as Record<string, { HostIp: string; HostPort: string }[]>;
    const binding = ports["8000/tcp"]?.[0] as { HostIp: string; HostPort: string };
    assert.equal(binding.HostIp, "127.0.0.1");
    const inner = `http://127.0.0.1:${binding.HostPort}/ready`;
    assert.equal((await fetch(inner)).status, 401);
    for (const token of [computer.getMcpToken(), control])
      assert.equal(
        (await fetch(inner, { headers: { Authorization: `Bearer ${token}` } })).status,
        401,
      );
  },
);

test("computers stop with the service and come back with their tokens", options, async (t) => {
  const { Computer, to, restart } = await setup(t);
  const computer = await Computer.create({ ...to(), access: "terminal" });
  const { computerID } = computer;
  const accessToken = computer.getMcpToken();
  await computer.close();
  await restart();
  assert.equal(await running(computerID), true);
  const again = await Computer.connect(computerID, { ...to(), accessToken });
  t.after(() => again.close());
  assert.equal((await again.commands.run("echo back")).output, "back\n");
});

/** This computer attached, or a container made, and how each then says and shows where it runs. */
function sideBySide({ Computer, to, workspace }: Awaited<ReturnType<typeof setup>>) {
  const container = async () => (await Computer.serviceInfo(to())).made[0];
  const made = async (kind: Kind) => {
    const computer = await make(Computer, kind, { ...to(), access: "terminal", workspace });
    return { id: computer.computerID, token: computer.getMcpToken() };
  };
  // Where its commands run shows it: in a container the folder is mounted at /workspace.
  const told = async ({ id, token }: { id: string; token: string }) => {
    const computer = await Computer.connect(id, { ...to(), accessToken: token });
    const { isolation, attached } = await computer.getInfo();
    return [isolation, attached, (await computer.commands.run("pwd")).output.trim()];
  };
  return { container, made, told };
}

test("this computer and a container side by side, each where it runs", options, async (t) => {
  const service = await setup(t);
  const { container, made, told } = sideBySide(service);
  assert.deepEqual(await container(), {
    isolation: "container",
    ready: true,
    capabilities: [
      { capability: "about", ready: true },
      { capability: "terminal", ready: true },
      { capability: "files", ready: true },
    ],
    browsers: [{ kind: "headless", ready: true }],
  });
  const inside = await made("container");
  const outside = await made("this");
  assert.deepEqual(await told(inside), ["container", false, "/workspace"]);
  assert.deepEqual(await told(outside), ["none", true, service.workspace]);
  await service.restart();
  assert.deepEqual(await told(inside), ["container", false, "/workspace"]);
  assert.deepEqual(await told(outside), ["none", true, service.workspace]);
});

test(
  "where Docker stops answering, a computer in a container is failed and kept, and this computer goes on",
  options,
  async (t) => {
    const service = await setup(t);
    const { Computer, to } = service;
    const { container, made, told } = sideBySide(service);
    const inside = await made("container");
    const outside = await made("this");
    await service.restart({ DOCKER_HOST: "unix:///nonexistent/docker.sock" });
    try {
      const needs = "A container needs Docker, which isn't answering on this machine.";
      const down = await container();
      assert.deepEqual([down?.ready, down?.reason], [false, needs]);
      assert.equal((await Computer.getInfo(inside.id, to())).state, "failed");
      const why = /A container needs Docker, which isn't answering on this machine\.$/;
      assert.match((await Computer.getLogs(inside.id, to())).at(-1)?.line ?? "", why);
      assert.deepEqual(await told(outside), ["none", true, service.workspace]);
      // Its container can't be removed now, so it isn't forgotten: it is refused, and kept.
      await assert.rejects(Computer.kill(inside.id, to()), why);
      assert.equal((await Computer.getInfo(inside.id, to())).state, "stopped");
      assert.equal(await running(inside.id), false);
    } finally {
      // With Docker back, whatever happened above, so that what was made can be removed.
      await service.restart();
    }
    await Computer.start(inside.id, to());
    assert.deepEqual(await told(inside), ["container", false, "/workspace"]);
  },
);

test(
  "after an update a computer is made again, keeping its home, and an old one's home is copied out",
  options,
  async (t) => {
    const { Computer, to, workspace, data, restart } = await setup(t);
    // Another image, as an update brings. It has no home of its own, so a container made the
    // old way from it has none to copy out.
    const other = "agentcomputer-remake:test";
    t.after(() => docker("rmi", other).catch(() => {}));
    await new Promise<void>((done, failed) => {
      const build = spawn("docker", ["build", "--quiet", "--tag", other, "-"], { stdio: "pipe" });
      build.once("exit", (code) => (code === 0 ? done() : failed(new Error(`build ${code}`))));
      build.stdin.end(`FROM ${IMAGE}\nUSER root\nRUN rm -rf /home/computer\nUSER 1000:1000\n`);
    });
    const made = await Computer.create({ ...to(), access: "terminal", workspace });
    const { computerID } = made;
    const name = `agentcomputer-${computerID}`;
    t.after(() => docker("rm", "--force", name).catch(() => {}));
    const idOf = (image: string) => docker("image", "inspect", "--format", "{{.Id}}", image);
    const imageOf = () => docker("inspect", "--format", "{{.Image}}", name);
    const home = join(data, "computers", computerID, "home");
    const sh = async (cmd: string) => {
      const computer = await Computer.connect(computerID, {
        ...to(),
        accessToken: made.getMcpToken(),
      });
      return (await computer.commands.run(cmd)).output;
    };
    const logs = async () => (await Computer.getLogs(computerID, to())).map((one) => one.line);
    await sh("echo kept > ~/kept && echo gone > /tmp/gone");
    assert.equal(readFileSync(join(home, "kept"), "utf8"), "kept\n");

    await t.test("started under another image, it is made again, with its home", async () => {
      await restart({}, other);
      assert.equal(await imageOf(), await idOf(other));
      assert.equal(await sh("cat ~/kept; ls /tmp/gone 2>/dev/null || echo none"), "kept\nnone\n");
      assert.ok(
        (await logs()).includes(
          `Its container was made from another image, so it is made again from ${other}.`,
        ),
      );
    });

    // A container made the old way, with its home inside it and no home mounted, put in the
    // computer's place while the service is stopped.
    const old = async (image: string, file?: string) => {
      await docker("rm", "--force", name);
      rmSync(home, { recursive: true, force: true });
      await docker(
        "create",
        "--name",
        name,
        "--label",
        `agentcomputer.computer=${computerID}`,
        image,
      );
      if (file) {
        writeFileSync(join(data, "old"), file);
        await docker("cp", join(data, "old"), `${name}:/home/computer/old`);
      }
    };
    // The paths mounted in the container, sorted: Docker lists mounts in no fixed order.
    const mounts = async () =>
      (await docker("inspect", "--format", "{{range .Mounts}}{{.Destination}} {{end}}", name))
        .split(" ")
        .filter(Boolean)
        .sort();

    await t.test("where its home can't be copied out, the old container is kept", async () => {
      await restart({}, IMAGE, () => old(other));
      assert.equal(await imageOf(), await idOf(other));
      assert.deepEqual(await mounts(), []);
      assert.equal(existsSync(home), false);
      assert.ok(
        (await logs()).some((line) =>
          line.startsWith("Its home couldn't be copied out of its container ("),
        ),
      );
    });

    await t.test("where it can, its home is copied out, and it is made again", async () => {
      // A home left by an earlier try is not in its way: the container's is the one kept.
      await restart({}, other, async () => {
        await old(IMAGE as string, "from the old home\n");
        mkdirSync(home);
        writeFileSync(join(home, "earlier"), "");
      });
      assert.equal(existsSync(join(home, "earlier")), false);
      assert.equal(await imageOf(), await idOf(other));
      assert.deepEqual(await mounts(), ["/home/computer", "/workspace"]);
      assert.equal(await sh("cat ~/old"), "from the old home\n");
      assert.ok((await logs()).includes("Its home was copied out of its container, to keep."));
      // Started again under the same image, it is the same container.
      const container = await docker("inspect", "--format", "{{.Id}}", name);
      await Computer.stop(computerID, to());
      await Computer.start(computerID, to());
      assert.equal(await docker("inspect", "--format", "{{.Id}}", name), container);
    });
  },
);
