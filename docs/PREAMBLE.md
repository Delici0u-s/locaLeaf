# Fast preamble (cached preamble format)

Research done on 2026-11-29 in the real engine (texlyre-busytex 1.4.1, TeX Live 2026, headless Brave), then
implemented in `extension/src/engine/preamble.ts` (the TeX driver and pure helpers) and
`extension/src/engine/format-cache.ts` (building, verifying, using and keeping formats). The settings are
`engine.preambleCache*` in `config/settings.defaults.json`.

Differences from this design in the implementation:
- A suspect cached pass is re-run normally, and the format is blamed only if the normal pass doesn't show the same
  problem (a document error never disables the cache).
- Markers are written as `OLR\string-…`, so the command-line echo in the dump log never contains them.
- The PDF reference check (5.2) is implemented (`pdfProblems`) and runs after every cached pass and in verification.
- busytex's side file `missfont.log` is not compared in verification.
- During the dump, busytex's in-memory list of missing package-server files is cleared, so every lookup the
  preamble makes is recorded (3.1, "files probed but not found"), then restored.
- No `preambleCacheVerify` setting: verification always runs.

> [!NOTE]
> **Verdict.** For pdfLaTeX it is feasible and can be made safe enough to turn on by default. It needs three
> things: (1) our own dump driver, not mylatexformat, (2) a log splice that makes the cached log byte-identical
> to a normal one, and (3) a background **verification pass**. A format is used only after one cached pass has
> reproduced the last normal compile exactly (PDF minus dates and /ID, log, .aux and the other generated files,
> SyncTeX). XeLaTeX and LuaLaTeX can't use it (verified, see section 2).

Measured gain per TeX pass: cleanthesis −51 %, biblatex article −59 %, TikZ article −41 %, metropolis beamer
−29 %, IEEE −14 %. All 3 pdfLaTeX bench fixtures, all 8 pdfLaTeX test projects and 30+ adversarial cases came
out identical, or were refused/caught by the rules below.

---

## 1. Mechanism

### 1.1 Why not mylatexformat

mylatexformat 3.4 isn't in the shipped bundle: it's in `texlive-extra` (`vendor/busytex/texlive-extra.txt`).
The engine fetched it from the package server (`/tmp/texlive_remote/26_mylatexformat.ltx`), and
`pdflatex -ini -jobname=X "&pdflatex" mylatexformat.ltx main.tex` works (3.9 MB format in 0.54 s). But it isn't
correct enough for "always on":

- It prints a banner (`JOB NAME … PRELOADED FILES`) and a `(mylatexformat)Info: start reading document` line, so
  the log differs.
- It finds the end of the preamble by scanning lines for `\begin` + `document`. It can be fooled by
  `\iffalse\begin{document}\fi`, by verbatim text, or by `\begin{document}` in an `\input` file.
- It defers *every* `\openout` in the preamble to load time. That breaks `filecontents` (the replay truncates the
  file, which is then left empty).
- It does nothing about the main vertical list, write streams, pdfTeX state that isn't dumped, or SyncTeX tags.

### 1.2 Our driver: dump at the real `\begin{document}`, then skip exactly N−1 lines

**Dump** (verified; this is the exact argv given to `pipeline._run_cmd`, with cwd = the main file's folder, as
for a normal compile):

```
pdflatex -ini -jobname=output -output-directory=/olr-fmt/<project> -recorder -synctex=1
         --no-shell-escape --interaction=batchmode --output-format=pdf
         &/texlive/texmf-dist/texmf-var/web2c/pdftex/pdflatex      ← pipeline.fmt.pdftex without ".fmt"
         "<setup code on ONE line> \input main.tex"
```

- `-ini` plus `&<base format>` loads the normal pdflatex.fmt in INITEX mode. `--fmt <path>` together with `-ini`
  does **not** load it (verified).
- `-jobname=output` makes `\jobname` the same as in normal runs, so everything the preamble bakes from
  `\jobname` matches.
- `-output-directory`: the dump writes its log, the .fmt and any files the preamble writes into a private folder.
  The project's output.log, .aux, .idx, … are not touched. Reads still find the project's files (cwd).
- `-recorder` writes `output.fls`: every file read (project files, `\openin` probes, images) and written.
- **The setup code goes on the command line, not in a file.** A file would take SyncTeX input tag 1. With the
  code on the command line, main.tex gets tag 1 and the preamble files get the same tags as in a normal run, so
  boxes built in the preamble carry correct tags (verified with a `\sbox` holding a graphic: SyncTeX identical).
  `\input main.tex` without braces is the primitive input at file depth 1, the same as the command-line main
  file of a normal run.

**What the setup code does** (final version: `olrsetup.ltx`, joined into one line with the `%` at line ends
removed):

1. It hooks `env/document/before` (runs at the start of `\begin`, at group level 0, before anything of
   `\document` runs). In that hook it records `\inputlineno` = N, `\prevdepth`, `\deadcycles`,
   `\outputpenalty` and `\output`. It prints the end-of-preamble marker with `\message` (see 1.3) and the
   diagnostics (pdfTeX object counters, colour-stack count, write-stream probes, taints). It appends
   `\olr@skip` to `\everyjob`, removes its own hooks and calls `\dump`.
2. A `begindocument/before` hook aborts the dump (`\@@end`, no format) in case `\begin{document}` was reached
   some other way.
3. **The main vertical list isn't empty at `\begin{document}`** (verified): article/report/book call
   `\onecolumn` → `\clearpage`, which leaves a `\write-1{}` whatsit on the current page. beamer, xcolor and pgf
   leave a `\pdfcolorstack 0 push` there too. `\dump` would run the output routine and lose them. That showed up
   as a missing blank line at the first shipout and would lose real `\write`/`\special` nodes. So before
   `\dump`, `\output` is set to `\olr@capture`, which:
   - saves `\box255` minus the null box, the `\vfill` and the `\topskip` glue that `\dump` added into
     `\box32767` (box registers are dumped);
   - restores `\output`, `\outputpenalty` and `\deadcycles`;
   - `\showbox`es the box into the dump log so the worker can check that it holds only whatsits or marks.

   At load, `\unvbox32767` puts the nodes back and `\prevdepth` and `\deadcycles` are restored.
4. Detection wrappers for pdfTeX state that isn't in the format, active only while the dump runs and removed
   before `\dump`. `\pdfinfo \pdfcatalog \pdfnames \pdftrailer \pdfmapfile \pdfmapline \pdfsetrandomseed
   \pdfoutline \pdfthread \pdfstartthread \pdffontattr \pdfpkresolution` log `OLR-TAINT <name>`. `\pdfobj`
   taints unless the next token is `r` (`reserveobjnum`, which pgf uses, is harmless). Two counters are
   compared between the start of the setup and the dump: `\pdfcolorstackinit` (new colour stacks = taint) and
   `\pdflastxform`.
5. Write streams 0–15 are probed with `\immediate\write n{OLR-PROBE n}`. A stream whose probe line is missing
   from the log is open: its file came from `\openout n = `name'.` in the log and is replayed at load.

**Load / cached pass** (verified): exactly the normal `buildTexCommand` argv with `--fmt
/olr-fmt/<project>/output.fmt`. `\everyjob` then:

1. Reads a small state file with `\openin`/`\read`, which leaves nothing in the log. Line 1 holds the log column
   `c` where the preamble output ended. Line 2 holds the replay code, e.g.
   `\immediate\openout3=output.idx\relax`.
2. Runs the replay, then `\message{<c times "=">}` so the column in the log matches the normal run (see 1.3).
3. Sets catcode 9 for all 256 characters, makes `^^M` active and counts lines. On line N−1 it ends the group,
   restores the page nodes, `\prevdepth` and `\deadcycles`, and undefines its own macros. TeX then reads line N
   (`\begin{document}`) normally, so `\inputlineno`, error `l.NN` lines and SyncTeX line numbers are exact
   (verified: `l.10 \undefinedmacro` matches).

**Recovering from a crash** (verified): a cached pass can kill the WASM run (`RangeError: Maximum call stack
size exceeded` after an `\immediate\pdfxform` in the preamble). `_run_cmd` then skips its memory restore and
every later run fails (`Assertion failed: mitem == NULL … pdfinitmapfile`). Calling `Module.HEAPU8.fill(0);
Module.HEAPU8.set(memHeader)` in a `catch` makes the engine healthy again: the next normal compile succeeded.

### 1.3 Making the cached log identical

A cached log lacks everything the preamble printed: the file list, the preamble's warnings, `\openout` lines.
Overleaf's log pane would lose the preamble warnings and its file stack. The worker therefore splices that
part back in from the dump log:

- **Segment** = the dump log from just after `(./main.tex` up to the `\message{OLR-DUMP N}` marker.
  - Unwrap it, padding the first line by the length of `(./main.tex` so its real columns are counted.
  - Drop one leading space or newline: at column 0 in a normal run, TeX prints no separator.
  - Drop the space `\message` adds when the column wasn't 0. That tells "line ended" apart from "mid-line",
    which a `\write` marker can't do (verified on a case where the last preamble message ended with a newline).
  - Rewrap at 79 characters from column 0. A logical line whose length is a multiple of 79 gets an extra empty
    line, because TeX's own wrap is followed by an explicit newline (verified on ieee and cleanthesis).
  - `c` = length of the last line (0 if it wrapped).
- **Splice**: in the cached log, after `(./main.tex\n` and the two `\everyjob` lines (`LaTeX2e <…>` and
  `L3 programming layer <…>`):
  - remove the replay's `\openoutN = `f'.\n\n` lines;
  - check that exactly `c` `=` follow, then replace them with the segment.

  Everything after it is already wrapped by TeX for column `c`.
- **Line 1**: replace `(preloaded format=output <date>)` with the base ident from line 1 of the dump log, e.g.
  `(preloaded format=pdflatex 2026.8.14)`.
- **What remains different**: only the `Here is how much of TeX's memory you used:` block (string and memory
  counts). Overleaf's parser ignores it.

The result was byte-identical to a normal log (apart from that block) for all cases in sections 4 and 8,
including errors, warnings, makeindex/glossaries/nomencl, filecontents and biber/bibtex.

> [!WARNING]
> The command-line echo (`**…` in the dump log) contains the setup code, so the marker strings appear there
> literally. Search after `(./main.tex`. In production, also write the markers so they can't appear verbatim in
> the echo (e.g. `OLR\string-DUMP`); the harness's taint and page parsers were fooled by the echo once.

---

## 2. Engines

| engine | result | evidence |
|---|---|---|
| pdfLaTeX | **feasible** | everything in this document |
| XeLaTeX | **not feasible: exclude** | `xelatex -ini "&xelatex"` loads the format, but `\dump` fails with `! Can't \dump a format with native fonts or font-mappings.` even for `\documentclass{article}\usepackage{amsmath}`. The kernel's TU encoding loads Latin Modern OpenType when the class calls `\normalsize`, so practically every document has a native font in its preamble. |
| LuaLaTeX | **not feasible: exclude** | LuaHBTeX with `-ini` doesn't load `&luahblatex`; it starts building LaTeX from scratch (`Inserting 'ltx.luadata' in 'pre_dump'`), and with `--fmt` + `-ini` it stops at once. LuaTeX can't load a format in INITEX mode, and the Lua state (luaotfload, fontspec) isn't dumped anyway. |

So lshort (XeLaTeX) and awesome-cv (LuaLaTeX) get no benefit.

---

## 3. When a format may be used

The key is a hash over everything the dumped state depends on. It is checked **before every TeX pass**, not only
once per compile, because generated files can change between passes.

### 3.1 Static key (computed once when the format is built)

- The format scheme version: a hash of the setup code, so changing the driver invalidates every stored format.
- `busytexVersion`, plus size and hash of `pipeline.fmt.pdftex`.
- The compiler (pdflatex only) and the main file's path.
- **The main file's bytes up to and including line N**, after `applyDraft`. Draft mode therefore gets its own
  format (verified: identical results with `draft: true`). Line N itself must still match the regex in 4.1.
- **Every project file in the dump's .fls `INPUT` lines**, except main.tex: path plus content hash. These are
  relative paths or paths under the project root; `/texlive/…` comes from the bundle (covered by the version)
  and `/tmp/texlive_remote/*` from the package server (stable per name). This list includes:
  - `\input`/`\usepackage` of project .tex, .sty, .cls and .cfg files (cleanthesis' `my-thesis-setup.tex`,
    a local `IEEEtran.cls`);
  - images read in the preamble (verified: an image in an `\sbox` is listed);
  - `\openin` probes (verified: `\IfFileExists{output.toc}` records `INPUT ./output.toc`);
  - generated files such as `xr`'s `other.aux`.

  Generated files are allowed but are hashed too, so a changed `.toc` read in the preamble invalidates the format
  for that pass.
- **Files probed but not found**: the names the package-server filter saw during the dump (`skipped`, plus any
  real request; verified: `\IfFileExists{chapter-x.tex}` showed up as `skipped: chapter-x.tex`). If such a name
  (also with `.tex` added) later exists in the project, the format is invalid. This covers "the `\IfFileExists`
  branch would flip".
- **The date (YYYY-MM-DD)**, so `\today`, `\year` and the like baked in by `\edef` in the preamble are rebuilt
  once a day. That costs one background dump per project per day.
- The CTAN packages registered and the `askAnyway` names at build time. If the current session has registered a
  package or `askAnyway` name the build didn't have, rebuild: an `\IfFileExists` on a TeX Live file could flip.
  A smaller current set (new session) is fine: the format has those files baked in and the normal loop would
  fetch them anyway.

### 3.2 Checks before each pass

1. The current main file's bytes up to line N hash the same, and line N still matches
   `^[ \t]*\\begin[ \t]*\{document\}`.
2. Every dependency's hash is unchanged (cheap: a few small files).
3. No "missing probe" name exists now.
4. The format is **verified** (see 5.1) and not blacklisted.
5. The closed files the dump wrote (see 4.3) are written into the output folder whenever their content differs.

If any of these fails, run a normal pass and schedule a rebuild.

---

## 4. Refusal rules (no format built, or not used)

### 4.1 Before building (source checks, cheap)

- The compiler isn't pdflatex.
- The main file's first line starts with `%&` (TeX would try to load another format).
- The main file has a lone `\r` (CR line ends without LF), where JS and TeX line counting could differ.
- The last normal compile wasn't `success`, or ended at `maxPasses` without converging (verification needs a
  converged state).
- `\DocumentMetadata` in the preamble. It is caught anyway (taint `pdfcolorstackinit`, PDF differs: verified),
  but refusing early saves the dump.

### 4.2 After the dump (dump-log and .fls checks)

- No .fmt, or an `OLR-ABORT` line. This covers: `\begin{document}` not reached through `\begin`, inside a group,
  or not in vertical mode.
- Any error (`!` line) before the page capture. A preamble error must stay visible in the normal log; verified
  that it's caught.
- N < 2, or line N of the main file (as TeX counts lines) doesn't match the regex. This catches:
  - `\begin{document}` sitting in an `\input` file: verified with `pre.tex`; main line 2 is `\input{pre}`;
  - `\begin{document}` on the same line as the preamble: verified, N = 1;
  - `\begin{document}` produced by a macro.
- Any project .tex file read during the dump (from the .fls) containing an uncommented `\begin{document}`. This
  backs up the previous rule.
- `OLR-TAINT …`: `\pdfinfo`/`\pdfcatalog` (verified: the PDF lost the /Author entry), `\pdfmapline`/
  `\pdfmapfile` (verified: the map-file state isn't dumped, the log differs), `\pdfobj` with content (verified:
  the object went to the dump's never-flushed PDF buffer, leaving the cached PDF with a dangling `1 0 R`),
  `\pdfcolorstackinit` (verified: the `transparent` package gave 2 errors in the cached run),
  `\pdfsetrandomseed`, outlines, threads.
  A later extension could *replay* `\pdfinfo`/`\pdfcatalog` (the AAAI template uses `\pdfinfo` in its
  preamble) by recording the expanded tokens and re-issuing them at resume.
- `\pdflastxform` grew during the preamble (verified: `\immediate\pdfxform` crashes the cached run with a stack
  overflow). `\pdflastobj` growth alone is fine (pgf/TikZ reserves 3 objects; identical output, verified), and so
  is `\pdflastximage` growth (metropolis: 9 images, identical). Immediate images (`\immediate\pdfximage`)
  produce different object numbering (verified) and are caught by verification.
- `\everyjob` changed by the preamble (snapshot at setup vs at dump). Verified: a project `\everyjob` runs at
  load in cached mode, and only splice failure caught it.
- The captured page contains anything but whatsits or marks (glue, penalty, a box: there was text in the
  preamble).
- A file the preamble wrote and closed (`filecontents`) has a `/` in its name. Without one, it's handled
  (see 4.3).
- An open write stream whose file already has content from the preamble (the probe line isn't the only content).
  The replay would truncate it.
- The format is bigger than the per-format size limit setting.

### 4.3 Files the preamble writes (handled, not refused)

- **Open streams** (`\makeindex` → `.idx`, `\makeglossaries` → `.glo`, `\makenomenclature` → `.nlo`):
  re-opened by the replay, with the replay's log lines cut out in the splice. Verified for all three: the PDF,
  log and generated files are identical. Without the replay, `\index` entries went into the log instead of the
  `.idx` (verified), so makeindex would never have seen them.
- **Closed files** (`filecontents`): the dump wrote them into the format folder. The worker keeps their bytes
  with the format and writes them into the output folder before each cached pass, because a normal run rewrites
  them every pass. Verified identical.

---

## 5. Runtime safety net

### 5.1 Background verification (the core of "proven safe")

Right after building a format (which happens after a successful, converged normal compile, with the sources
unchanged):

1. Snapshot every non-source file in the project folder. These are small, apart from the outputs.
2. Run **one cached pass** on that same state.
3. Compare it with the normal compile's final outputs:
   - **PDF**: byte-equal after masking `/CreationDate (D:…)`, `/ModDate (D:…)` and `/ID [<…> <…>]`. These are the
     only differences between two normal runs: SOURCE_DATE_EPOCH set through `Module.ENV` after startup doesn't
     reach the engine (its environment is read once).
   - **Log**: the spliced log equals the normal log, except line 1's timestamp and the memory-statistics block.
   - **Every generated file**: byte-equal. That means .aux, .bbl/.blg/.bcf, .toc/.out/.nav/.snm,
     .idx/.glo/.nlo, filecontents outputs; really everything in `listFiles` that isn't a source.
   - **SyncTeX**: the same records after mapping tags to file names and dropping the `!<offset>` lines.
4. If equal, mark the format verified and save it to IndexedDB. If not, blacklist the key (in memory and in
   IndexedDB, with the reason) and **restore the snapshot**.
5. Any exception: restore the WASM memory (`fill(0); set(memHeader)`) and blacklist.

This catches whatever state isn't dumped and the rules above didn't foresee. It caught everything the static
rules missed: `\immediate\pdfximage`, `\DocumentMetadata`, a project `\everyjob`. Cost: one cached pass.

### 5.2 Checks after every cached pass (cheap)

On any of the following, blacklist the key and **re-run that pass normally** in the same compile, so the user
always gets a normal-quality result:

- A JS exception from the run (after restoring memory).
- The splice fails: banner, replay lines or filler not where expected, or `OLR-` in the log.
- A fatal end (`Emergency stop`, `==> Fatal error`, `TeX capacity exceeded`), an error whose context names an
  `\olr@` macro or `<everyjob>`, or an error at a main-file line below N. Errors in the document body are
  reproduced faithfully (verified) and don't trigger a re-run.
- PDF integrity: parse the xref (a compressed xref stream needs `DecompressionStream`). Every in-use entry must
  point at `n g obj`, and every `n 0 R` in object dictionaries and object streams must have an in-use entry.
  The xref check alone did **not** catch the lost `\pdfobj` (its xref entry was simply free); the dangling
  `1 0 R` is what gives it away. That needs the reference check (written as a design, only the xref half is in
  `exp/pdfcheck.mjs`).

---

## 6. Equivalence test method (for the test suite)

Use `exp/compare.mjs` as the reference implementation. Per project, compile normally until converged, then:

1. one more normal pass → outputs A;
2. build the format;
3. one cached pass → outputs B. For multi-pass checks, use two identical project copies, one compiled normally
   and one cached, and compare after each edit (`exp/edit.mjs`).

Compare:

| output | how it's compared |
|---|---|
| PDF | mask CreationDate, ModDate and /ID (all the same length), then `Buffer.compare`. Plus the integrity check from 5.2 on B. |
| log | splice B; drop the `Here is how much…` block from both; drop the timestamp on line 1; then the strings must be equal. Error and warning lines, file stack, `l.NN` lines and wrapping all match exactly. |
| .aux, .bbl, .blg, .toc, .idx, … | byte-equal. When two copies of the project are compared, `.blg` contains the project path, so give both copies the same path. |
| SyncTeX | gunzip both; map `Input:<tag>:<path>` and replace the tag in every record (`[ ( v h x k g $ r f`, then the tag) with its path; drop `!<n>` lines; then equal. |

The engine suite could get a `preambleCache` group that runs every existing case twice (cache off and on) and
asserts the comparison, plus the adversarial projects in section 11.

---

## 7. Measurements

All numbers are from the engine in headless Brave on this machine, 3 runs each. The cached pass includes loading
the larger format.

| fixture | normal pass | cached pass | saved | format build (dump) | format size (gzip inside) |
|---|---|---|---|---|---|
| cleanthesis (biblatex, KOMA) | 2865/2867/2775 ms | 1429/1349/1365 ms | **−51 %** | 2004 ms | 7.26 MB |
| metropolis-demo (beamer, pgfplots) | 2537/2468/2451 ms | 1762/1746/1752 ms | **−29 %** | 1160 ms | 7.38 MB |
| ieee-journal | 240/249/243 ms | 240/210/210 ms | −14 % | 253 ms | 3.42 MB |
| synthetic biblatex article | 635/631/650 ms | 315/262/260 ms | −59 % | 668 ms | 4.62 MB |
| synthetic TikZ article | 358/354/353 ms | 217/208/204 ms | −41 % | 424 ms | 4.20 MB |

After a one-line edit (the full compile including reruns):

| fixture | normal | cached |
|---|---|---|
| cleanthesis | 2827 ms | 1368 ms |
| metropolis | 4991 ms (2 passes) | 3566 ms (2 passes) |
| ieee | 241 ms | 218 ms |

PDF, log and .aux were identical in all three.

Notes:

- Metropolis saves less (0.7 s) than its 1.0 s preamble share, because undumping a 7.4 MB format costs more
  than the base 3.4 MB one.
- Formats are already gzip-compressed (magic `1f8b`), so compressing them again for IndexedDB gains nothing.
- One-time cost per preamble: dump plus a verification pass. That's about 0.45 s for IEEE, 2.9 s for metropolis
  and 3.4 s for cleanthesis, all in the background.

A format saved in one engine session and loaded in a fresh one gave identical output (cleanthesis, 1391 ms vs
2879 ms normal). So persisting formats works.

---

## 8. Adversarial cases already run (all pdfLaTeX)

**Identical (format used):**

- simple doc with a body error;
- bare article; hyperref;
- `\input glyphtounicode \pdfgentounicode=1`;
- graphic in an `\sbox` in the preamble (non-immediate `\pdfximage`);
- makeindex, glossaries, nomencl (stream replay);
- filecontents before `\documentclass` (closed-file copy);
- babel with ngerman, french and english;
- microtype with T1 and lmodern;
- preamble warnings with hyperref options;
- `xr` `\externaldocument`;
- local .sty;
- `\iffalse\begin{document}\fi` plus a verbatim `\begin{document}` in the body;
- catcode changes (`|` active, makeatletter left on);
- tikz; tikz patterns; pgf seed (`\pgfmathsetseed`);
- todonotes; biblatex+biber; bibtex;
- `\IfFileExists` on a generated file and on a missing project file;
- draft option and draft mode;
- `\pdfobj reserveobjnum`;
- subfiles main; standalone+tikz; `\includeonly` with `\include`;
- test projects bibtex, ctan-package, draft, errors, missing-input, missing-end, subfolder (`doc/main.tex`);
- fixtures ieee, metropolis, cleanthesis.

**Refused or caught (format not used):**

| case | caught by |
|---|---|
| `\pdfinfo`/`\pdfcatalog` | taint (PDF differed) |
| `\immediate\pdfobj{…}` | taint (dangling reference) |
| `\pdfmapline` | taint (log differed) |
| `transparent` | colour-stack taint (errors in the cached run) |
| `\DocumentMetadata` | colour-stack taint (PDF differed) |
| `\immediate\pdfximage` | verification (object numbering differs) |
| `\immediate\pdfxform` | xform counter (the cached run crashes) |
| preamble error | dump-log error |
| `\begin{document}` in an `\input` file; `\begin{document}` on line 1 | line-N rule |
| project `\everyjob` | everyjob rule / splice failure |
| missing class | dump error |

---

## 9. Integration plan (worker.ts)

### 9.1 New pure module `extension/src/engine/preamble.ts` (unit-testable, no WASM)

- `SETUP_TEX`: the driver (the final `olrsetup.ltx`) as a constant. `setupLine(stateFile)` returns it joined into
  one line.
- `preambleEnd(mainBytes)` → `{ line, prefixHash } | null`. Applies the line-N regex and the `%&` and lone-CR
  checks.
- `parseDump(log, fls, fmtDir, projectRoot)` → `{ line, segment, col, replay, closed, taints, pdfCounters,
  errors, page, fmtIdent, deps, outputs }`. Ported from `olrSegment` and `olrMeta` in `exp/lib.js`.
- `spliceLog(cachedLog, dump, main)` → `string | null`.
- `normalizePdf(bytes)`, `pdfIntegrity(bytes)`, `synctexNormalize(text)`, `sameOutputs(a, b)` for verification.

### 9.2 Changes in worker.ts

- **`ProjectState`** gains `fmt?: { key, depsHashes, missingNames, path, verified, meta }`.
- A module-level `fmtBlacklist: Map<key, reason>`, persisted as `fmt:blacklist`.
- **`buildTexCommand(msg, fmtPath?)`**: use `fmtPath ?? pipeline.fmt.pdftex`. Nothing else changes.
- **In `compile()`'s pass loop**, before `run(texCmd)`:
  - `const fmt = usableFormat(st, root, msg)`, which runs the per-pass checks from 3.2;
  - if one is usable: `writeClosedFiles(fmt)`, run with `buildTexCommand(msg, fmt.path)`, then
    `checkCachedPass(log, pdf)` (5.2); on failure blacklist it and `run(texCmd)` normally;
  - otherwise run as now.
  - The log handed back is the **spliced** log, and so are the log-based helpers (`missingFonts`,
    `missingFiles`, `needsShellEscape`, `countErrors`), which already read `readText(out('log'))`. Write the
    spliced log back to `output.log` right after the pass so every later reader sees the same thing.
- **`run()` / `pipeline._run_cmd` wrapper**: catch, restore memory, rethrow. That's useful even without this
  feature: today a thrown run leaves the module broken until a FATAL error restarts it.
- **New `buildFormat(projectId)`**, scheduled like `pendingBuildSave` after a successful, converged compile. It
  needs `settings.preambleCache`, pdflatex, no usable format for the current key and no blacklist entry, and it
  runs as idle-time steps:
  1. dump;
  2. `parseDump` plus the refusal rules;
  3. a verification pass with snapshot and restore;
  4. mark verified, keep in memory, `idbPut('fmt:<projectId>', { key, meta, fmtBytes, closedFiles })`.
- **Scheduler**: the worker handles requests one at a time, but `onmessage` is async, so a compile message can
  arrive during an `await`.
  - Add a tiny lock: each request awaits `bgStep`; background steps run only when no request is in flight.
  - Yield between steps (`await new Promise(r => setTimeout(r))`) and re-check whether a request is waiting;
    if one is, postpone the remaining steps until after it.
  - Start only after `preambleCacheIdleMs` without a request.
  - So a compile waits at most one background TeX run: about 2 s worst case for cleanthesis, 0.25 s for IEEE.
- **`sync()` / `restoreBuild()`**: after a fresh project restore, load `fmt:<projectId>` from IndexedDB lazily
  (at the first compile whose key matches) into `/olr-fmt/<projectId>/`.
- **`clear()`** ("Clear cached files"): delete the in-memory format folder and `fmt:<projectId>` in IndexedDB,
  and drop the project's blacklist entries.
- **`evictIfNeeded()`**: `rmTree('/olr-fmt/<id>')` too; the IndexedDB copy stays.
- **`saveBuild()`**: skip `/olr-fmt` (it lives outside the project root, so no change is needed).
  `persistBuildProjects` pruning should also delete `fmt:<old>`, or the format gets its own LRU.

### 9.3 Settings (in `config/settings.defaults.json`, each with a `$comment`)

| setting | default | meaning |
|---|---|---|
| `engine.preambleCache` | `true` | master switch |
| `engine.preambleCacheIdleMs` | `1500` | idle time before a background build starts |
| `engine.preambleCacheMaxMB` | `32` | refuse formats larger than this |
| `engine.preambleCachePersist` | `true` | keep verified formats in IndexedDB |
| `engine.preambleCacheProjects` | `10` | how many projects' formats are kept in IndexedDB (LRU, ~4–8 MB each) |
| `engine.preambleCacheVerify` | `true` | only for tests; never turn it off by default |

The popup can show "fast preamble: on / building / refused (reason)" from a new field `CompileResult.preamble?:
'used' | 'built' | 'refused:<reason>' | 'fallback:<reason>'`.

---

## 10. Interaction with existing features

- **Incremental passes and reruns (`watchSnapshot`)**: unchanged. Each pass decides cached or normal on its own.
  The aux and other files a cached pass writes are identical, so the convergence decisions are the same
  (verified on the multi-pass edit runs).
- **biber, bibtex, makeindex**: run on identical inputs. `.bcf` (biblatex writes it at `\begin{document}`) and
  `.idx`/`.glo` (stream replay) are verified identical.
- **Persisted build state**: formats are stored separately from `build:<id>`, so the `persistBuildMB` budget
  isn't eaten. Size 3.4–7.4 MB per project (already compressed). A restored format is reused only if its key
  matches; reuse across sessions is verified.
- **maxProjects eviction**: drop `/olr-fmt/<id>` with the project.
- **"Clear cached files"**: removes the format, its IndexedDB copy and blacklist entries.
- **Missing package or font loops**: the dump only runs after a successful compile, so the packages are there.
  A cached pass that needs a TeX Live file the session hasn't fetched yet (e.g. an `.fd` loaded in the body)
  gets the usual `File not found` → `provideFromCtan` → `continue`. The next pass is cached again; the key
  doesn't change because the format didn't read that file. A package fetched while a format exists bumps the
  registered set: rebuild (3.1).
- **Stop button**: `stop()` terminates the worker, so a background build dies with it. Nothing partial is stored:
  IndexedDB writes happen only after verification, in one transaction. The blacklist must be written *before*
  the risky step (mark the key "building" in memory; after a restart the key just has no format and is rebuilt
  once).
  Crash loop: if a cached pass crashes so badly that the worker is restarted (FATAL in host.ts), the next session
  could crash again. Store `fmt:blacklist` "pending use of key K" before the first cached pass of a new format and
  clear it after a clean pass. After a restart, a still-pending K is blacklisted.
- **Shell-escape detection**: same flags in dump and cached pass; logs identical, so `needsShellEscape` gives the
  same answer.
- **Error markers in Overleaf**: the spliced log equals the normal one, including the first line's
  `format=pdflatex …` (rewritten). Overleaf's parser uses `!` lines, `l.NN`, `LaTeX Warning:`, paren file stacks
  and 79-character wrapping, and all of those match.

---

## 11. Risks not ruled out

1. **State a body edit exercises later.** Verification proves equality only for the current body. Example: a
   preamble object or xform the body didn't reference yet. The taints cover the known pdfTeX cases, and 5.2 (the
   reference check) catches dangling references. Still unknown: some other C-side pdfTeX state not in the format
   (map files, colour stacks and info/catalog are tainted).
2. **Wrappers can be bypassed** through `\pdfprimitive\pdfinfo` or expl3 aliases (`\tex_pdfobj:D` and friends are
   `\let` to the primitives in the kernel format). l3backend and pdfmanagement use those: `\DocumentMetadata`
   was caught by the colour-stack counter and verification, not by the wrapper.
3. **Preamble randomness**: `\pdfuniformdeviate` without a seed is time-based in normal runs too, so it differs
   anyway. pgf's own PRNG is dumped (verified identical).
4. **Time-dependent preamble values** other than the date (`\time` used in an `\edef`) get baked in until the
   daily rebuild.
5. **SyncTeX tags of boxes built inside package files** during the preamble and used in the body. Tags match the
   normal run because the dump's numbering equals it (setup on the command line). But the cached run's own Input
   table numbers files from 2 upward, so a dumped node with tag k > 1 resolves to the wrong file in the cached
   SyncTeX. No fixture showed it: `\strutbox` is rebuilt at `\begin{document}`. Fix if it shows up: post-process
   the cached SyncTeX by inserting the dump's Input lines 2..K and shifting the cached tags. That needs the
   preamble file list in TeX order, which the dump doesn't write as a SyncTeX file; it could be taken from the
   dump log's `(` file opens.
6. **Assumptions in the log splice**:
   - the terminal column is 0 at the `\message` points in batchmode (consistent in all runs);
   - a logical line that really is a multiple of 79 characters long and ends with a space is ambiguous.
7. **Dangling references are only detected by design.** The xref half of the check is written (`exp/pdfcheck.mjs`)
   and found nothing wrong with the lost-object PDF; the reference half isn't written yet.
8. **Engine identity**: a format must never be used with a different busytex build. The key includes
   `busytexVersion`, but a rebuilt bundle with the same version number would need the base-format hash too
   (included in 3.1).
9. **Memory**: up to `maxProjects` formats of ~8 MB each in MEMFS (JS heap): ~30 MB.
10. **Latency**: a background step blocks a request for up to one TeX run (cleanthesis dump ≈ 2 s). That's
    acceptable with the idle delay; it could be split further.
11. **Not tested**:
    - `\usepackage{xr-hyper}`, `cleveref` (reads aux at `\begin{document}`, so fine in principle), `minted`
      (shell-escape, refused anyway);
    - `fontawesome5` (pdfTeX map lines → taint expected);
    - `pdfpages`, `pdfx`, `\pdfminorversion` (an integer parameter, should dump);
    - packages that write in the preamble to streams they keep open (refused by rule);
    - big class files with `\AtEndPreamble` (etoolbox's hook runs inside `\document`, after our dump point, so
      it should be fine);
    - beamer `\includeonlyframes`; `\listfiles`;
    - CRLF main files (the regex handles them, TeX counts them as one line ending).

---

## 12. Adversarial test projects for the tester

Each needs a pdfLaTeX main file and a "normal vs cached" comparison. "used" = the format must be used and the
outputs identical; "refused" = no format is used and the compile is normal.

| # | project | preamble content | expected |
|---|---|---|---|
| 1 | basic-error | article, amsmath, hyperref, `\undefinedmacro` in the body | used; log identical incl. `l.10` |
| 2 | preamble-warning | `\PackageWarning` + hyperref options | used; warning present in the log |
| 3 | makeindex | `\usepackage{makeidx}\makeindex`, `\index` in the body; then add an index entry | used; .idx and index pages identical after the edit |
| 4 | glossaries | `\makeglossaries` + entry | used; .glo identical |
| 5 | nomencl | `\makenomenclature` | used |
| 6 | filecontents-bib | `filecontents*` writing refs.bib before `\documentclass`, bibtex | used; refs.bib present and identical |
| 7 | input-begin | `\input{pre}` where pre.tex ends with `\begin{document}` | refused (line N rule) |
| 8 | sameline | `\documentclass{article}\begin{document}` on line 1 | refused |
| 9 | macro-begin | `\newcommand\startdoc{\begin{document}}\startdoc` | refused |
| 10 | iffalse-begin | `\iffalse\begin{document}\fi`, real one later; verbatim `\begin{document}` in the body | used |
| 11 | pdfinfo | `\pdfinfo{/Author (X)}` | refused (taint) |
| 12 | pdfobj | `\immediate\pdfobj{(X)}`, referenced in an annotation | refused (taint) |
| 13 | reserveobj | `\pdfobj reserveobjnum`, filled in the body | used |
| 14 | pdfxform | `\immediate\pdfxform` | refused (counter); the engine must not crash |
| 15 | immximage | `\immediate\pdfximage{example-image-a.pdf}` | refused by verification |
| 16 | mapline | `\pdfmapline{=…}` | refused (taint) |
| 17 | transparent | `\usepackage{transparent}` | refused (colour stack) |
| 18 | docmeta | `\DocumentMetadata{}` + hyperref | refused |
| 19 | everyjob | `\everyjob{\typeout{EJ}}` | refused |
| 20 | local-sty-edit | `\usepackage{mystyle}`; then edit mystyle.sty | used, then normal + rebuild after the edit; new macro visible |
| 21 | ifexists-missing | `\IfFileExists{chap.tex}{…}{…}`; then add chap.tex | used; after adding it: normal, rebuild, new branch |
| 22 | ifexists-generated | `\IfFileExists{output.toc}` with `\tableofcontents` | used; .toc changes invalidate for that pass |
| 23 | xr | `\externaldocument{other}` with other.aux as a source; edit other.aux | rebuild after the edit |
| 24 | today-edef | `\edef\d{\today}` printed in the body | used; rebuilt the next day (fake the clock in the test) |
| 25 | draft-toggle | same project with draft on and off | separate formats, both identical to normal |
| 26 | subfolder | main in `doc/main.tex` | used |
| 27 | catcodes | `\catcode`\|=13`, `\makeatletter` left on | used |
| 28 | sbox-graphic | `\sbox` with `\includegraphics` in the preamble, used twice | used; SyncTeX identical |
| 29 | package-sbox | a local .sty that `\sbox`es text which the body uses | check SyncTeX (risk 5) |
| 30 | crlf | main file with CRLF line ends; preamble error on a later line | used / log line numbers right |
| 31 | percent-amp | first line `%&pdflatex` | refused |
| 32 | big-preamble | cleanthesis-like (KOMA, biblatex, many packages) | used, ≥40 % faster |
| 33 | beamer | metropolis + pgfplots | used |
| 34 | stop-during-build | press stop while the background build runs | no partial format; next compile normal; rebuild later |
| 35 | crash-loop | a format that crashes the cached pass (simulate with a test hook) | blacklisted after one crash; no restart loop |
| 36 | persist | build, restart the engine, compile | format loaded from IndexedDB, identical |
| 37 | clear-cache | "Clear cached files" | format and IndexedDB copy gone; next compile normal |
| 38 | ctan-midway | a package not in the bundle (ctan-package test project) | used after the first full compile; a CTAN fetch in a later session works |
| 39 | many-projects | maxProjects + 1 projects | the evicted project's format is dropped from memory and restored from IndexedDB |
| 40 | xelatex / lualatex | any project | never attempted |

---

## 13. Verified facts vs assumptions

**Verified in the engine:**

- The dump command; that `--fmt` + `-ini` doesn't load a format.
- Line skipping gives exact line numbers.
- The page whatsit (`\write-1{}` from `\onecolumn`) and the colour-stack push, and their capture and restore.
- The log splice is byte-identical; with `\message`, the marker's column ambiguity is solved.
- Stream probes and the replay; copying closed files.
- Every taint listed and its effect (info/catalog lost, mapline, pdfobj dangling, colour stacks broken, xform
  crash).
- `reserveobjnum` and non-immediate images are fine.
- XeTeX can't dump native fonts; LuaTeX can't load a format in ini mode.
- The .fls records `\openin` probes and preamble images; the `skipped` set records missing probes.
- Formats are gzip-compressed, 3.4–7.4 MB; they persist across sessions.
- The WASM crash is recoverable by restoring memory; without the restore, every later run fails.
- All the timings above.
- SOURCE_DATE_EPOCH set through `Module.ENV` after startup has no effect.

**Assumed (from TeX/pdfTeX knowledge, not tested):**

- `\pdfoutline`/`\pdfthread`/`\pdffontattr`/`\pdfpkresolution` state isn't dumped. They are in the taint list
  as a precaution.
- `--halt-on-error` doesn't affect the format, so it isn't in the key.
- The terminal column is always 0 in batchmode at our `\message` points.
- etoolbox `\AtEndPreamble` and `\AfterEndPreamble` run after the dump point.
- The background scheduler's worst-case latency, estimated from the step times; not measured with real
  overlapping requests.
- The reference half of the PDF integrity check isn't written yet.

---

## Appendix: research harness

The experiments ran with a throwaway copy of the worker and are not in the repository; the reference logic they
used (`olrSegment`, `olrMeta`, `olrSplice`, the comparison and the xref check) is what `preamble.ts` implements.
