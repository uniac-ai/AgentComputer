// Private desktop pack entry only. Nothing here is exported by the published SDK.
import { connect } from "@agentorg/sdk/client";
import { tools } from "@agentorg/sdk/interfaces";
import { desktopProvider } from "./desktop-unit.js";

declare const __AGENTCOMPUTER_DESKTOP_REVISION__: string;
export const desktopRevision: string =
  typeof __AGENTCOMPUTER_DESKTOP_REVISION__ === "string" ? __AGENTCOMPUTER_DESKTOP_REVISION__ : "";

export interface DesktopConnectorOptions {
  hubUrl: string;
  actorId: string;
  credential: string;
  signal: AbortSignal;
  /** The live Mac authorization and root, also checking the manager when supplied. */
  ready(caller?: string): boolean;
  service: {
    port: number;
    apiKey: string;
    workspaces: string;
    /** The host owns grant and acknowledged retirement over its private service pipe. */
    grant(
      agentDigest: string,
      childId: string,
      signal: AbortSignal,
    ): {
      folder: Promise<string>;
      retired: Promise<void>;
    };
  };
}

export async function startDesktopConnector(
  options: DesktopConnectorOptions,
): Promise<{ closed: Promise<void>; close(): Promise<void> }> {
  options.signal.throwIfAborted();
  if (!desktopRevision) throw new Error("The desktop connector pack is required.");
  const { hubUrl, actorId, credential } = options;
  const log = { info() {}, warn() {}, error() {} };
  const provider = desktopProvider(options, (child, methods) =>
    connect({
      ...child,
      hubUrl,
      log,
      exports: { tools },
      start(ctx) {
        ctx.exports.tools.implement(methods);
      },
    }),
  );
  const root = await connect({
    hubUrl,
    actorId,
    credential,
    ...provider.definition,
    log,
  }).catch(async () => {
    await provider.close();
    throw new Error("The desktop connector could not join.");
  });
  const leave = () => root.close();
  provider.signal.addEventListener("abort", leave, { once: true });
  const closed = root.closed.then(() => {
    provider.signal.removeEventListener("abort", leave);
    return provider.close();
  });
  if (provider.signal.aborted) {
    leave();
    await closed;
    throw new Error("The desktop connector stopped.");
  }
  return {
    closed,
    close() {
      void provider.close();
      return closed;
    },
  };
}
