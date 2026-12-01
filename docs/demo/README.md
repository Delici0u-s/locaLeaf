# Demo project for the race GIF

A small, made-up technical report (title page, contents, six sections, tables,
equations and pgfplots figures) used to record `docs/media/race.gif`: LocaLeaf
compiling an Overleaf project locally next to the overleaf.com server compile.
All text and figures were written for this demo; it is released under CC0 (see
`LICENSE`).

It needs only pdfLaTeX and standard TeX Live packages (no bibliography run).

## Upload to Overleaf

1. Zip this folder (`main.tex`, `README.md`, `LICENSE`).
2. On overleaf.com: **New Project → Upload Project**, pick the zip.
3. Keep the compiler at pdfLaTeX (the default).

## Tuning compile time

Almost all compile time goes into the figures. Their number is set by one line
at the top of `main.tex`:

```latex
\newcommand{\demofigures}{3}
```

Raise it for a heavier document, lower it for a lighter one. On the free plan
the server stops after about 10 s, so aim for 5–7 s there.

## Tip for recording

Compile once on Overleaf before recording: the first compile of a project is
slower than later ones (cold cache), and the GIF should show a normal compile.
