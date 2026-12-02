# Building and verifying a release

For anyone who wants to rebuild LocaLeaf's packages from source and check them, including the add-on reviewers
at addons.mozilla.org and the Chrome Web Store. A rebuild gives the same files, byte for byte.

The source package for reviewers (`release/localeaf-<version>-src.zip`, written by `npm run package` from the
commit) contains what the build needs: `extension/`, `scripts/`, `config/`, `package.json`, `package-lock.json`,
`tsconfig.json`, plus this file, the README, the license and third-party notices. Tests, benchmarks and development
tools are in the full repository on GitHub.

## Environment

- Linux, any distribution and architecture. Tested on Fedora 43, x86_64.
- Node.js 22 or 24 (tested: 22.22 with npm 10.9, and 24.23). Node 22 and Node 24 produce identical files.
- `curl` and `tar` (to fetch the engine), `zip` (to package).

The build needs no other tools: it bundles TypeScript with esbuild (pinned in `package-lock.json`) and copies files.
The icons are committed as PNG files (`extension/icons/`, rendered once from `localeaf.svg`).

## Steps

```sh
npm ci              # dependencies, exactly as in package-lock.json
npm run assets      # the TeX engine: texlyre-busytex 1.4.1, see below
npm run package     # release/localeaf-<version>.zip (Chromium) and release/localeaf-firefox-<version>.zip
```

`npm run package` refuses to replace existing zips of the same version (pass `-- --force` to replace them). The
Firefox package is `release/localeaf-firefox-<version>.zip`; compare it with the submitted file, for example by
unzipping both and running `diff -r`.

## What is in the package

**LocaLeaf's own code** (`background.js`, `content.js`, `page.js`, `popup.js`, `engine-worker.js`, and in
Chromium `offscreen.js`): bundled by esbuild from `extension/src/`, **not minified**. Source maps (`*.js.map`)
are left out of the release zips. `font-index.json`, `texlive-files.json` and `texlive-files.tsv` (the TeX Live
file map, one `file<TAB>package` per line) are copied from `config/` as they are. Each browser's bundle contains
only its own way of running the engine: `extension/src/background/engine-offscreen.ts` (Chromium) or
`engine-here.ts` (Firefox), chosen by `scripts/build.mjs`.

**The TeX engine** (`busytex/`): files from the release of
[texlyre-busytex](https://github.com/TeXlyre/texlyre-busytex) 1.4.1 (AGPL-3.0): TeX Live 2026 and Biber compiled
to WebAssembly with Emscripten. `npm run assets` downloads them from the library's GitHub release, the same way
the library's own npm package (`texlyre-busytex download-assets`) gets them:

- Archive: <https://github.com/TeXlyre/texlyre-busytex/releases/download/assets-v1.4.1/busytex-assets.tar.gz>
- SHA-256 of the archive: `4f63731fe4ec9238d877846074ab424350add6f6e956944def389e6752d2c78b`
- Source and build scripts of these files: <https://github.com/TeXlyre/texlyre-busytex> (the WebAssembly build
  of TeX Live comes from [busytex](https://github.com/busytex/busytex)).

The Firefox package ships these files **unmodified**. Each is byte-identical to the file of the same name in the
archive's `busytex/` folder:

| File | SHA-256 |
|---|---|
| `busytex.js` | `875b87795162cb26b15bd93cffa2e8739bcb900d623ab904029b39402508a1a4` |
| `busytex.wasm` | `8d1988fc58cd1611c3cbd6bd986c3e607e5ff44f1d94252207ff7aae4cee72e0` |
| `busytex_pipeline.js` | `60dd3820d4ce38423d53ce618f3554f8bedcbf0f340e4e2a55739fc87c4f827d` |
| `busytex_biber.js` | `e1a3ff55a120e392d3a7ef27f1bff1978c7a9d5978999296e39e1cfeac01d923` |
| `biber.js` | `f097b241ec1dfaff8c43b7c3e242a85c535d4a24b6252288da869d1a8b465c08` |
| `biber.wasm` | `6c2ddccf3b95e06b419d4aee5f88ef10ddec658ce760fabb34d7145371ff18c5` |
| `biber.data` | `9ea1357e6180477479b5edfe17538ba655ebebc03142a195d85fb1d47899df21` |
| `texlive-recommended.js` | `4354ad2040462400ca856e595cec970509c95f8d2ac87fb3e06e0e17ffc9033a` |

`texlive-recommended.js` and `biber.js` are Emscripten's file-package loaders: their very long lines are the
JSON list of the files inside the matching `.data` package, not minified code. Biber's `biber.js` contains an
`eval` in WebPerl's Perl-to-JavaScript bridge; Biber doesn't use it, and it runs in a Web Worker without access to
extension APIs.

`busytex/parts.json` is written by the build and lists the engine files that aren't in the package as such.

- **Firefox:** `texlive-recommended.data`, the TeX Live bundle (192 MiB), is not in the package. With it, the
  package would be over addons.mozilla.org's 250 MiB limit (and over its 100 MiB limit per file). LocaLeaf
  downloads it once, on first use, from an unmodified copy on GitHub Pages, repository
  [localeaf-engine](https://github.com/Delici0u-s/localeaf-engine), in three 64 MiB pieces (git refuses files over
  100 MB); `cat` of the pieces is the original file. GitHub Pages allows cross-origin downloads, so the add-on needs
  no host permission for it. LocaLeaf checks the joined file's SHA-256 (`7a912aa15f9e534b1948566771bf2510ca704fab3c3fdece7f75bc6558525a92`, the same as in
  the archive) before using it, and keeps it in the browser's cache storage. It is data that TeX reads, not code.
  See `extension/src/offscreen/host.ts` (`ensureDownloads`) and `extension/src/engine/assets.ts`.
- **Chromium:** the bundle is shipped in the package, in three gzipped parts (`.part0`–`.part2`) because of its
  size. The engine joins and unzips them when loading (`joinSplitAssets` in `extension/src/engine/worker.ts`).

## Code a reviewer may look at twice

- **`extension/src/page/socket-hook.ts`** wraps Overleaf's `window.io` (socket.io) with `Object.defineProperty`.
  This lets LocaLeaf open its own read-only connection to the project, like a second editor tab, and keep a
  live copy of the documents for compiling.
- **`extension/src/page/main.ts`** replaces `window.fetch` on the Overleaf page. It answers Overleaf's compile
  request (`/project/<id>/compile`) and output requests with the locally built PDF. Every other request goes
  through unchanged.
- **`extension/src/engine/worker.ts`, `skipLookupsOutsideTexlive`** wraps `XMLHttpRequest` inside the engine
  worker. busytex asks the package server for every file TeX doesn't find, including many that can't exist. The
  wrapper answers requests for files that TeX Live's file list (`texlive-files.tsv`) doesn't contain with status
  0 instead of sending them.
- **`extension/src/engine/xz.ts`** is LocaLeaf's own `.xz` decoder in plain TypeScript, used for TeX Live package
  archives from CTAN. Those archives are checked against the sha512 checksums of TeX Live's package list
  (`config/texlive-files.json`, `checksums`) before they are unpacked.
