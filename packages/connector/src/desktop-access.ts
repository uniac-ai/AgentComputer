// Desktop grants expose the service's three work-folder operations. All actual
// file I/O and the independent containment checks belong to the service.
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { Refused } from "@agentorg/sdk";
import type { ToolEntry } from "@agentorg/sdk/interfaces";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import type { DesktopConnectorOptions } from "./desktop.js";
import { attachFolder } from "./desktop-attach.js";
import { toolAnswer } from "./tool-answer.js";

const path = z
  .string()
  .min(1)
  .max(255)
  .regex(/^(?!\.{1,2}$|~)[^/\\:\p{Cc}]+$/u)
  .describe("One file name in the work folder, without a directory.");
const operations = [
  {
    name: "list",
    description: "List the regular files in this agent's work folder.",
    input: z.strictObject({}),
  },
  {
    name: "read",
    description: "Read one regular file in this agent's work folder.",
    input: z.strictObject({
      path,
      offset: z.int().positive().optional(),
      limit: z.int().positive().optional(),
    }),
  },
  {
    name: "edit",
    description:
      "Replace exact text in one regular file in this agent's work folder. Use empty old_text to create a file.",
    input: z.strictObject({
      path,
      old_text: z.string(),
      new_text: z.string(),
      replace_all: z.boolean().optional(),
    }),
  },
];

export const fileTools = operations.map(({ name, description, input }) => ({
  name,
  description,
  inputSchema: z.toJSONSchema(input, { target: "draft-7" }) as z.infer<
    typeof ToolEntry
  >["inputSchema"],
}));

export function permitFile(name: string, args: Record<string, unknown>) {
  const operation = operations.find((item) => item.name === name);
  if (!operation) throw new Refused("unknown", "This work folder has no such tool.");
  if (!operation.input.safeParse(args).success)
    throw new Refused("invalid", "Use one regular file name in the work folder.");
}

export function denied(): never {
  throw new Refused("forbidden", "This work folder is unavailable.");
}

function directory(path: string) {
  const info = lstatSync(path);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o077) !== 0 ||
    realpathSync.native(path) !== path
  )
    denied();
  return info;
}

/** Verify the folder issued by the service before attach and on subsequent use. */
export function folderFor(root: string, digest: string, folder: string) {
  if (!/^[a-f0-9]{64}$/.test(digest) || folder !== join(root, digest)) denied();
  const parent = directory(root);
  const issued = directory(folder);
  return () => {
    const current = directory(root);
    const child = directory(folder);
    if (
      current.dev !== parent.dev ||
      current.ino !== parent.ino ||
      child.dev !== issued.dev ||
      child.ino !== issued.ino
    )
      denied();
  };
}

/** This is one managed child's connection. Reconnecting it after loss would
 * require new authority. The host and service revoke the attachment on abort. */
export function workFolder(
  service: DesktopConnectorOptions["service"],
  grant: {
    root: string;
    agent: string;
    child: string;
    signal: AbortSignal;
    current(): boolean;
    authorize(): Promise<void>;
    retire(): void;
  },
) {
  const { root, agent, child, signal } = grant;
  const check = () => {
    if (signal.aborted || !grant.current()) denied();
  };
  const authorize = async () => {
    check();
    await grant.authorize();
    check();
  };
  const digest = agentDigest(root, agent);
  const mcp = new Client({ name: "agentorg", version: "0" });
  let opening: Promise<() => void> | undefined;
  let retirement = Promise.resolve();

  async function open() {
    await authorize();
    check();
    const { port, apiKey, workspaces } = service;
    if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 7731 || !apiKey)
      denied();
    const permission = service.grant(digest, child, signal);
    retirement = permission.retired;
    void retirement.catch(() => grant.retire());
    const folder = await permission.folder;
    await authorize();
    check();
    const verify = folderFor(workspaces, digest, folder);
    const valid = () => {
      check();
      verify();
    };
    const { url, token } = await attachFolder(service, child, folder, signal, valid);
    valid();
    mcp.onclose = () => grant.retire();
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
      async fetch(input, init) {
        await authorize();
        valid();
        if (String(input) !== url) denied();
        return fetch(input, {
          ...init,
          redirect: "error",
          signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
        });
      },
    });
    await mcp.connect(transport);
    valid();
    return valid;
  }

  return {
    async call(name: string, args: Record<string, unknown>) {
      permitFile(name, args);
      try {
        opening ??= open();
        const verify = await opening;
        verify();
        const result = await mcp.callTool({ name, arguments: args });
        verify();
        return toolAnswer(result);
      } catch {
        grant.retire();
        denied();
      }
    },
    async close() {
      if (!opening) return;
      await opening.catch(() => {});
      const drained = await Promise.allSettled([mcp.close(), retirement]);
      if (drained.some((part) => part.status === "rejected")) denied();
    },
  };
}

/** Different enrolled roots never share an agent directory. */
export function agentDigest(root: string, agent: string) {
  return createHash("sha256")
    .update(JSON.stringify([root, agent]))
    .digest("hex");
}
