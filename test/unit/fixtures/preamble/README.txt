Real engine output for test/unit/preamble.test.ts (TeX Live 2026 / busytex 1.4.1, headless Brave, 2026-11-29).

small.tex compiled as project "small" (main.tex), default engine settings, fast preamble on:
  small.pdf       output.pdf (xref stream, object streams)
  normal.log      output.log of the normal compile
  normal.synctex  output.synctex.gz, gunzipped
  dump.log        the background dump's log (/olr-fmt/<hash>/output.log)
  dump.fls        the dump's recorder file
  meta.json       the dump folder (as the .fls names it), the main file and \begin{document}'s line
plain.tex (\pdfobjcompresslevel=0, \pdfcompresslevel=0) compiled normally:
  plain.pdf       output.pdf with a classic xref table

The engine's project folder and dump folder were read with a test-only hook (as test/engine/preamble.mjs does:
an esbuild banner that keeps busytex's pipeline reachable from Playwright's worker.evaluate).
