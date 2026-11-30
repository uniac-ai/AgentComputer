// The app hosting Cua Driver, as this computer asks it for the screen's grants: any app that runs
// the driver embedded, on the socket `serve --screen-socket` names, answers this. The app is the
// outermost one the driver's program is inside, as the screen finds it, and is known by its bundle
// identifier. The driver can't ask for its host's grants itself: macOS names the process that asks.
//
// On the person's click, the setup opens the app through the system, a new instance in the
// background, as `open -n -g -a <app> --args grant <need>`, one grant at a time. The app then:
// - makes macOS's request for each grant named, as its own process, so that what macOS asks names
//   the app, whatever started the service: Accessibility's alert, or Screen Recording's, which adds
//   the app to its list; Screen Recording's first where both are named;
// - asks for none already given;
// - opens no pane of System Settings: the setup opens it after the request;
// - waits a while for the person, and has the driver it runs read the grants again as each comes;
// - leaves a name it doesn't know, and ends by itself.
// It answers nothing to the service: `open` returns once the app is opened, and the screen reads
// the grants from the driver again.
import type { components } from "@agentorg/computer-contract/schema";

type NeedName = components["schemas"]["NeedName"];

/** The grants an app hosting the driver is asked for, by the names it is opened with. */
export const HOST_GRANTS = [
  "screen-recording",
  "accessibility",
] as const satisfies readonly NeedName[];
export type HostGrant = (typeof HOST_GRANTS)[number];

/** What the app is opened with to ask for one grant. */
export const grantArguments = (need: HostGrant) => ["grant", need];
