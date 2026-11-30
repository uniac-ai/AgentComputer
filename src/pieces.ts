// What this computer is handed of the browser and the screen: their own functions, as this
// computer's pieces.ts asks for them.
import { browsers, debuggingOn, here, ownBrowser } from "@agentorg/computer-browser/own-browser";
import { channelProgram, DEFAULT_CHANNEL, playwright } from "@agentorg/computer-browser/playwright";
import { driverApp, infoValue } from "@agentorg/computer-screen/driver-app";
import {
  driverGrants,
  findDriver,
  onlyGrantsMissing,
  QUIET,
  quiet,
  SCREEN_TOOLS,
  screenCheck,
} from "@agentorg/computer-screen/screen";
import type { Pieces } from "@agentorg/computer-this-computer/pieces";

export const PIECES: Pieces = {
  browser: { DEFAULT_CHANNEL, playwright, channelProgram, here, browsers, debuggingOn, ownBrowser },
  screen: {
    SCREEN_TOOLS,
    QUIET,
    quiet,
    findDriver,
    screenCheck,
    onlyGrantsMissing,
    driverGrants,
    driverApp,
    infoValue,
  },
};
