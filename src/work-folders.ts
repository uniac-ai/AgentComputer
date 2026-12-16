// A desktop is a host for granted files. It has no machine, browser, screen,
// terminal or live capabilities. Keep the standard provider and MCP dispatch.
import { ApiError } from "@agentorg/computer-base/error";
import { readRequest, refuseBody } from "@agentorg/computer-base/http";
import type {
  ComputerSpec,
  Offer,
  Running,
  Runtime,
  RuntimeEvents,
} from "@agentorg/computer-computers/seam";
import { createAgentExec } from "@agentorg/exec";
import { privateDirectory, workFolder } from "./work-folder.ts";

const denied = (): never => {
  throw new ApiError(403, "This work folder is unavailable.");
};
type Entry = {
  folder: ReturnType<typeof workFolder>;
  lifetime: AbortController;
  computer?: string;
  closed?: Promise<void>;
  stop?: () => Promise<void>;
  detach?: () => Promise<void>;
  retiring?: Promise<void>;
};
type Attach = Parameters<NonNullable<Runtime["admit"]>>[1];

export class WorkFolders implements Runtime {
  readonly isolation = "none";
  readonly attaches = true;
  readonly notMade = "Only granted work folders can be attached.";
  readonly #parent: string;
  readonly #root: string;
  readonly #program: string;
  readonly #version: string;
  readonly #entries = new Map<string, Entry>();
  readonly #used = new Set<string>();
  #closed = false;

  constructor(parent: string, program: string, version: string) {
    this.#parent = parent;
    this.#root = privateDirectory(parent);
    this.#program = program;
    this.#version = version;
  }

  readonly operations = {
    getSetup: denied,
    setSetup: denied,
    askSetup: denied,
    openSetupSettings: denied,
    getConnection: denied,
    getActing: denied,
  };
  tools() {
    return { computer: ["list", "read", "edit"], screen: [] };
  }
  async offer(): Promise<Offer> {
    return {
      ready: !this.#closed,
      capabilities: [{ capability: "files", ready: this.#entries.size > 0 }],
      browsers: [],
    };
  }
  async prepare() {}
  async remove() {}
  async stopLeftover() {}
  starting() {
    return { reason: "Opening the work folder.", progress: null };
  }

  grant(id: string, agent: string) {
    if (
      this.#closed ||
      this.#used.has(id) ||
      this.#used.size >= 65536 ||
      this.#entries.size >= 32 ||
      !/^act_[a-f0-9]{16}$/.test(id)
    )
      denied();
    this.#used.add(id);
    if (this.#root !== privateDirectory(this.#parent)) return denied();
    const folder = workFolder(this.#parent, agent);
    for (const current of this.#entries.values()) if (current.folder.path === folder.path) denied();
    this.#entries.set(id, { folder, lifetime: new AbortController() });
  }

  async retire(id: string) {
    const entry = this.#entries.get(id);
    if (!entry) return denied();
    entry.lifetime.abort();
    entry.retiring ??= entry.stop?.().then(() => entry.detach?.()) ?? Promise.resolve();
    await entry.retiring;
    if (this.#entries.get(id) === entry) this.#entries.delete(id);
  }

  close() {
    this.#closed = true;
    for (const entry of this.#entries.values()) entry.lifetime.abort();
  }

  admit(computer: string, input: Attach) {
    const metadata = input.metadata;
    if (
      !metadata?.grant ||
      Object.keys(metadata).length !== 1 ||
      input.access !== "files" ||
      input.browser ||
      input.screen ||
      input.timeout !== undefined
    )
      return denied();
    const entry = this.#entries.get(metadata.grant);
    if (
      !entry ||
      this.#closed ||
      entry.lifetime.signal.aborted ||
      entry.computer ||
      entry.folder.path !== input.workspace
    )
      return denied();
    entry.folder.check();
    entry.computer = computer;
  }

  async start(spec: ComputerSpec, _folder: string, events: RuntimeEvents): Promise<Running> {
    const entry = [...this.#entries.values()].find((item) => item.computer === spec.id);
    if (
      !entry ||
      this.#closed ||
      entry.stop ||
      spec.again ||
      spec.screen ||
      spec.browser ||
      spec.access !== "files" ||
      spec.workspace !== entry.folder.path
    )
      return denied();
    const { folder, lifetime } = entry;
    function check(pin?: Parameters<typeof folder.check>[0]) {
      if (lifetime.signal.aborted) denied();
      try {
        folder.check(pin);
      } catch {
        lifetime.abort();
        denied();
      }
    }
    check();
    const exec = createAgentExec({
      workspace: folder.path,
      level: "files",
      folder: { program: this.#program, signal: lifetime.signal, check },
    });
    const stop = () => {
      lifetime.abort();
      entry.closed ??= exec.close();
      return entry.closed;
    };
    entry.stop = stop;
    entry.detach = events.detach;
    lifetime.signal.addEventListener("abort", () => events.failed("The grant ended."), {
      once: true,
    });
    return {
      browserTools: [],
      surfaces: [],
      version: this.#version,
      openLive: denied,
      stop,
      async handle(endpoint, request, response) {
        if (endpoint !== "computer") return denied();
        check();
        if (request.method !== "POST") return exec.handle(request, response);
        const read = await readRequest(request, response, 4 * 1024 * 1024);
        if (!read) return;
        if (!read.message) return refuseBody(response);
        check();
        return exec.handle(request, response, read.message);
      },
    };
  }
}
