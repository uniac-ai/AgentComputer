// This computer's screen, through Cua Driver, the second of its two files: the pinned driver
// behind a proxy that refuses a click in the background, and run embedded as an app hosting it
// runs it, each inside the screen test image; and an app macOS hasn't let be controlled.
import assert from "node:assert/strict";
import test, { before, describe } from "node:test";
import { AUTOMATION } from "@agentorg/computer-screen/screen";
import {
  done,
  IMAGE,
  overStandIn,
  type Ran,
  ranInImage,
  root,
  run,
  window,
} from "./screen-setup.ts";

describe("on a lent machine, with the pinned driver behind a proxy that refuses a click in the background", {
  skip: !IMAGE && "needs AGENTCOMPUTER_TEST_SCREEN_IMAGE",
}, () => {
  type PutBack = {
    error?: string;
    before: { x: number; y: number };
    after: { x: number; y: number };
    afterFailed: { x: number; y: number };
    desktop: unknown;
    refused: { isError: boolean; text: string; structured?: unknown };
    failedAfter: { isError: boolean; text: string };
    calls: { name: string; args?: Record<string, unknown>; text?: string }[];
    logs: string[];
  };
  let out: PutBack;
  before(
    async () => {
      const { stdout } = await run(
        "docker",
        [
          "run",
          "--rm",
          "-v",
          `${root}:/repo:ro`,
          IMAGE as string,
          "node",
          "/repo/test/fixtures/screen-put-back.mjs",
        ],
        { maxBuffer: 64 * 1024 * 1024 },
      );
      out = JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}");
      assert.equal(out.error, undefined, out.error);
    },
    { timeout: 180_000 },
  );

  test("a click refused before anything was sent is made once in the foreground, and the real pointer ends where it was", () => {
    assert.deepEqual(
      [out.refused.isError, out.refused.text, out.refused.structured],
      [
        false,
        "It couldn't be done in the background in that window, so it was clicked in the foreground, which brings the window forward; the person's pointer was put back where it was. See the window to check that it took effect.",
        { delivery: "foreground", pointer_back: true },
      ],
    );
    const clicks = out.calls.filter((one) => one.name === "click");
    assert.deepEqual(
      clicks.map((one) => [one.args?.delivery_mode, one.args?.x]),
      [
        ["background", 77],
        ["foreground", 77],
        ["background", 78],
      ],
    );
    // The foreground click moved the real pointer to the point, through X11's own input …
    const [answered] = out.calls.filter((one) => one.name === "answered");
    assert.match(
      answered?.text ?? "",
      /delivery_mode=foreground, path=x11_xtest_fg.*screen_point=\(\d+, \d+\)/,
    );
    // … and one move put it back where it was, in the whole screen's last picture, half the screen.
    assert.deepEqual(out.desktop, {
      ...(out.desktop as object),
      screenshot_width: 960,
      screenshot_original_width: 1920,
    });
    assert.deepEqual(
      out.calls.filter((one) => one.name === "move_cursor").map((one) => one.args),
      [{ scope: "desktop", x: out.before.x / 2, y: out.before.y / 2 }],
    );
    assert.deepEqual(out.after, out.before);
    assert.ok(
      out.logs.some((line) =>
        /made in the foreground; the person's pointer was put back/.test(line),
      ),
      out.logs.join("\n"),
    );
  });

  test("a click that failed after it may have been sent is refused, and never sent again", () => {
    assert.deepEqual(
      [out.failedAfter.isError, out.failedAfter.text],
      [true, "click failed: the posting task stopped after the press"],
    );
    assert.deepEqual(out.afterFailed, out.before);
    assert.equal(out.calls.filter((one) => one.name === "click" && one.args?.x === 78).length, 1);
  });
});

describe("with the pinned driver run embedded, as an app hosting it runs it", {
  skip: !IMAGE && "needs AGENTCOMPUTER_TEST_SCREEN_IMAGE",
}, () => {
  let out: Ran;
  before(
    async () => {
      out = await ranInImage("--embedded");
    },
    { timeout: 180_000 },
  );

  test("the service reaches it through the host's socket: the agent sees and acts, and the person watches", () => {
    assert.deepEqual(out.screenOffered, { capability: "screen", ready: true });
    assert.deepEqual(out.attached.tools, ["see", "act", "apps"]);
    assert.match(done(out.see), /"screen-test"/);
    assert.match(done(out.apps), /"screen-test"/);
    assert.equal(out.ran, "screen-ok\n");
    assert.deepEqual(out.watched.frames, ["PNG"]);
    assert.equal(out.liveRan, "live-ok\n");
    assert.equal(out.besideRan, false);
    assert.equal(out.frontRan, "front-ok\n");
    assert.deepEqual(
      [out.pointer.clicked, out.pointer.afterAll],
      [out.pointer.before, out.pointer.before],
    );
    assert.ok(!out.logs.some((line) => /is available \(you have/.test(line)), out.logs.join("\n"));
  });
});

test("an app macOS hasn't let be controlled through scripting is said in plain words before the driver's", async (t) => {
  for (const lent of [false, true]) {
    const { call } = await overStandIn(t, lent);
    const refused = await call("act", { action: "hotkey", keys: ["cmd", "s"], ...window });
    assert.equal(refused.isError, true);
    assert.deepEqual(
      refused.content.map((one) => one.text),
      [
        AUTOMATION,
        "hotkey refused (automation_consent_required): Save needs TextEdit's scripting interface, and macOS hasn't given consent to control TextEdit. Nothing was sent.",
      ],
    );
    // Any other combination is as the driver answers it.
    const pressed = await call("act", { action: "hotkey", keys: ["cmd", "c"], ...window });
    assert.equal(pressed.isError, undefined);
  }
});
