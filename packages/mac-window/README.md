# @agentorg/mac-window

The AgentOrg Mac app's window: whether AgentOrg has connected, and "Agent Control", a card for each part of this Mac an agent can use (Terminal, Files, Screen, Your browser), each with the person's switch. It is drawn to the design, dark only, in the client's colours.

`npm run build` makes it a folder of static files in `dist`: `index.html`, `app.js` and `app.css`. The app builds that folder into its window (`frontendDist`). `npm run dev` rebuilds on each change and serves it at `http://localhost:5180/`, for the app's dev mode (`devUrl`).

## The seam

The page knows the app only through one interface, `Mac` in [src/mac.ts](src/mac.ts). The app holds the service's control token, so the page never sees it.

| The page calls              | What the app answers from                                                                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `setup()`                   | the service's `GET /v1/setup`                                                                                                                          |
| `setSwitch(capability, on)` | `PUT /v1/setup/{capability}`, which answers with each part: the service refuses no switch                                                              |
| `ask(capability, need?)`    | `POST /v1/setup/{capability}/ask`: a row's Set up, on the person's click; a 409 rejects with its `{ code, message }`, which the card shows as its line |
| `openSettings(need)`        | `POST /v1/setup/screen/settings`: one grant's pane in System Settings; the window doesn't call it                                                      |
| `openLoginItems()`          | the app itself: System Settings at Login Items, on the person's click                                                                                  |
| `connection()`              | `GET /v1/connection`                                                                                                                                   |
| `computers()`               | `GET /v1/computers`, those running or starting: each one's `name`, and `metadata.agent`, the agent's id                                                |
| `acting()`                  | `GET /v1/acting`                                                                                                                                       |
| `appState()`                | the app itself: `starting`, `running`, `starting again` or `turned off` (not allowed in the background)                                                |
| `onChanged(listener)`       | the app's event when its state changes                                                                                                                 |
| `fit(height)`               | the app sets the window's height to the page's, as the design's window fits its content                                                                |

The page reads every part every 2 seconds while the window shows, at once on focus, and at once when the app says something changed. What doesn't answer keeps its last reading, and while the app starts the driver again, the cards keep theirs. Until the first reading, the window shows only its title bar; with none after 5 seconds, it shows "Starting again", with the cards greyed. Turned off, it shows "Not allowed in the background" at once, with the cards greyed and "Open Login Items".

A switch brings nothing from macOS or a browser: turning Screen on opens its list of what is missing, and turning Your browser on opens its list of browsers. Only a row's "Set up" does, through `ask` with that row's need. For a screen grant the service decides what comes: each grant's first Set up brings macOS's request, and later ones its pane as well. For a browser, its inspect page. Meanwhile a missing grant's row shows its Set up.

The page draws its own header, "AgentOrg", under macOS's window buttons, and the window is dragged by it (`data-tauri-drag-region`).

The app's implementation, Tauri commands, takes the stand-in's place on one line in [src/main.tsx](src/main.tsx).

## In a browser

Outside the app, the page runs on a stand-in, [src/stand-in.ts](src/stand-in.ts), which answers in the service's shapes with one canned state of the design each, chosen by `?state=`:

`first-open` (the default), `all-on`, `screen-needs-more`, `browser-needs-more`, `no-browser-installed`, `connected`, `connected-acting`, `permission-withdrawn`, `starting`, `starting-again`, `not-allowed-in-the-background`.

A switch asks for nothing the person would see. A row's Set up acts as if the person allowed what it brings: a browser a moment later reads on; a grant reads granted, and the app starts the driver again for a moment. Open Login Items acts as if the person allowed AgentOrg there.

`npm test` runs its tests in a browser against the stand-in, and checks [the copies of the shell](#copies-of-the-shell).

## Copies of the shell

Five things in the page are copies of AgentOrg's shell, [`packages/shell`](https://github.com/uniac-ai/AgentOrg/tree/main/packages/shell) in the AgentOrg repository. A change in the shell is copied here by hand.

| Here                                          | Copied from, in `packages/shell`                                                                                                   |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `src/ui/button.tsx`                           | `src/ui/button.tsx`, byte for byte                                                                                                 |
| `src/ui/switch.tsx`                           | `src/ui/switch.tsx`, byte for byte                                                                                                 |
| `src/cn.ts`                                   | `src/cn.ts`, byte for byte                                                                                                         |
| the dark tokens in `src/styles.css`'s `:root` | the dark `:root` block of `static/app.css`, with `--line-strong`, `--secondary` and `--foreground` from `src/styles.css`'s `:root` |
| `hueOf` in `src/window.tsx`                   | `hueOf` in `src/fixed/face.tsx`                                                                                                    |

`Face`'s gradient in `src/window.tsx` is the window's own: the shell no longer has one. The window's font list, `--font-sans` in `src/styles.css`, is its own too, not a copy.

[`test/copies.test.ts`](test/copies.test.ts) checks the copies against the shell's build that this repository installs, inside `@agentorg/cli`: each token's value, every string of the button and the switch, and `hueOf`'s constants in their order. So a bump of `@agentorg/cli` whose shell changed one of them fails it until the copy is brought in step, or the difference is written here as the window's own. The build keeps nothing of `src/cn.ts` to compare.
