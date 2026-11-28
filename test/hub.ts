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

/** `agentorg hub` started in `home`. */
const spawned = (home: string, root: string) =>
  spawn(process.execPath, [CLI, "hub", "--home", home, "--port", "0"], {
    // Its own HOME too, so nothing it might read of a person's home is the real one.
    env: { ...process.env, HOME: root },
    stdio: ["ignore", "pipe", "pipe"],
  });

/** The address a Hub just started prints once it listens. */
function addressOf(child: ChildProcess) {
  let said = "";
  child.stderr?.on("data", (chunk) => {
    said += String(chunk);
  });
  return new Promise<string>((resolve, reject) => {
    let out = "";
    child.stdout?.on("data", (chunk) => {
      out += String(chunk);
      const found = /Hub at (ws:\/\/\S+), home/.exec(out);
      if (found) resolve(found[1] as string);
    });
    child.once("exit", (code) => reject(new Error(`agentorg hub ended (${code}): ${said}`)));
  });
}

const stopped = (child: ChildProcess) =>
  new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once("exit", () => resolve());
    child.kill("SIGTERM");
  });

/** The person on the Hub at `url`, with its hub slots. */
const asPerson = (url: string, home: string) =>
  connect({
    hubUrl: url,
    actorId: PERSON,
    credential: readFileSync(join(home, "person-credential"), "utf8").trim(),
    slots: { actors: hubActors, grants: hubGrants, exports: hubExports, audit: hubAudit },
    declare: false,
  });

export type TestHub = Awaited<ReturnType<typeof startHub>>;

/**
 * A Hub for one test, gone after it with its home: its address, its home, and the person's hub
 * slots, with the reads the tests make of them.
 */
export async function startHub(t: test.TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "agentcomputer-hub-")));
  const home = join(root, "home");
  const child = spawned(home, root);
  let person: Awaited<ReturnType<typeof asPerson>> | undefined;
  // Stopped, and its home gone, after the test, whatever fails from here on.
  t.after(async () => {
    person?.close();
    await stopped(child);
    rmSync(root, { recursive: true, force: true });
  });
  const url = await addressOf(child);
  const joined = await asPerson(url, home);
  person = joined;
  const actors = joined.slots.actors.call;
  return {
    url,
    home,
    root,
    /** The Hub's process, recorded so only it is stopped. */
    pid: child.pid as number,
    person: joined,
    /** An Actor the person makes, with its credential, and its slots bound as given. */
    createActor: (input: Parameters<typeof actors.create>[0]) => actors.create(input),
    closeActor: (actorId: string) => actors.close({ actorId }),
    actors: async () => (await actors.list({})).actors,
    actor: (actorId: string) => actors.get({ actorId }),
    /** Whether `actorId` has a channel to the Hub now. */
    connected: async (actorId: string) => (await actors.get({ actorId })).connected,
    /**
     * Every entry of the Hub's audit, oldest first. Each read is audited too, so it reads until a
     * page comes back short rather than until none is left.
     */
    async audit() {
      const entries = [];
      for (let since = 0; ; since = entries.at(-1)?.seq ?? since) {
        const page = await joined.slots.audit.call.list({ since, limit: 1000 });
        entries.push(...page.entries);
        if (page.entries.length < 1000) return entries;
      }
    },
  };
}
