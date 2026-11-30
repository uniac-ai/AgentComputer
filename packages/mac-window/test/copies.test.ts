// The page's copies of AgentOrg's shell, against the shell's build that this repository installs
// inside @agentorg/cli: the dark tokens, as a browser resolves them, every string of the button and
// the switch, and hueOf's constants. A bump of @agentorg/cli whose shell changed one of them
// fails here until the copy is brought in step, or the difference is written in this package's
// README as the window's own. The build has nothing of cn.ts to compare, and Face's gradient is
// the window's own.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { chromium } from "@playwright/test";

/** The shell's build, in @agentorg/cli's own files, where `npm ci` installs it. */
const SHELL = new URL(
  "../../../node_modules/@agentorg/cli/dist/node_modules/@agentorg/shell/dist/",
  import.meta.url,
);
const shell = (file: string) => readFileSync(new URL(file, SHELL), "utf8");
const here = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("each dark token has the shell's value", async (t) => {
  const root = /^:root \{([^}]*)\}/m.exec(here("src/styles.css"))?.[1] ?? "";
  const names = root.match(/--[\w-]+(?=:)/g) ?? [];
  assert.notEqual(names.length, 0, "src/styles.css has no tokens in its :root");
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ colorScheme: "dark" });
  /** What each token comes to on a page with `css` alone. */
  const tokens = async (css: string) => {
    const tab = await context.newPage();
    await tab.addStyleTag({ content: css });
    return tab.evaluate((names) => {
      const style = getComputedStyle(document.documentElement);
      return Object.fromEntries(names.map((name) => [name, style.getPropertyValue(name)]));
    }, names);
  };
  assert.deepEqual(await tokens(here("dist/app.css")), await tokens(shell("app.css")));
});

for (const file of ["src/ui/button.tsx", "src/ui/switch.tsx"]) {
  test(`every string of ${file} is in the shell's build`, () => {
    const strings = here(file)
      .split("\n")
      .filter((line) => !line.startsWith("import ") && line !== '"use client"')
      .flatMap((line) => line.match(/"[^"]*"/g) ?? []);
    assert.notEqual(strings.length, 0, `${file} has no strings`);
    const app = shell("app.js");
    assert.deepEqual(
      strings.filter((quoted) => !app.includes(quoted)),
      [],
    );
  });
}

test("hueOf has the shell's constants, in its order", () => {
  const hueOf = /const hueOf = [^;]*/.exec(here("src/window.tsx"))?.[0] ?? "";
  const constants = hueOf.match(/\b\d+\b/g) ?? [];
  assert.notEqual(constants.length, 0, "src/window.tsx has no hueOf");
  const inOrder = new RegExp(constants.map((n) => `(?<![\\w.])${n}(?![\\w.])`).join("[^;]{1,40}?"));
  assert.ok(
    inOrder.test(shell("app.js")),
    `the shell's build has no hueOf with ${constants.join(", ")}, in that order`,
  );
});
