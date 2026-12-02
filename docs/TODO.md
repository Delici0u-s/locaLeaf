# LocaLeaf TODO

## Next release (after 0.2.1.3)

- [ ] Ask for the CTAN mirror only when needed: turning a site on asks only for that site. The popup asks for the
  mirror (its "Allow access to the mirror" button exists) once a project needs a TeX Live package that neither the
  bundle nor the package server has; until then such a project compiles on the server, with a notice saying why.
  (The mirror needs a host permission because CTAN mirrors send no CORS header; TeXlyre's package server does.)

## 0.2.0 / 0.2.1.3 (released)

- [ ] Performance: measure where compile time goes (engine, WASM runtime, page), fix the biggest costs, update
  `docs/BENCHMARKS.md`. Done so far: package-server lookups (skip files TeX Live lacks, remember misses), memory
  snapshot once (`dev/perf/profile.mjs` measures). Fast preamble for pdfLaTeX done (docs/PREAMBLE.md; reviewed and tested adversarially,
  `npm run test:engine:preamble`, 86 cases).
- [ ] Fast preamble, known slow paths (output correct): `\includeonly` makes every listed chapter a dependency of
  the format (editing a chapter means a rebuild); XeLaTeX/LuaLaTeX can't dump their fonts or Lua state.
- [x] Root cause of "TeX capacity exceeded" (below), time-boxed: not reproducible any more; the retry logs it now.
- [x] Firefox support: `npm run build:firefox`, `npm run package` makes `localeaf-firefox-<version>.zip`,
  `npm run test:e2e:firefox`. addons-linter: 0 errors (the bundle ships in 64 MB parts: AMO refuses files over 100 MB).
- [x] Firefox Add-ons: 0.2.1.3 listed (https://addons.mozilla.org/firefox/addon/localeaf/); the signed `.xpi` goes to
  the GitHub release as `localeaf-firefox-<version>.xpi`.
- [x] Before releasing: re-record the README GIF (`docs/media/race.gif`) with overleaf.com as the server side
  instead of a self-hosted server (done by the author).

## Requested (2026-11-23)

- [x] **Popup UI redesign.** Cards for site (switch), project (Local | Server), statistics (tiles) and grouped,
  labelled settings (`config/settings.ui.json`; unknown settings land in Advanced); light and dark.
  Was: **Popup UI redesign.** The current popup is a plain form. Needs a proper switch for local/server
  compiling, a clear status area, and settings grouped and explained instead of a raw key list.
  - [x] **Progress chip position:** a setting for where the chip goes: a screen corner, dragged into place in the
    page, or inline in Overleaf's PDF toolbar (in the empty space right of the download button, which sits
    right of Recompile). Inline needs a robust way to find that toolbar.
- [x] **Progress / first-load indicator in the page.** A status chip (after `statusDelayMs`) shows what LocaLeaf
  is doing: loading the project (docs/files done), starting the engine, TeX pass n, downloads with MB and %,
  plus the elapsed seconds. The same lines go to the console.
- [x] **Compile statistics.** Local vs. server counts, average and last time, per project and overall, in the
  popup (stored by the background). Shown plainly for now; part of the popup redesign.
- [x] **A real project compiles on the server but hangs locally** (the mirror loads, then no compile result).
  The progress output now shows where it is; a time limit falls back to the server. Waiting for the console
  output from that project to find the cause. Works now; a likely cause was found and fixed on the way:
  `joinTimeoutMs` was defined but never used, so an unanswered joinDoc waited forever.

## Robustness

- [x] Time limit for local compiles, then fall back to the server (`localTimeoutSeconds`, default 240).
- [x] Size limit for CTAN package downloads (`engine.maxCtanPackageMB`, default 60) and a download timeout.
- [x] Engine crash / out-of-memory: an aborted WASM module (out of memory, RuntimeError, …) used to break every
  later compile. The offscreen document now restarts the engine and the page retries once locally (e2e test
  simulates it with a test-build-only hook).
- [x] `minted` / shell-escape: detected (errors + shell-escape messages) and compiled on the server
  (`serverOnShellEscape`); engine test case.
- [ ] Root cause of the intermittent "TeX capacity exceeded" after fetching fonts (worked around by a retry;
  not reproducible natively). Seen once (2026-11-23): Awesome-CV, LuaLaTeX, `token memory size=1144653`, right after
  its fonts came from CTAN (sourcesans, 1741 files). Not reproduced on 2026-11-29 in 19 fresh-profile runs (Fira
  Sans ×10, Awesome-CV ×6 via the package server, ×3 via CTAN only). The retry now logs the error's context
  ("TeX capacity exceeded, running the pass again: …"); look there when it shows up again.

- [x] Intermittent rename failure in the extremes test: the logged mirror paths showed the file really was
  renamed to "umbenannt.tex.tex": a test timing bug (Ctrl+A before the rename box had focus), not LocaLeaf.
  The test now fills the box. (Tree changes are applied from Overleaf's requests and in-flight ones are awaited,
  which stays as a safeguard.)

- [x] Hang until the time limit when a new/reloaded tab needed the engine after Chrome had stopped the idle
  service worker (it waited for a "ready" message sent long ago). Fixed; e2e test stops the service worker.
  Also: timeouts on every real-time call, reconnect before the barrier, progress for each compile phase.

## Nice to have

- [x] Per-project build state across restarts (`engine.persistBuildMB`): first compile after reopening is
  incremental (book: 30 s / 5 passes → 13 s / 2 passes), instant when nothing changed.
- [x] Restart-engine button in the popup.
- [x] Warm-up race (`raceWhileCold`): until a tab's first local compile finishes, a compile not done within
  `raceHeadStartMs` also goes to the server and the first PDF wins; the local build finishes in the background,
  then compiles are local only. The losing server compile is stopped. e2e: `test/e2e/race.mjs`.
- [x] Packaged release: `npm run package` → `release/localeaf-<version>.zip` (no personal sites in it).
- [x] Faster first compile with non-bundled fonts: converted LuaTeX font caches and package-server files are
  kept in IndexedDB across engine restarts (`engine.persistCacheMB`). LuaLaTeX with Fira Sans: first compile of a
  new session 19 s → 3 s. XeLaTeX stays ~30 s on the first compile per session: its fontconfig scan lives only in
  memory in this build (no cache files to keep; tried a writable cachedir, it isn't used).

## Possible later

- [ ] Firefox support. Mostly reusable (page script, mirror, engine). Needed: an engine host without the
  offscreen API (Firefox background page, or a hidden extension page), a Firefox manifest from the same build
  (gecko id, `background.scripts`), and e2e tests via Puppeteer + WebDriver BiDi (Playwright can't load
  Firefox add-ons). Regular Firefox needs Mozilla-signed add-ons (free unlisted signing via `web-ext sign`).
  Check first in a spike: does a running compile keep the background page alive, and is the engine
  as fast in Firefox?
  Spike (2026-11-29):
  - Engine: unchanged code passes all engine tests in Firefox (`OLR_TEST_ENGINE=firefox npm run test:engine`),
    about as fast as Brave (recompiles 0–10 % slower, engine start 2.4 s vs 1.8 s).
  - Lifetime: Firefox suspends the MV3 background page after 30 s, even with an open port from the tab and a
    busy worker (a 90 s compile was cut off at 30 s). An extension API call every 10 s from the background
    (or a ping from the tab) keeps it alive for the whole compile. Plan: keep alive while tabs are connected,
    then the same idle shutdown as the offscreen document.
  - To check while building: release zip size against AMO's upload limit (zip is ~190 MB). Done: 183 MB zip, under
    the 200 MB limit; files over 100 MB are split. Two Firefox differences found on the way: match patterns and
    host permissions with a port don't match in Firefox (patterns now name no port, the content script checks the
    exact origin), and background listeners must be registered when the page starts.
