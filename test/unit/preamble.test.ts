import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { inflateSync } from 'node:zlib'
import { comparableLog, comparablePdf, comparableSynctex, dumpSegment, hasBeginDocument, parseDump, pdfProblems, prefixEnd, refuseDump, refuseSource, setupLine, spliceLog, suspectLog, unwrap, withoutStrings } from '../../extension/src/engine/preamble'

// Real engine output (test/unit/fixtures/preamble/README.txt says how it was made): a small pdfLaTeX document with
// makeidx (an open write stream), preamble messages and a \message that leaves the dump mid-line.
const FIX = join(import.meta.dirname, '../fixtures/preamble')
const fixture = (name: string) => readFileSync(join(FIX, name))
const fixtureText = (name: string) => fixture(name).toString('latin1')
const meta = JSON.parse(fixtureText('meta.json')) as { fmtDir: string; main: string; line: number }
const bytes = (s: string) => new Uint8Array(Buffer.from(s, 'latin1'))
const inflate = async (b: Uint8Array) => new Uint8Array(inflateSync(b))
const W = 79

// ---- unwrap ----

test('unwrap joins lines TeX wrapped at 79 columns', () => {
  const a = 'a'.repeat(W), b = 'b'.repeat(W)
  assert.deepEqual(unwrap(`x\n${a}\nrest\ny`), ['x', `${a}rest`, 'y'])
  assert.deepEqual(unwrap(`${a}\n${b}\nc`), [`${a}${b}c`])
  assert.deepEqual(unwrap('one\n\ntwo'), ['one', '', 'two'])
  assert.deepEqual(unwrap(`${a}`), [a], 'a full line at the end is kept')
  assert.deepEqual(unwrap('a'.repeat(W + 1)), ['a'.repeat(W + 1)], 'a longer line is not split')
})

// ---- dumpSegment ----

const dumpLog = (afterMain: string) => `This is pdfTeX, Version 3.141592653-2.6-1.40.28 (TeX Live 2026) (INITEX)  29 NOV 2026 12:00\n**\\edef ... \\input main.tex\nLaTeX2e <2025-11-01>\nL3 programming layer <2026-01-19>\n(./main.tex${afterMain}`

test('dumpSegment: output ending with a newline (column 0)', () => {
  const seg = dumpSegment(dumpLog(' (/texlive/article.cls\nDocument Class: article\n)\nOLR-DUMP 5\n'), 'main.tex')
  assert.deepEqual(seg, { text: '(/texlive/article.cls\nDocument Class: article\n)\n', col: 0 })
})

test('dumpSegment: output ending mid-line keeps its column', () => {
  const seg = dumpSegment(dumpLog(' (/texlive/article.cls)\nfoo OLR-DUMP 5\n'), 'main.tex')
  assert.deepEqual(seg, { text: '(/texlive/article.cls)\nfoo', col: 3 })
})

test('dumpSegment rewraps from column 0 (the first line started after "(./main.tex")', () => {
  // in the dump, the first line's text starts at column 11 and TeX wrapped it there
  const head = '(./main.tex'
  const first = ' ' + 'p'.repeat(W - head.length - 1)
  const seg = dumpSegment(dumpLog(`${first}\n${'q'.repeat(30)}\nOLR-DUMP 5\n`), 'main.tex')!
  const logical = 'p'.repeat(W - head.length - 1) + 'q'.repeat(30)
  assert.equal(seg.text, `${logical.slice(0, W)}\n${logical.slice(W)}\n`)
  assert.equal(seg.col, 0)
})

test('dumpSegment: a logical line of exactly 79 columns gets the empty line TeX adds', () => {
  const l = 'r'.repeat(W)
  const seg = dumpSegment(dumpLog(`\n${l}\n\nnext\nOLR-DUMP 5\n`), 'main.tex')!
  assert.equal(seg.text, `${l}\n\nnext\n`)
  const end = dumpSegment(dumpLog(`\nx\n${l}\n OLR-DUMP 5\n`), 'main.tex')!
  assert.deepEqual(end, { text: `x\n${l}\n`, col: 0 })
})

test('dumpSegment: null without the main file or the marker', () => {
  assert.equal(dumpSegment(dumpLog('\nOLR-DUMP 5\n'), 'other.tex'), null)
  assert.equal(dumpSegment(dumpLog('\nno marker\n'), 'main.tex'), null)
})

test('dumpSegment ignores the marker text in the command-line echo', () => {
  // the echo holds the setup code (OLR\string-DUMP), never "OLR-DUMP"; a stray one before (./main.tex is skipped
  const log = dumpLog(' (/texlive/a.cls)\nOLR-DUMP 5\n').replace('**', '**OLR-DUMP 1 ')
  assert.deepEqual(dumpSegment(log, 'main.tex'), { text: '(/texlive/a.cls)\n', col: 0 })
})

test('dumpSegment of the real dump log is exactly the normal log\'s preamble part', () => {
  const seg = dumpSegment(fixtureText('dump.log'), meta.main)!
  assert.ok(seg)
  const normal = fixtureText('normal.log')
  const banner = normal.indexOf(`(./${meta.main}\n`)
  assert.ok(banner > 0)
  // after "(./main.tex" and the two \everyjob banner lines
  let at = banner + `(./${meta.main}\n`.length
  for (let i = 0; i < 2; i++) at = normal.indexOf('\n', at) + 1
  assert.equal(normal.slice(at, at + seg.text.length), seg.text)
  assert.ok(seg.col > 0, 'the fixture ends the preamble mid-line')
})

// ---- spliceLog ----

const IDENT = '(preloaded format=pdflatex 2026.8.14)'
const cachedLog = (between: string, rest: string) => `This is pdfTeX, Version 3.141592653-2.6-1.40.28 (TeX Live 2026) (preloaded format=output 2026.11.29)  29 NOV 2026 12:00\nentering extended mode\n**main.tex\n(./main.tex\nLaTeX2e <2025-11-01>\nL3 programming layer <2026-01-19>\n${between}${rest}`

test('spliceLog puts the segment in place of the filler and fixes the format ident', () => {
  const seg = { text: '(/texlive/article.cls)\nPre', col: 3 }
  const out = spliceLog(cachedLog("\\openout3 = `output.idx'.\n\n===", ' body (./output.aux)\n'), seg, 'main.tex', [[3, 'output.idx']], IDENT)
  assert.equal(out, cachedLog('', '(/texlive/article.cls)\nPre body (./output.aux)\n').replace('(preloaded format=output 2026.11.29)', IDENT))
})

test('spliceLog: column 0 needs no filler', () => {
  const seg = { text: 'Pre\n', col: 0 }
  assert.equal(spliceLog(cachedLog('', '(./output.aux)\n'), seg, 'main.tex', [], null), cachedLog('', 'Pre\n(./output.aux)\n'))
})

test('spliceLog refuses a log that does not look like a cached pass', () => {
  const seg = { text: 'Pre', col: 3 }
  assert.equal(spliceLog(cachedLog('==', 'x'), seg, 'main.tex', [], IDENT), null, 'filler too short')
  assert.equal(spliceLog(cachedLog('====', 'x'), seg, 'main.tex', [], IDENT), null, 'filler too long')
  assert.equal(spliceLog(cachedLog('===', 'x'), seg, 'other.tex', [], IDENT), null, 'other main file')
  assert.equal(spliceLog(cachedLog('===', 'x'), seg, 'main.tex', [[3, 'output.idx']], IDENT), null, 'replay line missing')
  assert.equal(spliceLog(cachedLog('===', 'x OLR-ABORT y'), seg, 'main.tex', [], IDENT), null, 'driver marker in the log')
  assert.equal(spliceLog('This is pdfTeX\n(./main.tex\nLaTeX2e <x>', seg, 'main.tex', [], IDENT), null, 'banner cut off')
})

// ---- parseDump / refuseDump ----

const DIR = '/olr-fmt/abc'
const syntheticDump = [
  'This is pdfTeX, Version 3.141592653-2.6-1.40.28 (TeX Live 2026) (preloaded format=pdflatex 2026.8.14)  29 NOV 2026 12:00',
  '**\\edef\\x{OLR\\string-DUMP} \\input main.tex',
  '(./main.tex',
  "\\openout3 = `output.idx'.",
  '',
  "\\openout4 = `notes.txt'.",
  '',
  'OLR-TAINT pdfinfo',
  'OLR-DUMP 12',
  'OLR-PDF 0,0,0/3,0,1',
  ...Array.from({ length: 16 }, (_, n) => n === 3 ? null : `OLR-PROBE ${n}`).filter((l): l is string => l !== null),
  'OLR-PAGE-BEGIN',
  '> \\box32767=',
  '\\vbox(0.0+0.0)x0.0',
  '.\\write-{}',
  '.\\pdfcolorstack 0 push {0 g 0 G}',
  '! OK.',
  'OLR-PAGE-END',
].join('\n')
const syntheticFls = ['PWD /home/web_user/olr/p', 'INPUT /texlive/texmf-dist/tex/latex/base/article.cls', 'INPUT ./main.tex', 'INPUT ./mystyle.sty', 'INPUT ./mystyle.sty', `OUTPUT ${DIR}/output.log`, `OUTPUT ${DIR}/output.idx`, `OUTPUT ${DIR}/notes.txt`, `OUTPUT ${DIR}/refs.bib`, `OUTPUT ${DIR}/output.fmt`].join('\n')

test('parseDump reads the driver\'s markers', () => {
  const d = parseDump(syntheticDump, syntheticFls, DIR)
  assert.equal(d.line, 12)
  assert.deepEqual(d.replay, [[3, 'output.idx']], 'stream 4 answered its probe: closed')
  assert.deepEqual(d.closed, ['notes.txt', 'refs.bib'])
  assert.deepEqual(d.taints, ['pdfinfo'])
  assert.deepEqual(d.pdf, [0, 0, 0, 3, 0, 1])
  assert.deepEqual(d.errors, [], 'the ! line inside the page capture (\\showbox) is not an error')
  assert.deepEqual(d.page, ['.\\write-{}', '.\\pdfcolorstack 0 push {0 g 0 G}'])
  assert.equal(d.ident, '(preloaded format=pdflatex 2026.8.14)')
  assert.equal(d.aborted, null)
  assert.deepEqual(d.inputs, ['/texlive/texmf-dist/tex/latex/base/article.cls', './main.tex', './mystyle.sty'])
})

test('parseDump: the marker wrapped by the log\'s 79 columns (\\message starts no new line in batchmode)', () => {
  const at = (col: number) => {
    const line = `${'x'.repeat(col)} OLR-DUMP 12`
    return `(./main.tex\n${line.slice(0, W)}\n${line.slice(W)}\n`
  }
  // split inside the word, before the number, and between the digits
  for (const col of [74, 69, 68]) {
    assert.doesNotMatch(at(col), /OLR-DUMP 12/, `column ${col} splits the marker`)
    assert.equal(parseDump(at(col), '', DIR).line, 12, `column ${col}`)
  }
})

test('refuseDump: each rule', () => {
  const ok = { ...parseDump(syntheticDump, syntheticFls, DIR), taints: [], closed: [] }
  assert.equal(refuseDump(ok, true), null)
  assert.match(refuseDump({ ...ok, aborted: 'group 1' }, true)!, /aborted: group 1/)
  assert.match(refuseDump(ok, false)!, /no format/)
  assert.match(refuseDump({ ...ok, errors: ['! Undefined control sequence.'] }, true)!, /preamble error/)
  assert.match(refuseDump({ ...ok, line: 1 }, true)!, /first line/)
  assert.match(refuseDump({ ...ok, taints: ['pdfinfo', 'pdfinfo', 'pdfobj'] }, true)!, /uses pdfinfo, pdfobj$/)
  assert.match(refuseDump({ ...ok, pdf: null }, true)!, /counters/)
  assert.match(refuseDump({ ...ok, pdf: [0, 0, 0, 3, 1, 1] }, true)!, /xform/)
  assert.match(refuseDump({ ...ok, page: ['.\\hbox(6.94+0.0)x20.0'] }, true)!, /material on the page/)
  assert.match(refuseDump({ ...ok, closed: ['sub/data.tex'] }, true)!, /another folder/)
})

test('parseDump of the real dump: \\begin{document} line, makeidx stream, no taints', () => {
  const d = parseDump(fixtureText('dump.log'), fixtureText('dump.fls'), meta.fmtDir)
  assert.equal(d.line, meta.line)
  assert.deepEqual(d.replay, [[d.replay[0]?.[0], 'output.idx']])
  assert.deepEqual(d.taints, [])
  assert.deepEqual(d.errors, [])
  assert.equal(d.aborted, null)
  assert.ok(d.page.length > 0 && d.page.every(l => l.startsWith('.\\')), 'the page holds whatsits (\\onecolumn\'s \\write)')
  assert.match(d.ident ?? '', /^\(preloaded format=pdflatex /)
  assert.ok(d.inputs.includes(meta.main), d.inputs.join(", "))
  assert.equal(refuseDump(d, true), null)
})

// ---- refuseSource / prefixEnd / hasBeginDocument ----

test('refuseSource', () => {
  const ok = '\\documentclass{article}\n\\begin{document}\nx\n\\end{document}\n'
  const r = (text: string, base = 'main.tex') => refuseSource(bytes(text), base)
  assert.equal(r(ok), null)
  assert.equal(r(ok.replace(/\n/g, '\r\n')), null, 'CRLF is fine')
  assert.match(r(`%&pdflatex\n${ok}`)!, /%&/)
  assert.match(r(ok.replace(/\n/g, '\r'))!, /CR line ends/)
  assert.match(r(ok.replace('\n\\begin', '\r\\begin'))!, /CR line ends/, 'one lone CR is enough')
  assert.match(r('\\documentclass{article}\n% \\begin{document}\nx\n')!, /no \\begin\{document\}/)
  assert.match(r(`\\DocumentMetadata{}\n${ok}`)!, /DocumentMetadata/)
  assert.equal(r(`% \\DocumentMetadata{}\n${ok}`), null, 'commented out')
  assert.equal(r(ok.replace('x\n', 'x \\DocumentMetadata\n')), null, 'in the body')
  for (const base of ['my thesis.tex', 'a#b.tex', 'x{y}.tex', 'ä.tex', 'm~n.tex', 'a%b.tex']) assert.match(r(ok, base)!, /main file name/, base)
  for (const base of ['thesis.tex', 'my-thesis_v2.tex', 'a+b.tex']) assert.equal(r(ok, base), null, base)
})

test('prefixEnd: where lines 1..N end, if line N is \\begin{document}', () => {
  const pre = '\\documentclass{article}\n\\usepackage{amsmath}\n\\begin{document}\n'
  const a = bytes(`${pre}one\n\\end{document}\n`)
  assert.equal(prefixEnd(a, 1), null)
  assert.equal(prefixEnd(a, 2), null, 'line 2 is not \\begin{document}')
  assert.equal(prefixEnd(a, 99), null, 'beyond the end')
  assert.equal(prefixEnd(a, 3), pre.length)
  const crlf = '\\documentclass{article}\r\n \t\\begin {document}\r\n'
  assert.equal(prefixEnd(bytes(`${crlf}x`), 2), crlf.length, 'CRLF and indentation')
  assert.equal(prefixEnd(bytes('\\documentclass{article}\n\\begin{document}'), 2), '\\documentclass{article}\n\\begin{document}'.length, 'no newline at the end')
  assert.equal(prefixEnd(bytes('\\documentclass{article}\n\\begin{document}Text\n'), 2), '\\documentclass{article}\n\\begin{document}Text\n'.length, 'the rest of line N counts')
  assert.equal(prefixEnd(bytes('\\documentclass{article}\n% \\begin{document}\n'), 2), null)
})

test('hasBeginDocument ignores comments', () => {
  assert.equal(hasBeginDocument('\\usepackage{x}\n\\begin{document}\n'), true)
  assert.equal(hasBeginDocument('  \\begin {document}'), true)
  assert.equal(hasBeginDocument('% \\begin{document}\nfoo % \\begin{document}\n'), false)
})

// ---- suspectLog ----

test('suspectLog', () => {
  const main = ['\\documentclass{article}', '\\usepackage{amsmath}', '\\newcommand\\foo{x}', '\\foo', '\\begin{document}', 'text', '\\foo'].join('\n')
  assert.equal(suspectLog('(./main.tex\n! Undefined control sequence.\nl.7 \\foo\n', 5, main), null, 'an error in the body')
  assert.match(suspectLog('! Undefined control sequence.\nl.4 \\foo\n', 5, main)!, /line 4, inside the preamble/)
  assert.match(suspectLog('! Undefined control sequence.\nl.4 ...\\foo\n', 5, main)!, /line 4/, 'context shown with ...')
  assert.match(suspectLog('! TeX capacity exceeded, sorry [main memory size=5000000].\n', 5, main)!, /capacity/)
  assert.match(suspectLog('<everyjob> \\olr@skip\n', 5, main)!, /format shows/)
  assert.match(suspectLog('OLR-DUMP 3\n', 5, main)!, /format shows/)
  // a fatal stop is checked with a normal pass (judge excuses the format when the document causes it) ...
  assert.match(suspectLog('! Emergency stop.\n<*> main.tex\n', 5, main)!, /fatal/)
  assert.match(suspectLog('x\n==> Fatal error occurred, no output PDF file produced!\n', 5, main)!, /fatal/)
  // ... except with --halt-on-error, where TeX stops at the first error on purpose
  assert.equal(suspectLog('x\n==> Fatal error occurred, no output PDF file produced!\n', 5, main, true), null)
})

test('suspectLog: an error at a low line of an \\input file is not inside the preamble', () => {
  const main = ['\\documentclass{article}', '\\usepackage{amsmath}', '\\usepackage{amssymb}', '\\begin{document}', '\\input{chap}', '\\end{document}'].join('\n')
  const log = '(./main.tex (./chap.tex\n! Undefined control sequence.\nl.2 \\undefinedinchapter\n\n) )\n'
  assert.equal(suspectLog(log, 4, main), null)
  assert.equal(suspectLog(log, 4, main.replace(/\n/g, '\r\n')), null, 'CRLF main file')
})

// ---- comparable* ----

const LOG = 'This is pdfTeX, Version 3.141592653-2.6-1.40.28 (TeX Live 2026) (preloaded format=pdflatex 2026.8.14)  29 NOV 2026 12:00\nentering extended mode\nbody\nHere is how much of TeX\'s memory you used:\n 1 string\n 2 words\nOutput written on output.pdf (1 page).\n'

test('comparableLog drops the date on line 1 and the memory statistics only', () => {
  const other = LOG.replace('29 NOV 2026 12:00', '1 DEC 2026 23:59').replace(' 1 string', ' 99 strings').replace(' 2 words', ' 3 words\n 4 more')
  assert.equal(comparableLog(LOG), comparableLog(other))
  assert.notEqual(comparableLog(LOG), comparableLog(LOG.replace('body', 'bodY')))
  assert.notEqual(comparableLog(LOG), comparableLog(LOG.replace('format=pdflatex', 'format=output')), 'the format ident counts')
  assert.ok(comparableLog(LOG).includes('Output written on output.pdf (1 page).'))
  assert.equal(comparableLog('no statistics\n'), 'no statistics\n')
})

test('comparablePdf masks the dates and the ID', () => {
  const pdf = (d: string, id: string) => bytes(`<< /CreationDate (D:${d}+01'00') /ModDate (D:${d}+01'00') /Producer (pdfTeX-1.40.28) >>\ntrailer << /ID [<${id}> <${id}>] >>`)
  assert.equal(comparablePdf(pdf('20261129120000', 'AB12')), comparablePdf(pdf('20261130000001', 'CD34')))
  assert.notEqual(comparablePdf(pdf('20261129120000', 'AB12')), comparablePdf(bytes('<< /Producer (other) >>')))
})

test('comparableSynctex maps input tags to file names and drops byte offsets', () => {
  const normal = ['SyncTeX Version:1', 'Input:1:/p/./main.tex', 'Input:2:/texlive/article.cls', 'Input:3:/p/./chap.tex', 'Content:', '!120', '{1', '[1,10:0,0:100,200,0', '(3,2:0,10:50,8,2', 'h3,2:0,10:50,8,2', 'x1,11:5,20', ']', '}1', '!300'].join('\n')
  // the cached run never opened article.cls: chap.tex gets tag 2, other offsets
  const cached = ['SyncTeX Version:1', 'Input:1:/p/./main.tex', 'Input:2:/p/./chap.tex', 'Content:', '!99', '{1', '[1,10:0,0:100,200,0', '(2,2:0,10:50,8,2', 'h2,2:0,10:50,8,2', 'x1,11:5,20', ']', '}1', '!280'].join('\n')
  assert.equal(comparableSynctex(normal), comparableSynctex(cached))
  assert.notEqual(comparableSynctex(normal), comparableSynctex(cached.replace('(2,2:', '(1,2:')), 'another file')
  assert.notEqual(comparableSynctex(normal), comparableSynctex(cached.replace('x1,11:5,20', 'x1,12:5,20')), 'another line')
})

test('comparableSynctex on a real SyncTeX file is stable and keeps records', () => {
  const s = fixtureText('normal.synctex')
  const c = comparableSynctex(s)
  assert.ok(!/^Input:/m.test(c) && !/^!\d+$/m.test(c))
  assert.ok(/^[[(vhxkg$]<\/.*main\.tex>,/m.test(c), 'records name the main file')
  assert.ok(!c.includes('<?'), 'every tag is known')
})

// ---- pdfProblems ----

test('pdfProblems: real pdfTeX PDFs (xref stream with object streams, and a plain xref table) are fine', async () => {
  assert.deepEqual(await pdfProblems(fixture('small.pdf'), inflate), [])
  assert.deepEqual(await pdfProblems(fixture('plain.pdf'), inflate), [])
})

/** The plain fixture with one byte-length-preserving change. */
function patched(find: RegExp, replace: (m: string) => string): Uint8Array {
  const s = fixtureText('plain.pdf')
  const m = s.match(find)
  assert.ok(m, `fixture has ${find}`)
  const r = replace(m[0])
  assert.equal(r.length, m[0].length)
  return bytes(s.replace(find, r))
}

test('pdfProblems: a reference to an object that does not exist', async () => {
  // the page gets an annotation reference past the last object (same length, so every offset stays right)
  const size = Number(fixtureText('plain.pdf').match(/\/Size (\d+)/)![1])
  const pdf = patched(/\/MediaBox \[[^\]]*\]/, m => `/Annots [${size + 1} 0 R]`.padEnd(m.length, ' '))
  const problems = await pdfProblems(pdf, inflate)
  assert.ok(problems.some(p => p.includes(`refers to missing object ${size + 1}`)), problems.join('; '))
})

test('pdfProblems: a reference to a free object (what a lost preamble \\pdfobj leaves)', async () => {
  // object 1 (the page's /Resources) marked free in the xref table
  const pdf = patched(/\nxref\n0 \d+\n\d{10} 65535 f \n\d{10} 00000 n \n/, m => m.replace(/ n \n$/, ' f \n'))
  const problems = await pdfProblems(pdf, inflate)
  assert.ok(problems.some(p => /refers to missing object 1$/.test(p)), problems.join('; '))
})

test('pdfProblems: an xref offset that does not point at its object', async () => {
  const pdf = patched(/\n(\d{10}) 00000 n \n(\d{10}) 00000 n /, m => {
    const [, a, b] = m.match(/\n(\d{10}) 00000 n \n(\d{10}) 00000 n /)!
    return `\n${String(Number(a) + 1).padStart(10, '0')} 00000 n \n${b} 00000 n `
  })
  const problems = await pdfProblems(pdf, inflate)
  assert.ok(problems.some(p => /xref points elsewhere/.test(p)), problems.join('; '))
})

test('pdfProblems: no startxref, or one that points at garbage', async () => {
  assert.deepEqual(await pdfProblems(bytes('%PDF-1.5\nnothing'), inflate), ['no startxref'])
  const s = fixtureText('small.pdf')
  const broken = s.replace(/startxref\s+(\d+)/, (m, n) => m.replace(n, String(Number(n) - 1)))
  assert.notDeepEqual(await pdfProblems(bytes(broken), inflate), [])
})

test('pdfProblems: "n 0 R" inside a string is not a reference', async () => {
  const s = fixtureText('plain.pdf')
  const pdf = s.replace(/\/Producer \(([^)]*)\)/, (m, p: string) => `/Producer (${'9999 0 R'.padEnd(p.length, ' ')})`)
  assert.notEqual(pdf, s)
  assert.deepEqual(await pdfProblems(bytes(pdf), inflate), [])
})

test('withoutStrings blanks literal and hex strings, keeps dictionaries', () => {
  assert.equal(withoutStrings('<< /Title (see 9 0 R) /P 3 0 R >>'), '<< /Title () /P 3 0 R >>')
  assert.equal(withoutStrings('<< /T (a (nested 1 0 R) \\) 2 0 R) /X 4 0 R >>'), '<< /T () /X 4 0 R >>', 'nested and escaped parentheses')
  assert.equal(withoutStrings('<< /ID [<ABCD> <1234>] /R 5 0 R >>'), '<< /ID [<> <>] /R 5 0 R >>')
  assert.equal(withoutStrings('<</A<</B 1 0 R>>>>'), '<</A<</B 1 0 R>>>>')
})

/** A one-object PDF: an object stream holding "7 0 << /Parent 99 0 R >>" (object 99 doesn't exist). */
function objStmPdf(filter: string): Uint8Array {
  const offsets = '7 0 '
  const body = `${offsets}<< /Parent 99 0 R >>`
  const head = '%PDF-1.5\n'
  const o1 = `1 0 obj\n<< /Type /ObjStm /N 1 /First ${offsets.length} /Length ${body.length}${filter} >>\nstream\n${body}\nendstream\nendobj\n`
  return bytes(`${head}${o1}xref\n0 2\n0000000000 65535 f \n${String(head.length).padStart(10, '0')} 00000 n \ntrailer\n<< /Size 2 >>\nstartxref\n${head.length + o1.length}\n%%EOF\n`)
}

test('pdfProblems: an object stream without /Filter is read raw; one it cannot decode is skipped', async () => {
  const raw = await pdfProblems(objStmPdf(''), inflate)
  assert.ok(raw.some(p => /object stream 1 refers to missing object 99/.test(p)), raw.join('; '))
  assert.deepEqual(await pdfProblems(objStmPdf(' /Filter /LZWDecode'), inflate), [])
})

test('setupLine is one line with the state file filled in', () => {
  const l = setupLine('/olr-fmt/x/state.tex')
  assert.ok(!l.includes('\n'))
  assert.ok(l.includes('\\openin15=/olr-fmt/x/state.tex'))
  assert.ok(!l.includes('OLRSTATEFILE'))
  assert.ok(!l.includes('OLR-'), 'markers only as OLR\\string-…, so the command-line echo never contains them')
})


test('PDF comparison ignores XMP metadata dates, but not dates in the text', () => {
  const pdf = (xmpDate: string, text: string) => new TextEncoder().encode(`%PDF-1.5\n<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta><dc:date><rdf:Seq><rdf:li>${xmpDate}</rdf:li></rdf:Seq></dc:date><xmp:CreateDate>${xmpDate}</xmp:CreateDate></x:xmpmeta><?xpacket end="w"?>\nBT (${text}) Tj ET\n`)
  assert.equal(comparablePdf(pdf('2026-12-01T22:55:50+01:00', 'a')), comparablePdf(pdf('2026-12-01T22:55:51+01:00', 'a')))
  const withId = (id: string) => new TextEncoder().encode(`<?xpacket begin=""?><xmpMM:InstanceID>uuid:${id}</xmpMM:InstanceID><?xpacket end="w"?>`)
  assert.equal(comparablePdf(withId('604e5ac8-8ab5-4ba0-8274-a5366662d754')), comparablePdf(withId('8face2b8-6ac9-4114-8c09-dfb4a8f9086f')))
  assert.notEqual(comparablePdf(pdf('2026-12-01T22:55:50+01:00', '2026-12-01T22:55:50')), comparablePdf(pdf('2026-12-01T22:55:50+01:00', '2026-12-01T22:55:51')))
})
