// Cached preamble ("fast preamble") for pdfLaTeX: pure helpers, no WASM (unit-testable). The worker dumps the
// project's preamble into a format once, then each TeX pass loads that format and skips the preamble's lines.
// Design and evidence: docs/PREAMBLE.md. In short:
// - the dump runs `pdflatex -ini &pdflatex "<SETUP> \input main.tex"`; SETUP hooks the real \begin{document},
//   saves what's on the page, probes open write streams, flags pdfTeX state a format can't keep ("taints"), dumps;
// - a cached pass is the normal command with --fmt; \everyjob re-opens the streams, skips lines 1..N-1 of the
//   main file without reading them, and TeX goes on with line N (\begin{document}), so line numbers stay exact;
// - the worker splices the preamble's part of the dump log back in, so the cached log equals a normal one;
// - a format is used only after one cached pass reproduced the last normal compile exactly (verify()).
import { hashText } from './latexmk'

/** Placeholder in SETUP for the state file (log column, stream re-open code) that \everyjob reads. */
const STATE_FILE = 'OLRSTATEFILE'

// Markers are written as OLR\string-X so the command-line echo at the top of the dump log (which contains this
// code verbatim) never contains them; TeX's output does.
const SETUP = String.raw`\edef\OLRrestoreat{\catcode64=\the\catcode64\relax}\catcode64=11\relax
\def\olr@abort#1{\immediate\write-1{OLR\string-ABORT #1}\batchmode\csname @@end\endcsname}%
\def\olr@cats#1{\catcode#1=9 \ifnum#1<255 \expandafter\olr@cats\expandafter{\the\numexpr#1+1\expandafter}\fi}%
{\catcode13=13 \gdef\olr@seteol{\let^^M\olr@eol}}%
\def\olr@probe#1{\immediate\write#1{OLR\string-PROBE #1}\ifnum#1<15 \expandafter\olr@probe\expandafter{\the\numexpr#1+1\expandafter}\fi}%
\def\olr@fill#1{\ifnum#1>0 =\expandafter\olr@fill\expandafter{\the\numexpr#1-1\expandafter}\fi}%
\def\olr@col{0}\def\olr@replay{}%
\xdef\olr@pdfstart{\the\pdflastobj,\the\pdflastxform,\the\pdflastximage}%
\xdef\olr@cs{\the\numexpr\pdfcolorstackinit page direct{}\relax}%
\xdef\olr@ej{\detokenize\expandafter{\the\everyjob}}%
\def\olr@taint#1{\immediate\write-1{OLR\string-TAINT #1}}%
\def\olr@wrap#1{\expandafter\let\csname olr@p@#1\expandafter\endcsname\csname #1\endcsname\expandafter\protected\expandafter\edef\csname #1\endcsname{\noexpand\olr@taint{#1}\expandafter\noexpand\csname olr@p@#1\endcsname}}%
\def\olr@unwrap#1{\expandafter\let\csname #1\expandafter\endcsname\csname olr@p@#1\endcsname}%
\def\olr@wrapped{pdfinfo,pdfcatalog,pdfnames,pdftrailer,pdfmapfile,pdfmapline,pdfsetrandomseed,pdfoutline,pdfthread,pdfstartthread,pdffontattr,pdfpkresolution}%
\@for\olr@x:=\olr@wrapped\do{\expandafter\olr@wrap\expandafter{\olr@x}}%
\let\olr@p@pdfobj\pdfobj
\protected\def\pdfobj{\futurelet\olr@next\olr@pdfobj}%
\def\olr@pdfobj{\ifx\olr@next r\else\olr@taint{pdfobj}\fi\olr@p@pdfobj}%
\def\olr@skip{\openin15=${STATE_FILE}\relax\ifeof15 \else\begingroup\endlinechar=-1 \global\read15 to\olr@col\global\read15 to\olr@replay\endgroup\closein15 \fi
  \olr@replay\ifnum\olr@col>0 \message{\olr@fill{\olr@col}}\fi
  \begingroup\olr@cats{0}\catcode13=13 \endlinechar=13 \def\olr@n{1}\olr@seteol}%
\def\olr@eol{\ifnum\olr@n=\numexpr\olr@line-1\relax\expandafter\olr@resume\else\edef\olr@n{\the\numexpr\olr@n+1}\fi}%
\def\olr@resume{\endgroup\unvbox32767 \prevdepth=\olr@pd\relax\deadcycles=\olr@dc\relax
  \let\olr@abort\@undefined\let\olr@cats\@undefined\let\olr@seteol\@undefined\let\olr@skip\@undefined
  \let\olr@eol\@undefined\let\olr@dump\@undefined\let\olr@line\@undefined\let\olr@resume\@undefined\let\OLRrestoreat\@undefined\let\olr@fill\@undefined\let\olr@pd\@undefined\let\olr@dc\@undefined\let\olr@op\@undefined\let\olr@savedoutput\@undefined\let\olr@capture\@undefined\let\olr@col\@undefined\let\olr@replay\@undefined\let\olr@x\@undefined\let\olr@next\@undefined\let\olr@probe\@undefined\let\olr@pdfstart\@undefined\let\olr@taint\@gobble\let\olr@cs\@undefined\let\olr@ej\@undefined}%
\def\olr@dump{%
  \ifnum\currentgrouplevel=0 \else\olr@abort{group \the\currentgrouplevel}\fi
  \ifvmode\else\olr@abort{mode}\fi
  \edef\olr@x{\detokenize\expandafter{\the\everyjob}}\ifx\olr@x\olr@ej\else\olr@taint{everyjob}\fi
  \xdef\olr@line{\the\inputlineno}%
  \xdef\olr@pd{\the\prevdepth}\xdef\olr@dc{\the\deadcycles}\xdef\olr@op{\the\outputpenalty}%
  \expandafter\gdef\expandafter\olr@savedoutput\expandafter{\the\output}%
  \global\output{\olr@capture}%
  \message{OLR\string-DUMP \olr@line}%
  \@for\olr@x:=\olr@wrapped\do{\expandafter\olr@unwrap\expandafter{\olr@x}}\let\pdfobj\olr@p@pdfobj
  \ifnum\numexpr\pdfcolorstackinit page direct{}\relax>\numexpr\olr@cs+1\relax\olr@taint{pdfcolorstackinit}\fi
  \immediate\write-1{OLR\string-PDF \olr@pdfstart/\the\pdflastobj,\the\pdflastxform,\the\pdflastximage}%
  \olr@probe{0}%
  \RemoveFromHook{env/document/before}[olr]%
  \RemoveFromHook{begindocument/before}[olr]%
  \global\everyjob\expandafter{\the\everyjob\olr@skip}%
  \dump}%
\def\olr@capture{\global\setbox32767\vbox{\unvbox255 \unskip\setbox0\lastbox\unskip}%
  \global\output\expandafter{\olr@savedoutput}\global\outputpenalty=\olr@op\relax\global\deadcycles=0
  \immediate\write-1{OLR\string-PAGE-BEGIN}{\showboxdepth=100 \showboxbreadth=100000 \showbox32767}\immediate\write-1{OLR\string-PAGE-END}}%
\AddToHook{env/document/before}[olr]{\olr@dump}%
\AddToHook{begindocument/before}[olr]{\olr@abort{begindocument}}%
\OLRrestoreat`

/** Changes whenever the driver changes: part of every format's key, so old formats are never used with a new driver. */
export const SETUP_VERSION = hashText(SETUP)

/** The setup code as one command-line argument (on the command line, not in a file: the main file then gets the same
 *  SyncTeX input tag as in a normal run), with the state file's path filled in. */
export function setupLine(stateFile: string): string {
  return SETUP.replaceAll(STATE_FILE, stateFile).split('\n').map(l => l.replace(/%$/, '')).join(' ')
}

/** TeX's line N of the main file must start with \begin{document}. */
const BEGIN_DOCUMENT_LINE = /^[ \t]*\\begin[ \t]*\{document\}/
const UNCOMMENTED_BEGIN = /^[^%\n]*\\begin[ \t]*\{document\}/m

/** Source checks before a dump is worth trying. Returns why not, or null. */
export function refuseSource(main: Uint8Array, mainBase: string): string | null {
  // the dump runs "\input <name>": a name TeX would split or expand doesn't work there
  if (!/^[A-Za-z0-9._+-]+$/.test(mainBase)) return 'main file name with spaces or special characters'
  const text = latin1(main)
  if (text.startsWith('%&')) return 'first line %& (format line)'
  if (/\r(?!\n)/.test(text)) return 'CR line ends'
  const begin = text.search(UNCOMMENTED_BEGIN)
  if (begin < 0) return 'no \\begin{document} in the main file'
  if (/^[^%\n]*\\DocumentMetadata/m.test(text.slice(0, begin))) return '\\DocumentMetadata'
  return null
}

/** Where lines 1..N of the main file end (the part the format stands for: hash main[0, end)), or null if line N
 *  isn't \begin{document}. */
export function prefixEnd(main: Uint8Array, line: number): number | null {
  if (line < 2) return null
  let pos = 0
  for (let i = 1; i < line; i++) {
    const nl = main.indexOf(10, pos)
    if (nl < 0) return null
    pos = nl + 1
  }
  const end = main.indexOf(10, pos)
  const lineN = latin1(main.subarray(pos, end < 0 ? main.length : end))
  if (!BEGIN_DOCUMENT_LINE.test(lineN)) return null
  return end < 0 ? main.length : end + 1
}

/** Whether a project file the preamble read contains a \begin{document} of its own (outside comments). */
export function hasBeginDocument(text: string): boolean {
  return UNCOMMENTED_BEGIN.test(text)
}

// ---- the dump log ----

const WRAP = 79

/** Joins TeX's 79-column line wrapping back into logical lines. */
export function unwrap(log: string): string[] {
  const out: string[] = []
  let cur = ''
  for (const l of log.split('\n')) {
    cur += l
    if (l.length !== WRAP) { out.push(cur); cur = '' }
  }
  if (cur) out.push(cur)
  return out
}

export interface Segment {
  /** The preamble's log output, wrapped as TeX wraps it from column 0. */
  text: string
  /** The column where it ended (the cached pass pads to it, so TeX wraps the rest the same way). */
  col: number
}

/** What the preamble printed: the dump log from after "(./<main>" up to the OLR-DUMP marker, rewrapped. */
export function dumpSegment(dumpLog: string, mainBase: string): Segment | null {
  const head = `(./${mainBase}`
  const start = dumpLog.indexOf(head)
  if (start < 0) return null
  // it starts mid-line: pad so unwrapping sees the real columns
  const lineStart = dumpLog.lastIndexOf('\n', start) + 1
  const pad = start + head.length - lineStart
  let u = unwrap('X'.repeat(pad) + dumpLog.slice(start + head.length)).join('\n').slice(pad)
  const m = u.indexOf('OLR-DUMP ')
  if (m < 0) return null
  // \message prints a space first when the column isn't 0: then the preamble's output ended mid-line
  u = u.slice(0, u[m - 1] === ' ' ? m - 1 : m)
  if (u[0] === ' ' || u[0] === '\n') u = u.slice(1)
  const logical = u.split('\n')
  const out: string[] = []
  logical.forEach((l, i) => {
    for (let k = 0; k < l.length; k += WRAP) out.push(l.slice(k, k + WRAP))
    if (!l.length) out.push('')
    else if (l.length % WRAP === 0 && i < logical.length - 1) out.push('')
  })
  const last = logical[logical.length - 1]
  const wrapped = last.length > 0 && last.length % WRAP === 0
  return { text: out.join('\n') + (wrapped ? '\n' : ''), col: wrapped ? 0 : last.length % WRAP }
}

export interface DumpInfo {
  /** \begin{document}'s line in the main file. */
  line: number
  /** Write streams the preamble left open: [stream, file], re-opened by each cached pass. */
  replay: [number, string][]
  /** Files the preamble wrote and closed (filecontents), relative to the format folder. */
  closed: string[]
  taints: string[]
  /** \pdflastobj, \pdflastxform, \pdflastximage at the start and at the dump. */
  pdf: number[] | null
  /** Error lines before the page capture. */
  errors: string[]
  /** The captured page's nodes (\showbox lines). */
  page: string[]
  /** "(preloaded format=pdflatex …)" of the base format, for the cached log's first line. */
  ident: string | null
  aborted: string | null
  /** Files read (from the .fls), as written there. */
  inputs: string[]
}

/** Reads the dump log and the recorder file (.fls) of the dump. fmtDir: the dump's output folder. */
export function parseDump(rawLog: string, fls: string, fmtDir: string): DumpInfo {
  // TeX wraps the log at 79 columns, also in the middle of a marker
  const log = unwrap(rawLog).join('\n')
  const lines = (re: RegExp) => [...log.matchAll(re)]
  const line = Number(log.match(/OLR-DUMP (\d+)/)?.[1] ?? 0)
  const probed = new Set(lines(/^OLR-PROBE (\d+)$/gm).map(m => Number(m[1])))
  const opened = new Map<number, string>()
  for (const m of lines(/^\\openout(\d+) = `([^']*)'\.$/gm)) opened.set(Number(m[1]), m[2])
  const replay = [...opened].filter(([n]) => !probed.has(n) && n < 16)
  const flsLines = fls.split('\n')
  const outputs = flsLines.filter(l => l.startsWith('OUTPUT ')).map(l => l.slice(7)).filter(f => f.startsWith(fmtDir + '/')).map(f => f.slice(fmtDir.length + 1))
  const own = new Set(['output.log', 'output.fmt', 'output.fls', 'output.pdf', 'output.synctex.gz', 'output.synctex(busy)'])
  const replayFiles = new Set(replay.map(([, f]) => f))
  const closed = [...new Set(outputs)].filter(f => !own.has(f) && !replayFiles.has(f))
  const taints = lines(/^OLR-TAINT (.*)$/gm).map(m => m[1])
  const pdf = log.match(/^OLR-PDF (\d+),(\d+),(\d+)\/(\d+),(\d+),(\d+)$/m)?.slice(1).map(Number) ?? null
  const pageAt = log.indexOf('\nOLR-PAGE-BEGIN')
  const errors = (pageAt < 0 ? log : log.slice(0, pageAt)).split('\n').filter(l => l.startsWith('!'))
  const pageEnd = log.indexOf('\nOLR-PAGE-END')
  const page = pageAt < 0 || pageEnd < 0 ? [] : log.slice(pageAt, pageEnd).split('\n').filter(l => /^\.\S/.test(l))
  const ident = log.split('\n')[0].match(/\(preloaded format=[^)]*\)/)?.[0] ?? null
  const aborted = log.match(/^OLR-ABORT (.*)$/m)?.[1] ?? null
  const inputs = [...new Set(flsLines.filter(l => l.startsWith('INPUT ')).map(l => l.slice(6)))]
  return { line, replay, closed, taints, pdf, errors, page, ident, aborted, inputs }
}

/** Why a dump can't be used, or null. (Checks on the dump itself; the source checks are in refuseSource.) */
export function refuseDump(d: DumpInfo, hasFormat: boolean): string | null {
  if (d.aborted) return `dump aborted: ${d.aborted}`
  if (!hasFormat) return 'no format written'
  if (d.errors.length) return `preamble error: ${d.errors[0]}`
  if (d.line < 2) return '\\begin{document} on the first line'
  if (d.taints.length) return `uses ${[...new Set(d.taints)].join(', ')}`
  if (!d.pdf) return 'no pdfTeX counters'
  if (d.pdf[4] !== d.pdf[1]) return 'the preamble made an xform'
  // the page may only hold whatsits and marks (no text set in the preamble)
  if (d.page.some(l => !/^\.\\(write|pdfcolorstack|mark|special|pdfliteral|openout|closeout|pdfdest|pdfsave|pdfrestore|pdfsetmatrix)/.test(l))) return 'material on the page before \\begin{document}'
  if (d.closed.some(f => f.includes('/'))) return 'the preamble wrote a file in another folder'
  return null
}

// ---- the cached log ----

/** Puts the preamble's log output (from the dump) into a cached pass's log, so it reads like a normal one. Returns
 *  null if the cached log doesn't look as expected (then the pass isn't trusted). */
export function spliceLog(cachedLog: string, seg: Segment, mainBase: string, replay: [number, string][], ident: string | null): string | null {
  const head = `(./${mainBase}\n`
  let pos = cachedLog.indexOf(head)
  if (pos < 0) return null
  pos += head.length
  // the format's \everyjob banner: "LaTeX2e <…>" and "L3 programming layer <…>"
  for (let i = 0; i < 2; i++) {
    const nl = cachedLog.indexOf('\n', pos)
    if (nl < 0) return null
    pos = nl + 1
  }
  let rest = cachedLog.slice(pos)
  for (const [n, f] of replay) {
    const t = `\\openout${n} = \`${f}'.\n\n`
    if (!rest.startsWith(t)) return null
    rest = rest.slice(t.length)
  }
  const fill = rest.match(/^=*/)![0]
  if (fill.length !== seg.col) return null
  let out = cachedLog.slice(0, pos) + seg.text + rest.slice(fill.length)
  if (ident) out = out.replace(/\(preloaded format=[^)]*\)/, ident)
  if (out.includes('OLR-') && !cachedLog.slice(0, pos).includes('OLR-')) return null
  return out
}

/** Problems in a log that mean a cached pass can't be trusted (null: none). Applied to the normal pass too: a problem
 *  both have comes from the document, not from the format. line: \begin{document}'s line. */
export function suspectLog(log: string, line: number, mainText: string, halting = false): string | null {
  if (/^! TeX capacity exceeded/m.test(log)) return 'TeX capacity exceeded'
  // A fatal stop may come from the document (a missing \end{document}) or from the format: it's checked with a
  // normal pass. With --halt-on-error TeX stops at the first error on purpose.
  if (!halting && (/^! Emergency stop/m.test(log) || log.includes('==> Fatal error occurred'))) return 'fatal error'
  if (/olr@|<everyjob>|OLR-/.test(log)) return 'the format shows in the log'
  // An error at a main-file line inside the preamble: the cached pass never read those lines. "l.12 <text>" names
  // a line of whatever file was open; it's the main file's line if that line holds the text TeX shows.
  const mainLines = mainText.split(/\r?\n/)
  for (const m of log.matchAll(/^l\.(\d+) (.*)$/gm)) {
    const k = Number(m[1])
    const shown = m[2].replace(/^\.\.\./, '').trimEnd()
    if (k < line && shown && (mainLines[k - 1] ?? '').includes(shown)) return `error at line ${k}, inside the preamble`
  }
  return null
}

// ---- comparing a cached pass with a normal one (verification) ----

const dropStats = (lines: string[]) => {
  const i = lines.findIndex(l => l.startsWith("Here is how much of TeX's memory you used:"))
  if (i < 0) return lines
  let j = i + 1
  while (j < lines.length && lines[j].startsWith(' ')) j++
  return [...lines.slice(0, i), ...lines.slice(j)]
}

/** A log without what differs between any two runs: the first line's date and the memory statistics. */
export function comparableLog(log: string): string {
  return dropStats(log.split('\n')).join('\n').replace(/^(This is pdfTeX.*\))  \d+ [A-Z]{3} \d{4} \d\d:\d\d/, '$1')
}

/** A PDF without what differs between any two runs: creation and modification dates, the document ID. */
export function comparablePdf(pdf: Uint8Array): string {
  return latin1(pdf).replace(/\/(CreationDate|ModDate) \(D:[^)]*\)/g, '/$1 (D:X)').replace(/\/ID \[<[0-9A-Fa-f]+> ?<[0-9A-Fa-f]+>\]/g, '/ID [X]')
    // XMP metadata (hyperxmp, pdfx, …) repeats the dates as ISO 8601, and its document/instance IDs (uuid:…) are made
    // from the time too; only inside the packet, so a date in the document's text still counts
    .replace(/<\?xpacket begin[\s\S]*?<\?xpacket end[^>]*>/g, xmp => xmp.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)?/g, 'X').replace(/uuid:[0-9a-fA-F-]{36}/g, 'uuid:X'))
}

/** SyncTeX (uncompressed) with input tags replaced by file names and the byte-offset lines dropped. */
export function comparableSynctex(text: string): string {
  const tags: Record<string, string> = {}
  const out: string[] = []
  for (const l of text.split('\n')) {
    const m = l.match(/^Input:(\d+):(.*)$/)
    if (m) { tags[m[1]] = m[2]; continue }
    if (/^!\d+$/.test(l)) continue
    out.push(l.replace(/^([[(vhxkg$rf])(\d+),/, (_, t, n) => `${t}<${tags[n] ?? '?' + n}>,`))
  }
  return out.join('\n')
}

// ---- PDF integrity ----

type Inflate = (bytes: Uint8Array) => Promise<Uint8Array>

/** Problems in a pdfTeX PDF's structure: xref entries that don't point at their object, and references to objects
 *  that don't exist (what a lost preamble \pdfobj leaves). Reads only object dictionaries and object streams, never
 *  other stream data, so it stays fast on PDFs with large images. inflate: zlib decompression. */
export async function pdfProblems(pdf: Uint8Array, inflate: Inflate): Promise<string[]> {
  const problems: string[] = []
  const text = (from: number, to: number) => latin1(pdf.subarray(Math.max(0, from), Math.min(pdf.length, to)))
  const tail = text(pdf.length - 1024, pdf.length).match(/startxref\s+(\d+)\s+%%EOF\s*$/)
  if (!tail) return ['no startxref']
  const at = Number(tail[1])
  const entries = new Map<number, { type: number; f2: number }>()
  /** Stream data of the object whose dictionary is dict and whose "stream" keyword ends at dataAt, decoded. */
  const streamData = async (dict: string, dataAt: number): Promise<Uint8Array | null> => {
    const m = dict.match(/\/Length\s+(\d+)(\s+\d+\s+R)?/)
    if (!m || m[2]) return null // an indirect length (pdfTeX doesn't write them): not checked
    const len = Number(m[1])
    const raw = pdf.subarray(dataAt, dataAt + len)
    const filter = dict.match(/\/Filter\s*(\/\w+|\[[^\]]*\])/)?.[1]
    if (!filter) return raw
    return /^(\/FlateDecode|\[\s*\/FlateDecode\s*\])$/.test(filter) ? inflate(raw) : null
  }
  if (text(at, at + 4) === 'xref') {
    // classic table: read lines until "trailer" (the table is small text)
    const end = pdf.indexOf(0x74, at) // first "t" (of trailer); entries contain only digits, spaces, n, f
    const lines = text(at, (end < 0 ? pdf.length : end) + 7).split(/\r?\n/)
    let i = 1
    while (i < lines.length && !lines[i].startsWith('trailer')) {
      const [first, count] = lines[i].trim().split(/\s+/).map(Number)
      i++
      for (let k = 0; k < count && i < lines.length; k++, i++) {
        const [off, , t] = lines[i].trim().split(/\s+/)
        entries.set(first + k, { type: t === 'n' ? 1 : 0, f2: Number(off) })
      }
    }
  } else {
    const head = text(at, at + 4000).match(/^(\d+) 0 obj\s*<<([\s\S]*?)>>\s*stream\r?\n/)
    if (!head) return ['xref stream not readable']
    const dict = head[2]
    const W = dict.match(/\/W\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s*\]/)?.slice(1).map(Number)
    const size = Number(dict.match(/\/Size\s+(\d+)/)?.[1])
    if (!W || !size) return ['xref stream dictionary not readable']
    const idx = dict.match(/\/Index\s*\[([^\]]*)\]/)?.[1].trim().split(/\s+/).map(Number) ?? [0, size]
    const data = await streamData(dict, at + head[0].length)
    if (!data) return [] // a filter we can't decode: nothing to check
    let p = 0
    const rd = (w: number) => { let v = 0; for (let j = 0; j < w; j++) v = v * 256 + data[p++]; return v }
    for (let i = 0; i < idx.length; i += 2) {
      for (let k = 0; k < idx[i + 1]; k++) {
        const type = W[0] ? rd(W[0]) : 1
        const f2 = rd(W[1])
        rd(W[2])
        entries.set(idx[i] + k, { type, f2 })
      }
    }
    if (p !== data.length) problems.push('xref stream size mismatch')
  }
  const refs = (body: string, where: string) => {
    for (const m of withoutStrings(body).matchAll(/(?<![\d.])(\d+) (\d+) R\b/g)) {
      const e = entries.get(Number(m[1]))
      if (!e || e.type === 0) problems.push(`${where} refers to missing object ${m[1]}`)
    }
  }
  const STREAM = [0x73, 0x74, 0x72, 0x65, 0x61, 0x6d] // "stream"
  const ENDOBJ = [0x65, 0x6e, 0x64, 0x6f, 0x62, 0x6a] // "endobj"
  const startsAt = (pos: number, word: number[]) => word.every((c, j) => pdf[pos + j] === c)
  for (const [n, e] of entries) {
    if (e.type !== 1) continue
    const head = text(e.f2, e.f2 + 40).match(/^(\d+)\s+\d+\s+obj\b/)
    if (!head || Number(head[1]) !== n) { problems.push(`object ${n}: xref points elsewhere`); continue }
    // the dictionary ends at "stream" or "endobj", whichever comes first (dictionaries hold no stream data)
    let pos = e.f2 + head[0].length
    while (pos < pdf.length && !(pdf[pos] === 0x73 && startsAt(pos, STREAM)) && !(pdf[pos] === 0x65 && startsAt(pos, ENDOBJ))) pos++
    const dict = text(e.f2 + head[0].length, pos)
    refs(dict, `object ${n}`)
    if (startsAt(pos, STREAM) && /\/Type\s*\/ObjStm/.test(dict)) {
      const nl = text(pos, pos + 8).match(/^stream\r?\n/)
      const first = Number(dict.match(/\/First\s+(\d+)/)?.[1])
      const data = nl && Number.isFinite(first) ? await streamData(dict, pos + nl[0].length) : null
      if (data) refs(latin1(data).slice(first), `object stream ${n}`)
    }
  }
  return problems
}

/** PDF object text with its strings blanked out: "(see 9 0 R)" in a title or bookmark is text, not a reference.
 *  Literal strings nest and escape parentheses; hex strings are <…> (not the << >> of dictionaries). */
export function withoutStrings(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '(') {
      let depth = 1
      for (i++; i < text.length && depth > 0; i++) {
        if (text[i] === '\\') i++
        else if (text[i] === '(') depth++
        else if (text[i] === ')') depth--
      }
      i--
      out += '()'
    } else if (c === '<' && text[i + 1] !== '<' && text[i - 1] !== '<') {
      const end = text.indexOf('>', i)
      i = end < 0 ? text.length : end
      out += '<>'
    } else out += c
  }
  return out
}

function latin1(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return s
}
