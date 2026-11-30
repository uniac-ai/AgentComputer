// What this computer takes of the browser and the screen, which the program hands in: each piece's
// own functions, as it exports them. This package imports neither; what it needs of them is here.
import type { components } from "@agentorg/computer-contract/schema";
import type { ComputerOptions } from "@agentorg/computer-inside/computer";

type Readiness = components["schemas"]["Readiness"];

/** The browser a computer of this machine starts, as the inside takes it. */
export type BrowserConfig = ComputerOptions["browser"];

/** The system the person's browsers are looked for on: this one, unless a test stands in. */
export interface Where {
  platform: NodeJS.Platform;
  home: string;
  /** Where macOS apps are looked for. */
  applications: string[];
}

/** One browser the person may have, as this machine has it. */
export interface BrowserKind {
  browser: "chrome" | "edge" | "named";
  name: string;
  /** Where the person switches on remote debugging. */
  page: string;
  /** Its user data folder, where it writes DevToolsActivePort. */
  folder: string;
  /** Whether it is here: one whose folder the service was given is taken to be. */
  installed: boolean;
  /** Its app or program, where this can open it; none for a folder named by the service. */
  at?: string | undefined;
}

/** The browser's: where a headless one's program is, and the person's own. */
export interface BrowserPiece {
  /** Playwright's browser channel when none is named. */
  DEFAULT_CHANNEL: string;
  /** playwright-core, loaded: it throws where it isn't installed with the service. */
  playwright(): unknown;
  /** Where Playwright finds a browser channel's program on this machine, if it is installed. */
  channelProgram(channel: string): string | undefined;
  /** This machine, as the person's browsers are looked for on it. */
  here(): Where;
  /** The person's browsers, Chrome then Edge, installed or not, or the one whose folder is set. */
  browsers(folder: string | undefined, where: Where): BrowserKind[];
  /** Whether a browser's remote debugging is on, as its user data folder says. */
  debuggingOn(folder: string): Promise<boolean>;
  /** The person's browser on this machine, and where it is reached, or why it can't be. */
  ownBrowser(
    folder: string | undefined,
  ): Promise<{ ready: true; name: string; endpoint: string } | { ready: false; reason: string }>;
}

/** Where Cua Driver is: its program, and, for one an app hosts, the socket that app runs it on. */
export interface DriverAt {
  program: string;
  socket?: string | undefined;
}

/** Cua Driver's two grants, as it reads them for the app whose grants it uses, and why if not. */
export interface Grants {
  accessibility?: boolean;
  screen_recording?: boolean;
  reason?: string;
}

/** Whether the screen can be reached here: its readiness, the driver found, its grants on macOS. */
export interface ScreenCheck {
  readiness: Readiness;
  driver?: DriverAt;
  grants?: Grants;
}

/** The screen's: Cua Driver, its checks and its grants, and the app it is inside. */
export interface ScreenPiece {
  /** The agent's screen tools. */
  SCREEN_TOOLS: string[];
  /** What every Cua Driver this starts is told, as environment variables. */
  QUIET: Readonly<Record<string, string>>;
  /** The driver's environment. */
  quiet(): NodeJS.ProcessEnv;
  /** Cua Driver at what `serve` named of it, or, with no program named, wherever it is found. */
  findDriver(given?: Partial<DriverAt>): DriverAt | undefined;
  /** Whether the screen can be reached here, and what to do where it can't. */
  screenCheck(
    given?: Partial<DriverAt> & { setupIn?: string | undefined },
    platform?: NodeJS.Platform,
  ): Promise<ScreenCheck>;
  /** Whether all the screen lacks is macOS's grants. */
  onlyGrantsMissing(checked: ScreenCheck): boolean;
  /** The driver's two grants on macOS, as it says for the app whose grants it uses. */
  driverGrants(driver: DriverAt): Promise<Grants>;
  /**
   * The outermost app the driver is inside, where it is in one: its name, as System Settings lists
   * the grants, and whether the driver is its own program.
   */
  driverApp(program: string): Promise<{ app: string; name: string; own: boolean } | undefined>;
  /** One string in an app's Info.plist, where it has it. */
  infoValue(app: string, key: string): Promise<string | undefined>;
}

/** The pieces this computer is put together with. */
export interface Pieces {
  browser: BrowserPiece;
  screen: ScreenPiece;
}
