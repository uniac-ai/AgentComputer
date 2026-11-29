// A program that takes the published SDK and its connector, compiled against the packed package's
// own types, as a consumer's strict build would.
import { Computer } from "@agentorg/computer-sdk";
import {
  type ComputerProvider,
  type ComputerProviderOptions,
  startComputerProvider,
} from "@agentorg/computer-sdk/connector";

const options: ComputerProviderOptions = {
  hubUrl: "ws://127.0.0.1:1",
  actorId: "act_0000000000000000",
  credential: "credential",
  dir: "connector",
  dataFolder: "data",
  macRecord: null,
  timing: { pingEveryMs: 30_000, firstDelayMs: 1_000 },
  log: { info() {}, warn() {}, error() {} },
};

export async function start(): Promise<ComputerProvider> {
  const provider = await startComputerProvider(options);
  const missing: string[] = await provider.switchOn(["terminal"]);
  const found: boolean = await provider.macService(AbortSignal.timeout(1));
  void [missing, found, Computer.serviceInfo];
  return provider;
}
