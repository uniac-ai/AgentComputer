// Private desktop service. The host's pipe, not a restored server record,
// owns the lifetime and the exact grant for each single-use attachment.
import { readdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "@agentorg/computer-base/version";
import { serve } from "@agentorg/computer-provider/service";
import { runFolderWorker } from "@agentorg/exec";
import { privateDirectory } from "./work-folder.ts";
import { WorkFolders } from "./work-folders.ts";

declare const __AGENTCOMPUTER_DESKTOP_REVISION__: string;

function control(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { type, id, agent } = value as Record<string, unknown>;
  if (typeof id !== "string" || !/^act_[a-f0-9]{16}$/.test(id)) return;
  const n = Object.keys(value).length;
  if (type === "grant" && n === 3 && typeof agent === "string" && /^[a-f0-9]{64}$/.test(agent))
    return { type, id, agent } as const;
  if (type === "retire" && n === 2) return { type, id } as const;
}

async function main(args: string[]) {
  if (!process.send || !process.connected || !__AGENTCOMPUTER_DESKTOP_REVISION__)
    return process.exit(1);
  if (args.length === 1 && args[0] === "work-files") return runFolderWorker();
  const data = process.cwd();
  const service = dirname(data);
  const parent = dirname(service);
  if (
    args.length !== 6 ||
    args[0] !== "serve" ||
    args[1] !== "--lend" ||
    args[2] !== "--listen" ||
    args[3] !== "127.0.0.1:0" ||
    args[4] !== "--data" ||
    args[5] !== data ||
    basename(service) !== "service" ||
    !/^run-[a-z0-9_-]+$/i.test(basename(data))
  )
    return process.exit(1);
  privateDirectory(parent);
  privateDirectory(service);
  privateDirectory(data);
  if (readdirSync(data).length) return process.exit(1);
  const folders = new WorkFolders(parent, fileURLToPath(import.meta.url), VERSION);
  let shutdown: (() => Promise<void>) | undefined;
  let closed = false;
  function stop() {
    if (closed) return;
    closed = true;
    if (!shutdown) return process.exit(1);
    void shutdown();
  }
  process.once("disconnect", stop);
  process.once("error", stop);
  process.on("message", async (message) => {
    const command = control(message);
    if (!command || !shutdown || closed) return stop();
    const { type, id } = command;
    let ok = false;
    try {
      if (type === "grant") folders.grant(id, command.agent);
      else await folders.retire(id);
      ok = true;
    } catch {
      // No filesystem paths, access keys or failure detail on the parent channel.
    }
    if (!closed && process.connected) process.send?.({ type, id, ok });
  });
  await serve({
    listen: args[3],
    data,
    machine: "This Mac",
    kinds: [folders],
    listening(port, end) {
      shutdown = end;
      if (port === 7731 || !process.connected) return stop();
      process.send?.({ type: "ready", port, revision: __AGENTCOMPUTER_DESKTOP_REVISION__ });
    },
  });
}

main(process.argv.slice(2)).catch(() => process.exit(1));
