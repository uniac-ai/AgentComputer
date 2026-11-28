// A real coordinator for the connector's tests: `agentorg hub` from the published @agentorg/cli,
// in a home of its own on a port of its own, and the person on it over the wire, as the person's
// own commands act.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type test from "node:test";
import { fileURLToPath } from "node:url";
import { connect } from "@agentorg/sdk/client";
import { hubActors, hubAudit, hubExports, hubGrants } from "@agentorg/sdk/interfaces";

/** The cli's program, beside its package's entry. */
const CLI = fileURLToPath(new URL("cli.js", import.meta.resolve("@agentorg/cli")));
export const PERSON = "person";

export const until = async (condition: () => boolean | Promise<boolean>, ms = 20_000) => {
  for (let waited = 0; !(await condition()); waited += 20) {
    if (waited > ms) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

/** Start `agentorg hub` in `home`, and read the address it prints. */
async function started(home: string, root: string) {
  const child = spawn(process.execPath, [CLI, "hub", "--home", home, "--port", "0"], {
    // Its own HOME too, so nothing it might read of a person's home is the real one.
    env: { ...process.env, HOME: root },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let said = "";
  child.stderr?.on("data", (chunk) => {
    said += String(chunk);
  });
  const url = await new Promise<string>((resolve, reject) => {
    let out = "";
    child.stdout?.on("data", (chunk) => {
      out += String(chunk);
      const found = /Hub at (ws:\/\/\S+), home/.exec(out);
      if (found) resolve(found[1] as string);
    });
    child.once("exit", (code) => reject(new Error(`agentorg hub ended (${code}): ${said}`)));
  });
  return { child, url };
}

const stopped = (child: ChildProcess) =>
  new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("exit", () => resolve());
    child.kill("SIGTERM");
  });

export type TestHub = Awaited<ReturnType<typeof startHub>>;

/**
 * A Hub for one test, gone after it with its home: its address, its home, and the person's hub
 * slots, with the reads the tests make of them.
 */
export async function startHub(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentcomputer-hub-")));
  const home = join(root, "home");
  const { child, url } = await started(home, root);
  const person = await connect({
    hubUrl: url,
    actorId: PERSON,
    credential: readFileSync(join(home, "person-credential"), "utf8").trim(),
    slots: { actors: hubActors, grants: hubGrants, exports: hubExports, audit: hubAudit },
    declare: false,
  });
  t.after(async () => {
    person.close();
    await stopped(child);
    rmSync(root, { recursive: true, force: true });
  });
  const actors = person.slots.actors.call;
  return {
    url,
    home,
    root,
    /** The Hub's process, recorded so only it is stopped. */
    pid: child.pid as number,
    person,
    /** An Actor the person makes, with its credential, and its slots bound as given. */
    async createActor(
      name: string,
      bindings?: { slot: string; provider: string; export: string }[],
    ) {
      return actors.create({ name, ...(bindings ? { bindings } : {}) });
    },
    closeActor: (actorId: string) => actors.close({ actorId }),
    actors: async () => (await actors.list({})).actors,
    actor: (actorId: string) => actors.get({ actorId }),
    /** Whether `actorId` has a channel to the Hub now. */
    connected: async (actorId: string) => (await actors.get({ actorId })).connected,
    /** Every entry of the Hub's audit, oldest first. */
    async audit() {
      const entries = [];
      for (let since = 0; ; ) {
        const page = await person.slots.audit.call.list({ since, limit: 1000 });
        entries.push(...page.entries);
        if (page.entries.length === 0 || page.next === since) return entries;
        since = page.next;
      }
    },
  };
}
