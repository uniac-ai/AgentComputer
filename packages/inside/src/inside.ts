// What runs inside a computer's container: the same processes as this computer, kept to the
// workspace, behind a port only the service can use.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { ApiError } from "@agentorg/computer-base/error";
import { digestOf, privateFolder, sameToken } from "@agentorg/computer-base/store";
import { VERSION } from "@agentorg/computer-base/version";
import type { BrowserCommands } from "@agentorg/computer-browser/browser";
import type { components } from "@agentorg/computer-contract/schema";
import {
  INNER_PORT,
  INNER_TOKEN_VARIABLE,
  OUTSIDE_MACHINE_VARIABLE,
  OUTSIDE_WORKSPACE_VARIABLE,
} from "./client.ts";
import { startComputer } from "./computer.ts";

// The live protocols, which a socket on each surface speaks.

import { PROTOCOLS, type Surface } from "@agentorg/computer-live/live";

type Access = components["schemas"]["Access"];

/** Where the image puts its browser. */
const BROWSER = "/opt/browsers/headless-shell";

export async function serveInside({
  browserCommands: commands,
  ...options
}: {
  access: Access;
  browser: boolean;
  name: string;
  /** The command lines the browser starts, as the program gives them. */
  browserCommands: BrowserCommands;
}) {
  const token = process.env[INNER_TOKEN_VARIABLE];
  if (!token) throw new Error(`${INNER_TOKEN_VARIABLE} is not set.`);
  // What runs in here has no need of it.
  delete process.env[INNER_TOKEN_VARIABLE];
  const digest = digestOf(token);
  const running = startComputer(
    {
      id: "inside",
      ...options,
      ...(options.access === "none" ? {} : { workspace: "/workspace" }),
      outside: {
        workspace: process.env[OUTSIDE_WORKSPACE_VARIABLE],
        machine: process.env[OUTSIDE_MACHINE_VARIABLE],
      },
    },
    privateFolder(join(homedir(), ".agentcomputer")),
    {
      log: (line) => process.stdout.write(`${line}\n`),
      // The service sees the container end, and shows the computer as failed.
      failed: (reason) => {
        process.stderr.write(`${reason}\n`);
        process.exit(1);
      },
    },
    { browser: { path: BROWSER, sandbox: false, commands }, contained: true },
  );

  const route = async (request: IncomingMessage, response: ServerResponse) => {
    const given = /^Bearer (\S+)$/.exec(request.headers.authorization ?? "")?.[1];
    if (!given || !sameToken(given, digest)) return void response.writeHead(401).end();
    const { pathname } = new URL(request.url ?? "/", "http://localhost");
    if (pathname === "/ready") {
      const { browserTools, surfaces } = await running;
      response.writeHead(200, { "Content-Type": "application/json" });
      return void response.end(JSON.stringify({ browserTools, surfaces, version: VERSION }));
    }
    const endpoint = /^\/mcp\/(computer|browser)$/.exec(pathname)?.[1];
    if (!endpoint) return void response.writeHead(404).end();
    return (await running).handle(endpoint as "computer" | "browser", request, response);
  };
  const server = createServer((request, response) => {
    route(request, response).catch((error: unknown) => {
      if (response.headersSent) return void response.destroy();
      response.writeHead(error instanceof ApiError ? error.status : 500).end();
    });
  });
  server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    const given = /^Bearer (\S+)$/.exec(request.headers.authorization ?? "")?.[1];
    // URL.parse gives null for an address it can't read; a throw in this handler would end the
    // process.
    const url = URL.parse(request.url ?? "/", "http://localhost");
    const surface = /^\/live\/([a-z]+)$/.exec(url?.pathname ?? "")?.[1];
    const mode = url?.searchParams.get("mode");
    if (
      !given ||
      !sameToken(given, digest) ||
      !surface ||
      !Object.hasOwn(PROTOCOLS, surface) ||
      (mode !== "watch" && mode !== "operate")
    )
      return void socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    running
      .then((computer) => computer.openLive(surface as Surface, mode, request, socket, head))
      .catch(() => socket.destroy());
  });
  server.listen(INNER_PORT, "0.0.0.0");

  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      void running.then((computer) => computer.stop()).finally(() => process.exit(0));
    });
  await running;
}
