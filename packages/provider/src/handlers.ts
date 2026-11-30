// The operations openapi.yaml defines, one function each. A new operation doesn't compile until it
// has one here, and both the HTTP API and the MCP control tools call these.

import { ApiError } from "@agentorg/computer-base/error";
import { VERSION } from "@agentorg/computer-base/version";
import type { Computers } from "@agentorg/computer-computers/computers";
import type { Handlers, Runtime } from "@agentorg/computer-computers/seam";

export function createHandlers(computers: Computers, kinds: Runtime[], machine: string): Handlers {
  return {
    // What the kinds answer themselves: this computer's setup, who is connected and who is acting.
    ...(Object.assign({}, ...kinds.map((kind) => kind.operations ?? {})) as Partial<Handlers>),
    getInfo: async () => ({ version: VERSION, machine, ...(await computers.offers()) }),
    listComputers: async ({ state }) => computers.list(state),
    createComputer: (input) => computers.create(input),
    attachComputer: (input) => computers.attach(input),
    getComputer: async ({ computerID }) => computers.get(computerID),
    killComputer: async ({ computerID }) => {
      await computers.kill(computerID);
      return undefined;
    },
    setComputerTimeout: async ({ computerID, timeout }) =>
      computers.setTimeout(computerID, timeout),
    stopComputer: ({ computerID }) => computers.stop(computerID),
    startComputer: ({ computerID, timeout }) => computers.start(computerID, timeout),
    getComputerLogs: async ({ computerID }) => ({ logs: computers.logs(computerID) }),
    createLiveSession: async ({ computerID, surface, mode }) =>
      computers.liveSession(computerID, surface, mode ?? "watch"),
    openLiveSession: async () => {
      throw new ApiError(426, "Open it as a WebSocket.");
    },
  } as Handlers;
}
