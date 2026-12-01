# LocaLeaf privacy policy

Last updated: 2026-12-02. Applies to the LocaLeaf browser extension (Chrome Web Store, Firefox Add-ons, Edge
Add-ons and the releases on GitHub).

**In short:** LocaLeaf compiles your Overleaf projects inside your browser. Your documents are not sent to the
developer or to anyone else. The developer runs no server, collects no analytics and has no access to your data.

## What LocaLeaf handles

On the Overleaf sites you turn LocaLeaf on for (and only there), it reads the open project's documents and files,
the same way a second Overleaf editor tab does, to compile them with the TeX engine that runs in your browser. The
resulting PDF is shown in Overleaf's own preview. This content stays on your device.

## What LocaLeaf stores on your device

- Settings, the sites you turned LocaLeaf on for, and per project whether it compiles locally or on the server.
- Compile statistics: per project id, how many compiles ran locally or on the server and how long they took.
- Caches in the browser's storage: TeX packages and fonts downloaded earlier, the TeX Live bundle (Firefox
  version), and the files of recent builds, so later compiles start faster.
- A cache of the project's binary files (images and the like), kept in the Overleaf site's own browser storage, so
  they aren't downloaded again on every visit.

All of this stays in your browser. Uninstalling LocaLeaf deletes everything except that last cache, which goes
when you clear the Overleaf site's data in the browser. The popup can also reset the settings, and Overleaf's
"Clear cached files" clears a project's build files.

## Network requests

- **Your Overleaf server:** LocaLeaf talks to the Overleaf site you are using, like the editor does, with your
  existing login. Nothing is sent anywhere else on its behalf.
- **GitHub (Firefox version only):** on first use, LocaLeaf downloads the TeX Live bundle (about 190 MB) once
  from LocaLeaf's GitHub releases (`github.com`, served from `release-assets.githubusercontent.com`). The request
  contains nothing about you or your documents.
- **TeX package server** (by default TeXlyre's TeX Live file server, `texlive2026.texlyre.org`): when a document
  needs a TeX file or font that the bundled TeX Live doesn't contain, LocaLeaf asks this server for it by file name
  (for example `IEEEtran.cls`). The request contains only that name, which can be a name written in your document
  (for example a misspelled `\input`), not the document's content.
- **CTAN mirror** (by default `ftp.fau.de`): if the package server doesn't have a file, LocaLeaf downloads the
  whole TeX Live package by its name. Only archives whose checksum matches TeX Live's package list are used.

These servers see your IP address, as with any web request. Downloaded files are cached, so each is requested
once. You can change both servers, or turn them off (the popup's settings under "Packages outside the built-in
bundle"); projects that need more than the built-in bundle then compile on your Overleaf server as usual.

## What LocaLeaf does not do

- No analytics, tracking, advertising or telemetry.
- No selling or transferring of data to anyone, and no use of data for anything other than compiling your project.
- No access to sites you haven't turned it on for.

## Contact

Questions and reports: <https://github.com/Delici0u-s/locaLeaf/issues>. Changes to this policy are made in this
file; its history is in the repository.
