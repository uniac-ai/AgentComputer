// The desktop role has a single, person-installed unit. No discovery, stored
// connections, capability mount or machine setup is part of this role.
import { randomUUID } from "node:crypto";
import { defineActor, type Export, Refused } from "@agentorg/sdk";
import { capabilityProvider, hubActors, type tools, unitProvider } from "@agentorg/sdk/interfaces";
import type { DesktopConnectorOptions } from "./desktop.js";
import { denied, fileTools, workFolder } from "./desktop-access.js";

const unit = {
  id: "work-folder",
  title: "Agent work folder",
  description:
    "List, read and edit regular files in the top level of this agent’s work folder on this Mac.",
  once: true as const,
  form: [],
  needs: [],
  gives: { slots: [{ name: "work_folder" }], skills: [], results: [] },
};
const unknown = (): never => {
  throw new Refused("unknown", "No such work folder.");
};
const empty = (value: object) => Object.keys(value).length === 0;

interface Installation {
  manager: string;
  live: { signal: AbortSignal; close(): Promise<void> } | undefined;
}

type Join = (
  child: { actorId: string; credential: string },
  methods: Parameters<Export<typeof tools>["implement"]>[0],
) => Promise<{ closed: Promise<void>; close(): void }>;

export function desktopProvider(options: DesktopConnectorOptions, join: Join) {
  const stop = new AbortController();
  const signal = AbortSignal.any([options.signal, stop.signal]);
  // Keep one installation per agent on this root. Only successful retirement
  // removes its live handle. A retry can then confirm removal without any I/O.
  const installed = new Map<string, Installation>();
  const latest = new Map<string, string>();
  const issuing = new Set<string>();
  const pending = new Set<Promise<unknown>>();
  function track<T>(operation: Promise<T>) {
    pending.add(operation);
    const done = () => pending.delete(operation);
    operation.then(done, done);
    return operation;
  }

  const definition = defineActor({
    slots: { actors: hubActors },
    exports: { provider: unitProvider, capabilities: capabilityProvider },
    start(ctx) {
      const { actors } = ctx.slots;
      // A replacement manager channel can be announced as usable again without
      // an intervening unbind. Its predecessor's grants cannot follow it.
      let bound = actors.bound;
      actors.onBind(() => {
        if (bound) stop.abort();
        bound = true;
      });
      actors.onUnbind(() => stop.abort());
      const active = (caller?: string) =>
        !signal.aborted && actors.bound && options.ready(caller) === true;
      const requireManager = (caller: string) => {
        if (!active(caller)) denied();
      };
      const owned = (instance: string, caller: string) => {
        requireManager(caller);
        const entry = installed.get(instance);
        if (!entry || entry.manager !== caller) return unknown();
        return entry;
      };
      const requireAgent = async (agent: string) => {
        if (!active() || agent === "person" || agent === options.actorId) denied();
        const actor = await actors.call.get({ actorId: agent });
        if (!active() || actor.actorId !== agent || actor.state === "closed") denied();
      };

      async function issue(agent: string, caller: string) {
        const previous = latest.get(agent);
        if (issuing.has(agent) || (previous && installed.get(previous)?.live))
          throw new Refused("state", "This agent already has a work folder.");
        // Bound even unused installations by the service's single-use ID limit.
        // Reserve capacity across waits without evicting an unconfirmed receipt.
        if (!previous && latest.size + issuing.size >= 65536) denied();
        issuing.add(agent);
        try {
          await requireAgent(agent);
          requireManager(caller);
          const child = await actors.call.create({ name: unit.title });
          requireManager(caller);
          if (!child.credential || child.actorId === agent || child.actorId === options.actorId)
            denied();
          const controller = new AbortController();
          const lifetime = AbortSignal.any([signal, controller.signal]);
          const retire = () => controller.abort();
          const check = () => {
            if (lifetime.aborted || !active(caller)) {
              retire();
              denied();
            }
          };
          const authorize = async () => {
            check();
            try {
              await requireAgent(agent);
            } catch {
              retire();
              denied();
            }
            check();
          };
          const instance = randomUUID();
          const folder = workFolder(options.service, {
            root: options.actorId,
            agent,
            child: child.actorId,
            signal: lifetime,
            current: () => installed.get(instance)?.live?.signal === lifetime && active(caller),
            authorize,
            retire,
          });
          const owner = (actor: string) => {
            if (actor !== agent || installed.get(instance)?.live?.signal !== lifetime) denied();
            check();
          };
          const client = await join(
            { actorId: child.actorId, credential: child.credential },
            {
              async list(_, call) {
                owner(call.caller);
                await authorize();
                owner(call.caller);
                return { tools: fileTools };
              },
              call({ name, arguments: args }, call) {
                owner(call.caller);
                return track(folder.call(name, args));
              },
              async stop(_, call) {
                owner(call.caller);
                await authorize();
                owner(call.caller);
                return {};
              },
            },
          );
          void client.closed.then(retire, retire);
          let closing: Promise<void> | undefined;
          function close() {
            lifetime.removeEventListener("abort", lost);
            retire();
            closing ??= end();
            return closing;
          }
          async function end() {
            client.close();
            const drained = await Promise.allSettled([client.closed, folder.close()]);
            if (drained.some((part) => part.status === "rejected")) {
              stop.abort();
              denied();
            }
            const entry = installed.get(instance);
            if (entry?.live?.signal === lifetime) entry.live = undefined;
          }
          function lost() {
            void close().catch(() => {});
          }
          lifetime.addEventListener("abort", lost, { once: true });
          try {
            await authorize();
            check();
            if (previous) installed.delete(previous);
            latest.set(agent, instance);
            installed.set(instance, { manager: caller, live: { signal: lifetime, close } });
            return {
              instance,
              connections: [{ slot: "work_folder", connection: child.actorId, target: unit.title }],
              results: [],
            };
          } catch {
            await close();
            denied();
          }
        } finally {
          issuing.delete(agent);
        }
      }

      ctx.exports.provider.implement({
        units: (_, { caller }) => ({ units: active(caller) ? [unit] : [] }),
        check(input, { caller }) {
          requireManager(caller);
          if (input.unit !== unit.id) unknown();
          return {
            problems:
              empty(input.values) && !input.secrets.length
                ? []
                : [{ message: "An agent work folder takes no settings." }],
          };
        },
        apply(input, { caller }) {
          requireManager(caller);
          if (input.unit !== unit.id) unknown();
          if (!empty(input.values) || !empty(input.secrets) || !empty(input.needs)) denied();
          return track(issue(input.agent, caller));
        },
        status({ instance }, { caller }) {
          const live = owned(instance, caller).live ?? unknown();
          return { state: live.signal.aborted ? "down" : "connected", connections: [] };
        },
        async remove({ instance }, { caller }) {
          const entry = owned(instance, caller);
          if (entry.live) {
            await entry.live.close();
            if (owned(instance, caller) !== entry || entry.live) denied();
          }
          return {};
        },
        skill: unknown,
        live: unknown,
      });
      ctx.exports.capabilities.implement({
        capabilities: () => ({ capabilities: [] }),
        mount: unknown,
        unmount: unknown,
        skill: unknown,
        status: unknown,
      });
    },
  });

  async function drain() {
    stop.abort();
    await Promise.allSettled([...pending]);
    const drains: Promise<void>[] = [];
    for (const { live } of installed.values()) {
      if (live) drains.push(live.close());
    }
    const drained = await Promise.allSettled(drains);
    if (drained.some((part) => part.status === "rejected")) denied();
    installed.clear();
    latest.clear();
  }
  let closing: Promise<void> | undefined;
  return { definition, signal, close: () => (closing ??= drain()) };
}
