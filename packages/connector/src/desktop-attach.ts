// Project only the desktop attach operation from the SDK's existing types.
// No service defaults, extra request options or additional SDK exports.
import type { AttachOpts, Computer, ComputerInfo } from "@agentorg/computer-sdk";
import createClient from "openapi-fetch";

const path = "/v1/computers/attach";
type Body = Required<Pick<AttachOpts, "access" | "browser" | "screen" | "workspace" | "metadata">>;
type Created = ComputerInfo & Pick<Parameters<typeof Computer.connect>[1], "accessToken">;
type Json<T> = { content: { "application/json": T } };
export type Attach = {
  [path]: { post: { requestBody: Json<Body>; responses: { 201: Json<Created> } } };
};

export async function attachFolder(
  service: { port: number; apiKey: string },
  child: string,
  workspace: string,
  lifetime: AbortSignal,
  check: () => void,
) {
  const failed = () => new Error("The work folder could not be attached.");
  const { port, apiKey } = service;
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === 7731 || !apiKey)
    throw failed();
  const baseUrl = `http://127.0.0.1:${port}`;
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(5000)]);
  const valid = () => {
    signal.throwIfAborted();
    check();
  };
  const client = createClient<Attach>({
    baseUrl,
    headers: { Authorization: `Bearer ${apiKey}` },
    async fetch(request) {
      valid();
      if (
        request.url !== baseUrl + path ||
        request.method !== "POST" ||
        request.redirect !== "error"
      )
        throw failed();
      const response = await fetch(request);
      valid();
      if (response.redirected || response.url !== baseUrl + path || response.status !== 201)
        throw failed();
      return response;
    },
  });
  const { data } = await client.POST(path, {
    signal,
    redirect: "error",
    credentials: "omit",
    body: {
      access: "files",
      browser: false,
      screen: false,
      workspace,
      metadata: { grant: child },
    },
  });
  valid();
  if (
    data?.attached !== true ||
    data.access !== "files" ||
    data.workspace !== workspace ||
    data.browser !== false ||
    data.screen !== false ||
    data.metadata?.grant !== child ||
    !/^c_[a-f0-9]{18}$/.test(data.computerID) ||
    typeof data.accessToken !== "string" ||
    !data.accessToken ||
    data.endpoints.browser !== null ||
    data.endpoints.screen !== null
  )
    throw failed();
  const url = `${baseUrl}/v1/computers/${data.computerID}/mcp/computer`;
  if (data.endpoints.computer !== url) throw failed();
  return { url, token: data.accessToken };
}
