// The connector as a program of its own: it joins the coordinator at `--hub` as the Actor whose
// identity file is at `--identity`, keeps its own files in `--dir`, and runs until it is stopped.
// The identity's credential comes only from that file, never from the command line. It logs to
// stderr, one line an entry, for whoever runs it to keep.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { z } from "zod";
import { startComputerProvider } from "./index.js";

const USAGE =
  "Usage: agentcomputer-connector --hub <ws://address> --identity <file> --dir <folder>\n";
const Identity = z.object({ actorId: z.string().min(1), credential: z.string().min(1) });

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

let options: { hub?: string; identity?: string; dir?: string; help?: boolean };
try {
  ({ values: options } = parseArgs({
    options: {
      hub: { type: "string" },
      identity: { type: "string" },
      dir: { type: "string" },
      help: { type: "boolean" },
    },
    strict: true,
  }));
} catch (error) {
  fail(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
}
if (options.help) {
  process.stdout.write(USAGE);
  process.exit(0);
}
const { hub, identity, dir } = options;
if (!hub || !identity || !dir) fail(USAGE.trimEnd());

let read: unknown;
try {
  read = JSON.parse(readFileSync(identity, "utf8"));
} catch (error) {
  fail(`The identity file ${identity} can't be read: ${(error as Error).message}`);
}
const found = Identity.safeParse(read);
if (!found.success) fail(`The identity file ${identity} doesn't hold an actorId and credential.`);

const line = (level: string) => (message: string, fields?: Record<string, unknown>) =>
  process.stderr.write(`${level} ${message}${fields ? ` ${JSON.stringify(fields)}` : ""}\n`);
const provider = await startComputerProvider({
  hubUrl: hub,
  actorId: found.data.actorId,
  credential: found.data.credential,
  dir,
  log: { info: line("info"), warn: line("warn"), error: line("error") },
});
const stop = async () => {
  await provider.close();
  process.exit(0);
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
