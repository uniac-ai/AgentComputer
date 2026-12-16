// A work folder has no path traversal. The worker's cwd and descriptor 4 must
// refer to the same directory. Nothing in a request can select either of them.
import { type ChildProcess, fork } from "node:child_process";
import {
  type BigIntStats,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isAbsolute } from "node:path";
import { createFiles, type Picture } from "./files.ts";
import { ExecRefused } from "./sessions.ts";

type Files = ReturnType<typeof createFiles>;
type Request = { [K in keyof Files]: { op: K; input: Parameters<Files[K]>[0] } }[keyof Files];
type Result = string | Picture;
type Reply = { commit: true } | { refused: string } | { result: Result };

const unavailable = () => new ExecRefused("This work folder is unavailable.");
const accepts = (name: string) =>
  name !== "." &&
  name !== ".." &&
  !/^~|^\.agentexec-/i.test(name) &&
  !/[\\/:\p{Cc}]/u.test(name) &&
  Buffer.byteLength(name) > 0 &&
  Buffer.byteLength(name) <= 255;

export function runFolderWorker() {
  if (!process.send || !process.connected) throw unavailable();
  const pinned = fstatSync(4, { bigint: true });
  const cwd = statSync(".", { bigint: true });
  if (
    !pinned.isDirectory() ||
    pinned.dev !== cwd.dev ||
    pinned.ino !== cwd.ino ||
    pinned.birthtimeNs !== cwd.birthtimeNs
  )
    throw unavailable();
  const send = (reply: Reply) => {
    if (process.connected) process.send?.(reply);
  };
  let allow: (() => void) | undefined;
  let cancel: (() => void) | undefined;
  process.once("disconnect", () => cancel?.());
  const tools = createFiles(async (path) => path, {
    accepts,
    regular: (file) => file.isFile() && file.nlink === 1,
    commit: () =>
      new Promise<void>((resolve, reject) => {
        if (!process.connected) return reject(unavailable());
        allow = resolve;
        cancel = () => reject(unavailable());
        send({ commit: true });
      }),
  });
  function run(request: Request) {
    const name = request.input.path;
    if (request.op === "list") {
      if (name !== undefined && name !== ".") throw new ExecRefused("List the work folder only.");
      return tools.list({});
    }
    if (!name || !accepts(name)) throw new ExecRefused("Use a file name in this work folder.");
    if (request.op === "read") return tools.read(request.input);
    if (request.op === "edit") return tools.edit(request.input);
    throw unavailable();
  }
  let busy = false;
  process.on("message", async (message: Request | "replace" | "cancel") => {
    if (typeof message === "string") {
      if (!allow || !cancel) return process.exit(1);
      if (message === "replace") allow();
      else cancel();
      allow = undefined;
      cancel = undefined;
      return;
    }
    if (busy) return process.exit(1);
    busy = true;
    try {
      send({ result: await run(message) });
    } catch (error) {
      send({ refused: error instanceof ExecRefused ? error.message : unavailable().message });
    } finally {
      busy = false;
    }
  });
}

/** Lazy and bounded to one process and one outstanding operation per grant. */
export function workFolder(
  root: string,
  program: string,
  signal: AbortSignal,
  check: (pin: BigIntStats) => void,
) {
  if (signal.aborted || !isAbsolute(program) || realpathSync.native(root) !== root)
    throw unavailable();
  const directory = openSync(
    root,
    constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY,
  );
  const pinned = fstatSync(directory, { bigint: true });
  let worker: ChildProcess | undefined;
  let pending:
    | { op: keyof Files; open(): boolean; resolve(value: Result): void; reject(error: Error): void }
    | undefined;
  let gone = Promise.resolve();
  let closed = false;
  function close() {
    if (!closed) {
      closed = true;
      signal.removeEventListener("abort", close);
      closeSync(directory);
      pending?.reject(unavailable());
      pending = undefined;
      if (worker?.connected) worker.disconnect();
      if (worker?.pid && worker.exitCode === null && worker.signalCode === null) {
        const child = worker;
        const deadline = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill();
        }, 1000);
        void gone.then(() => clearTimeout(deadline));
      }
    }
    return gone;
  }
  function current() {
    if (!closed && !signal.aborted) {
      try {
        check(pinned);
        if (closed || signal.aborted) return false;
        const now = lstatSync(root, { bigint: true });
        if (
          now.isDirectory() &&
          now.dev === pinned.dev &&
          now.ino === pinned.ino &&
          now.birthtimeNs === pinned.birthtimeNs &&
          process.getuid &&
          now.uid === BigInt(process.getuid()) &&
          !(now.mode & 0o077n) &&
          realpathSync.native(root) === root
        )
          return true;
      } catch {
        // A lost or changed folder can never be picked up by this grant again.
      }
    }
    void close();
    return false;
  }
  if (!current()) throw unavailable();
  signal.addEventListener("abort", close, { once: true });
  function start() {
    const child = fork(program, ["work-files"], {
      cwd: root,
      env: {},
      serialization: "advanced",
      execArgv: ["--no-addons", "--max-old-space-size=96"],
      stdio: ["ignore", "ignore", "ignore", "ipc", directory],
    });
    // No output streams to drain. Wait for actual process exit, including
    // the failed-spawn case where no PID and no exit event are produced.
    gone = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.once("error", () => {
        if (!child.pid) resolve();
      });
    });
    child.once("error", close);
    child.once("disconnect", close);
    child.once("exit", close);
    child.on("message", (reply: Reply) => {
      if (!current() || !pending) return void close();
      if ("commit" in reply) {
        if (pending.op !== "edit") return void close();
        // A request can disappear without withdrawing the whole grant.
        child.send(pending.open() ? "replace" : "cancel");
        return;
      }
      if ("refused" in reply) pending.reject(new ExecRefused(reply.refused));
      else pending.resolve(reply.result);
      pending = undefined;
    });
    return child;
  }
  async function call(request: Request, open: () => boolean) {
    if (!current() || !open()) throw unavailable();
    if (pending) throw new ExecRefused("Another file operation is running.");
    const timer = setTimeout(close, 15000);
    try {
      return await new Promise<Result>((resolve, reject) => {
        pending = { op: request.op, open, resolve, reject };
        try {
          worker ??= start();
          worker.send(request);
        } catch {
          void close();
        }
      });
    } finally {
      clearTimeout(timer);
    }
  }
  const files = (open: () => boolean): Files => ({
    list: (input) => call({ op: "list", input }, open) as Promise<string>,
    read: (input) => call({ op: "read", input }, open),
    edit: (input) => call({ op: "edit", input }, open) as Promise<string>,
  });
  return { files, close };
}
