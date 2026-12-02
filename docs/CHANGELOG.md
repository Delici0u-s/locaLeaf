# Changelog

## 0.2.1.3 (2026-12-02)

Version `0.2.1-mozilla.3`, the version on Firefox Add-ons and the Chrome Web Store.

- Firefox: the TeX Live bundle (192 MiB) is downloaded once on first use from LocaLeaf's
  [engine repository](https://github.com/Delici0u-s/localeaf-engine) on GitHub Pages (an unmodified copy, checked
  by SHA-256), instead of shipping in the package: the package drops from 232 MB to 77 MB, every busytex file in it
  is byte-for-byte the upstream release, and the download needs no extra permission.
- Turning LocaLeaf on for a site takes one click: the browser closes the popup while its permission prompt is
  open, so the background now finishes the job once the permission is granted.
- Fixed: pressing Stop while the engine was starting could leave the compile hanging.
- The PDF check of the fast preamble ignores the dates and IDs in XMP metadata (documents with hyperxmp and the
  like no longer lose their format to a timestamp).
- The build is reproducible on any Linux with Node 22 or 24: icons are committed PNGs (no ImageMagick), and the
  TeX Live and font indexes are readable text in the source. See [BUILDING.md](BUILDING.md).

## 0.2.1 (2026-12-01)

- CTAN archives are unpacked by LocaLeaf's own .xz decoder (plain TypeScript, `extension/src/engine/xz.ts`)
  instead of the xz-decompress library, whose WebAssembly was embedded as base64 text; addons.mozilla.org
  rejects such embedded code as obfuscated. Tested against the xz tool and real CTAN archives.
- Firefox: needs version 140 or newer (the manifest's data-collection declaration, which addons.mozilla.org
  requires, came with 140).
- Rebuilds are byte-identical (the icons no longer carry the build time).

## 0.2.0 (2026-12-01)

- Firefox support (128 or newer): the same extension, with the engine in Firefox's background page.
- Faster first compiles: the engine no longer asks the package server for files TeX Live doesn't have, and
  remembers the server's "not found" answers for a week (setting), so a new browser session doesn't ask again.
  Beamer example: 11.0 → 9.7 s, and 7.3 s with no network requests after a browser restart.
- Every compile is about 80 ms faster (the engine's memory snapshot is taken once).
- Fast preamble (pdfLaTeX, on by default): the preamble is compiled once in the background and later passes
  start from it, after a check that the result is identical to a normal compile. Thesis example: 2.8 → 1.4 s
  per pass. Details: [PREAMBLE.md](PREAMBLE.md).
- A TeX run that crashes no longer leaves the engine broken until it restarts.
- Compiling starts on the click: the editor's text is compiled while Overleaf still waits for the server to
  confirm your edits, and used if the server's text turns out the same (setting "Start compiling on the click").
- With Overleaf's Auto compile on, the compile starts 0.5 s after you stop typing (setting) instead of Overleaf's
  own 2.5–5 s wait, which exists only so a server compile doesn't miss your latest edit.
- history-ot projects (Overleaf's newer document format): edits are applied as they arrive instead of fetching
  the document again before each compile, which saved two round trips to the server per compile. Docs with
  tracked changes are still fetched again.
- Security (from an adversarial review; tests in `test/engine/security.mjs`, `test/e2e/security.mjs` and
  `test/unit/security.test.ts`):
  - Projects are isolated in the engine: only the compiling project is in its file system, the others (of any
    site) wait in memory, and saved builds are kept per site. Before, a document could read other loaded projects
    by absolute path or list them from Lua.
  - Scripts in an Overleaf page can only move the progress chip; before, they could change any setting, including
    the package server. A tab works only on its own project, and its Stop restarts the engine only when the engine
    works for that tab.
  - File names and project ids that would reach outside the project's folder are refused.
  - Every request is checked against the exact enabled origin (before: only the first, so another port of an
    enabled host could use the others).
  - CTAN archives are used only if their sha512 matches TeX Live's package list, now shipped in
    `config/texlive-files.json.gz`; downloads and unpacking have size limits.
  - The package server and the CTAN mirror must be `https` (or `http` on localhost). Saved package-server files
    are tied to the server they came from (the caches are rebuilt once after this update).
  - Source changes are detected with SHA-256 instead of a 32-bit hash.
  - Enabling a plain-`http` site (other than localhost) asks for confirmation.
  - `npm run package` never includes test hooks, and refuses to replace an existing release unless `--force`.
- The TeX Live bundle ships gzipped in its parts (271 → 233 MB unpacked), under addons.mozilla.org's 250 MiB limit.
- Fixed: during the warm-up race, a server answer without a PDF ("A previous compile is still running") won
  over the local PDF. Only a finished server PDF counts now.

## 0.1.0 (2026-11-24)

First release.

- Compiles Overleaf projects locally with TeX Live 2026 in WebAssembly: pdfLaTeX, XeLaTeX and LuaLaTeX, with
  BibTeX, Biber and makeindex. Overleaf's compile options apply (main document, compiler, draft mode, stop on
  first error).
- The PDF, log, error markers, SyncTeX and the download button work in Overleaf's own interface.
- A live copy of the project follows every edit, including collaborators' edits, so compiling needs no
  request to the server.
- Packages and fonts outside the bundle are downloaded once and cached; projects keep their last build
  across browser restarts.
- Falls back to the server, with a notice, when a project needs something the local engine can't do
  (shell escape, missing packages or fonts), when a local compile takes too long, or when LocaLeaf itself
  fails. LaTeX errors in your document are shown as usual.
- While a tab warms up, a slow first compile also runs on the server, and the first PDF wins.
- Popup: switch per site, local or server per project, engine status and restart, live status, statistics,
  all settings. Progress indicator next to the download button; toolbar badge while busy.
