// The live protocols: each of a computer's live surfaces is a WebSocket in a small protocol of its
// own, named here, with the largest message each takes, and a socket on one is taken here, then
// given to the surface's own stream. The streams are their parts' own: its terminals and who is
// acting, its files and its load, which the inside holds, its browser, which browser-live.ts
// holds, and the machine's screen, which screen-live.ts holds.
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { components } from "@agentorg/computer-contract/schema";
import { type WebSocket, WebSocketServer } from "ws";

type Schemas = components["schemas"];
export type Surface = Schemas["Surface"];
export type LiveMode = Schemas["LiveMode"];
export type SurfaceInfo = Schemas["SurfaceInfo"];
export const PROTOCOLS: Record<Surface, string> = {
  terminal: "terminal@1",
  files: "files@1",
  browser: "screencast@1",
  load: "metrics@1",
  presence: "presence@1",
  screen: "screen@1",
};

/** No terminal@1 message is larger, either way. A larger one closes its socket. */
const MAX_MESSAGE = 64 * 1024;
/** The most bytes one read gives or one write takes, so no message is ever a large one. */
export const MAX_PART = 1024 * 1024;

/** A files@1 message is a part of a file at most; a larger one closes its socket, as there. */
const SERVERS: Record<Surface, WebSocketServer> = {
  terminal: new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE }),
  files: new WebSocketServer({ noServer: true, maxPayload: MAX_PART }),
  browser: new WebSocketServer({ noServer: true }),
  load: new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE }),
  presence: new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE }),
  screen: new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE }),
};

/**
 * Take an upgraded request as a socket on one surface, and give it to that surface's stream, where
 * there is one here; where there isn't, the socket is closed, saying so.
 */
export function openSurface(
  surface: Surface,
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  stream: ((ws: WebSocket) => void) | undefined,
) {
  socket.on("error", () => socket.destroy());
  SERVERS[surface].handleUpgrade(request, socket, head, (ws) => {
    ws.on("error", () => ws.terminate());
    if (stream) stream(ws);
    else ws.close(1011, `There's no ${surface} here.`);
  });
}
