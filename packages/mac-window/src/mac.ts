// The seam between the window's page and the app under it. The page knows the app only through
// this interface. The app's implementation is Tauri commands, which hold the service's control
// token, so the page never sees it. The stand-in (stand-in.ts) answers in the same shapes.
// The service's parts are passed through as they come, so their types are the ones generated from
// AgentComputer's openapi.yaml.
import type { components } from "@agentorg/computer-contract/schema";

type Schemas = components["schemas"];

/** A part of this Mac an agent can use. */
export type Capability = Schemas["Switch"];

/** What a part needs: the screen's driver and its two grants, each browser, or the folders. */
export type NeedName = Schemas["NeedName"];
export type Need = Schemas["Need"];
export type NeedState = Need["state"];

/** `GET /v1/setup`: each part, the person's switch, whether it has all it needs, and each need. */
export type Setup = Schemas["Setup"];

/** `GET /v1/connection`: whether AgentOrg holds a connection, and since when. */
export type Connection = Schemas["Connection"];

/** `GET /v1/acting`: one who acted on a part in the last few seconds, the most recent first. */
export type Acting = Schemas["Acting"];

/** `GET /v1/computers`, those running or starting: a computer lent to now, as the service lists
 * it, the newest first. Only what the page reads is picked here; `metadata.agent` is the agent's
 * id. */
export type Computer = Pick<Schemas["Computer"], "name" | "startedAt" | "metadata">;

/** The app's own state: starting, running, bringing the driver or the service back, or turned off:
 * macOS doesn't allow it in the background (switched off in Login Items, or waiting for the
 * person's approval), so nothing of it runs. */
export type AppState = "starting" | "running" | "starting again" | "turned off";

/** The service's `Error`, as a part rejects with it: 409 where it refuses, with words for the
 * person; 503 while the service isn't there to answer. */
export type Refusal = Schemas["Error"];
/** A refusal with words for the card's line: a 409. */
export const isRefusal = (error: unknown): error is Refusal =>
  typeof error === "object" &&
  error !== null &&
  (error as Refusal).code === 409 &&
  typeof (error as Refusal).message === "string";

export interface Mac {
  /** Each part, read afresh. */
  setup(): Promise<Setup>;
  /** A card's switch. Turning it on asks for nothing. */
  setSwitch(capability: Capability, on: boolean): Promise<Setup>;
  /** A row's Set up, on the person's click; the service decides what it brings. A browser: its
   * inspect page. A screen grant: macOS's request the first time, and its pane as well after that.
   * With no need, nothing. 409: a Refusal. */
  ask(capability: Capability, need?: NeedName): Promise<Setup>;
  /** One grant's pane in System Settings, and nothing more. The window doesn't call it: a grant's
   * Set up is `ask`. It answers with each part; 409: a Refusal. */
  openSettings(need: NeedName): Promise<Setup>;
  /** Open Login Items, on the person's click while the app is turned off; macOS starts the app
   * once the person allows it there. */
  openLoginItems(): Promise<void>;
  connection(): Promise<Connection>;
  /** The computers this Mac is lent to now. */
  computers(): Promise<Computer[]>;
  acting(): Promise<Acting[]>;
  appState(): Promise<AppState>;
  /** Called when the app's state changes; returns the way to stop listening. */
  onChanged(listener: () => void): () => void;
  /** The page's height, so the window fits it, as the design's does. */
  fit(height: number): void;
}
