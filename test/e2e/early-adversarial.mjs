// End-to-end, adversarial: the early compile (settings.earlyCompile) and history-ot edits applied directly.
// Invariant: the PDF shown always matches the server's text at compile time; never stale, never the editor's
// unconfirmed text when it differs from the server's. As in test/e2e/early.mjs, every websocket frame a page sends
// is delayed (config/test.json earlyEditLatencyMs), so edits are still on their way when Recompile is clicked.
// A file data.tex is never \input; main.tex prints its MD5 (\pdfmdfivesum), so the PDF says exactly which text the
// engine had, compared with the editor's text once the server has it.
//  A. sharejs project: edit in an \input chapter; switch docs between typing and clicking; double click + Ctrl+Enter;
//     typing after the click; undo after the click; deleting text; multi-byte characters and a large paste;
//     "Recompile from scratch" after (and during) an early compile; editor text that differs from the server's
//     with nothing to send; another main document; another compiler; two tabs clicking at once; the early compile
//     while the fast preamble's background build is due
//  B. slow project: Stop right after the click, then a recompile; edits that don't reach the server before Overleaf
//     stops waiting for them (its pending-op limit)
//  C. history-ot project: multi-byte edits, deletes, a large paste, a collaborator's edits, tracked changes appearing
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ROOT, readJson } from '../../scripts/lib.mjs'
import { EXTENSION_DIR, launch } from '../lib/browser.mjs'
import { harness, preflight } from '../lib/harness.mjs'
import { OVERLEAF_URL, ensureAdmin, login, setProjectSettings, uploadProject } from './overleaf.mjs'

const h = harness('e2e-early-adversarial')
await preflight(OVERLEAF_URL)
const cfg = readJson('config/test.json')
const { earlyEditLatencyMs, spinCount, overleafPendingOpMaxWaitMs, earlyQuietMs, largePasteLines } = cfg
const page = readJson('config/overleaf.json')
const { preambleCacheIdleMs } = readJson('config/settings.defaults.json').engine
const results = []
let failures = 0
const check = async (name, ok, detail = '') => {
  results.push({ check: name, result: ok ? 'ok' : 'FAIL', detail: String(detail).slice(0, 300) })
  h.step(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${String(detail).slice(0, 300)}` : ''}`)
  if (!ok) { failures++; await h.saveArtifacts(`check failed: ${name}`) }
}
const md5 = s => createHash('md5').update(s, 'utf8').digest('hex').toUpperCase()

// ---- projects (written to a temp folder, uploaded) ----
const LINE = 'This paragraph comes from the main file.'
const CHAP = 'MARKER-SECOND-ORIGINAL.'
const DATA = 'data line one'
const ALT = 'ALTMAINFILE.'
const advFiles = {
  'main.tex': [
    '\\documentclass{article}',
    '\\begin{document}',
    LINE,
    '',
    '\\ifdefined\\pdfmdfivesum MDFIVE\\pdfmdfivesum file {data.tex}\\fi',
    '',
    '\\ifdefined\\XeTeXrevision ENGINEXETEX\\else ENGINEPDFTEX\\fi',
    '',
    '\\input{chapters/second}',
    '\\end{document}',
    '',
  ].join('\n'),
  'chapters/second.tex': `${CHAP}\n\nKEEPWORD TCDELWORD end.\n`,
  'data.tex': `${DATA}\n`,
  'alt.tex': `\\documentclass{article}\n\\begin{document}\n${ALT}\n\\end{document}\n`,
}
const tmp = mkdtempSync(join(tmpdir(), 'olr-e2e-early-adv-'))
const writeProject = (name, files) => {
  const dir = join(tmp, name)
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  return dir
}
const advDir = writeProject('adv', advFiles)
const slowDir = writeProject('slow', { 'main.tex': readFileSync(join(ROOT, 'test/e2e/projects/slow/main.tex'), 'utf8').replace('SPINCOUNT', String(spinCount)) })

// ---- page helpers ----
const COMPILE_LINE = /compiled .* locally|local compile failed|Compiled on the server|compile stopped/
const compiled = (logs, from) => h.waitFor('a compile result', () => logs.slice(from).find(l => COMPILE_LINE.test(l)))
const pdfText = p => p.evaluate(() => [...document.querySelectorAll('.pdfViewer .textLayer')].map(e => e.textContent).join(' '))
const pdfHas = (p, ...texts) => h.waitFor(`${texts.join(', ')} in the PDF`, async () => { const t = await pdfText(p); return texts.every(x => t.includes(x)) }, h.pdfTextMs).then(() => true, () => false)
const pdfMd5 = async p => (await pdfText(p)).match(/MDFIVE\s*([0-9A-F]{32})/)?.[1] ?? null
/** Waits for the PDF's MD5 of data.tex to be one of `want`; returns [ok, what it is]. */
const md5Is = async (p, want) => {
  const ok = await h.waitFor(`data.tex MD5 ${want.join(' or ')}`, async () => want.includes(await pdfMd5(p)), h.pdfTextMs).then(() => true, () => false)
  return [ok, await pdfMd5(p)]
}
const storeGet = (p, key) => p.evaluate(({ store, key }) => {
  let o = window
  for (const part of store.split('.')) o = o?.[part]
  return o?.get?.(key)
}, { store: page.store, key })
const editorText = p => p.evaluate(({ store, viewKey }) => {
  let o = window
  for (const part of store.split('.')) o = o?.[part]
  return o.get(viewKey)?.state?.doc?.toString?.() ?? null
}, { store: page.store, viewKey: page.editorViewKey })
const treeItem = (p, name) => p.locator('.file-tree [role=treeitem]', { hasText: name }).first()
/** Opens a doc from the file tree (expanding its folder if needed); waits until the editor shows it. */
async function openDoc(p, path, contains) {
  const parts = path.split('/')
  const name = parts.pop()
  if (parts.length && !(await treeItem(p, name).isVisible())) await treeItem(p, parts[parts.length - 1]).click()
  await treeItem(p, name).click()
  await h.waitFor(`${path} open in the editor`, async () => {
    const id = await storeGet(p, page.openDocKey)
    const text = await editorText(p)
    return id && text?.includes(contains) && (await p.locator('.cm-content .cm-line', { hasText: contains }).count())
  })
  return storeGet(p, page.openDocKey)
}
// each marker in a paragraph of its own: on one long line TeX would hyphenate them
const typeAtEnd = async (p, lineText, text) => {
  await p.locator('.cm-content .cm-line', { hasText: lineText }).first().click()
  await p.keyboard.press('End')
  await p.keyboard.press('Enter')
  await p.keyboard.press('Enter')
  await p.keyboard.type(text.trim())
}
const clickCompile = p => p.locator(page.compileButton).first().click()
const notCompiling = p => h.waitFor('Overleaf to stop compiling', async () => (await p.locator('button:has-text("Compiling")').count()) === 0)
/** Waits until Overleaf isn't compiling and no compile result was logged for earlyQuietMs. */
async function quiet(p, logs) {
  let n = logs.length
  let since = Date.now()
  await h.waitFor('compiles to settle', async () => {
    if (logs.length !== n) { if (logs.slice(n).some(l => COMPILE_LINE.test(l) || /compile clicked/.test(l))) since = Date.now(); n = logs.length }
    return Date.now() - since > earlyQuietMs && (await p.locator('button:has-text("Compiling")').count()) === 0
  })
}
/** Clicks Recompile, waits for the result; returns the line and what was logged meanwhile. */
async function compileNow(p, logs, how = clickCompile) {
  await notCompiling(p)
  const n = logs.length
  await how(p)
  const line = await compiled(logs, n)
  return { line, logs: logs.slice(n), early: /started on the click/.test(line), again: /wasn't reusable/.test(line) }
}
const menu = async (p, item) => {
  await p.locator('button[aria-label="Toggle compile options menu"]').click()
  await p.locator(`[role=menuitem]:has-text("${item}"), .dropdown-item:has-text("${item}")`).first().click()
}

// Delays every frame the page sends, keeping their order (window.__olrLatency, set by the test).
const instrument = () => {
  const send = WebSocket.prototype.send
  WebSocket.prototype.send = function (data) {
    const ms = window.__olrLatency ?? 0
    if (!ms) return send.call(this, data)
    setTimeout(() => { try { send.call(this, data) } catch { /* closed meanwhile */ } }, ms)
  }
}
const setLatency = (p, ms) => p.evaluate(ms => { window.__olrLatency = ms }, ms)

const { context, close } = await launch({ extensionDir: EXTENSION_DIR })
h.onCleanup(close)
context.setDefaultTimeout(h.stepMs)
const serverCompiles = []
context.on('request', r => { if (/\/project\/[^/]+\/compile(\?|$)/.test(r.url())) serverCompiles.push(r.url()) })
let sw

async function open(projectId, label, latency = earlyEditLatencyMs) {
  const p = await context.newPage()
  await p.addInitScript(instrument)
  const logs = h.track(label, p)
  await p.goto(`${OVERLEAF_URL}/project/${projectId}`)
  const first = await compiled(logs, 0)
  await check(`${label}: compile on load is local`, /locally: success/.test(first), first)
  await setLatency(p, latency)
  return { p, logs }
}

/** The server's text of a doc (document updater), or null if it doesn't answer with text. */
const serverText = (p, projectId, docId) => p.evaluate(async ({ projectId, docId }) => {
  const r = await fetch(`/Project/${projectId}/doc/${docId}/download`)
  return r.ok ? r.text() : null
}, { projectId, docId })

/** data.tex in the PDF matches the editor's text (the server's, once nothing is pending); also cross-checked with
 *  the server's own copy. `alt` are other acceptable texts (e.g. the text at the click). */
async function dataMatches(name, p, projectId, dataId, alt = []) {
  const text = await editorText(p)
  const server = await serverText(p, projectId, dataId)
  // with `alt` the editor may still hold typing the server doesn't have yet: no sanity check then
  if (server !== null && !alt.length) await check(`${name}: (sanity) editor and server agree on data.tex`, server === text, `editor ${text?.length} chars, server ${server.length} chars`)
  const [ok, got] = await md5Is(p, [md5(text), ...alt.map(md5)])
  await check(`${name}: the PDF has data.tex as the server has it`, ok, `PDF ${got}, server ${md5(text)} (${text.length} chars)${alt.length ? `, or ${alt.map(md5).join('/')}` : ''}`)
}

/** Opens a socket of our own in a page and applies a history-ot update to a doc, as a collaborator with track
 *  changes on would: `remove` characters from `at` (the first occurrence of a text, or the start) become a tracked
 *  delete, followed by `insert` as a tracked insert. (Data, not a function: Overleaf's CSP forbids eval.) */
const applyOt = (p, projectId, docName, edit) => p.evaluate(async ({ projectId, docName, edit }) => {
  const userId = document.querySelector('meta[name="ol-user_id"]').content
  const s = window.io.connect(location.origin, { 'force new connection': true, query: new URLSearchParams({ projectId }).toString(), reconnect: false })
  try {
    const { project } = await new Promise((resolve, reject) => { s.on('joinProjectResponse', resolve); setTimeout(() => reject(new Error('no joinProjectResponse')), 20000) })
    const find = f => f.docs.find(d => d.name === docName) ?? f.folders.map(find).find(Boolean)
    const doc = find(project.rootFolder[0])._id
    const joined = await new Promise(r => s.emit('joinDoc', doc, { encodeRanges: true, supportsHistoryOT: true }, (err, lines, version) => r({ err, lines, version })))
    if (joined.err) throw new Error(String(joined.err.message ?? joined.err))
    const text = joined.lines.content
    const ts = new Date().toISOString()
    const pos = edit.at ? text.indexOf(edit.at) : 0
    if (pos < 0) throw new Error(`${edit.at} not in ${docName}`)
    const ops = [{ textOperation: [...(pos ? [pos] : []), { r: edit.remove, tracking: { type: 'delete', userId, ts } }, { i: edit.insert, tracking: { type: 'insert', userId, ts } }, text.length - pos - edit.remove] }]
    const err = await new Promise(r => s.emit('applyOtUpdate', doc, { doc, op: ops, v: joined.version, meta: {} }, r))
    if (err) throw new Error(String(err.message ?? err))
    return joined.lines.content
  } finally { s.disconnect() }
}, { projectId, docName, edit })

try {
  const setup = await context.newPage()
  await ensureAdmin(setup)
  await login(setup)
  const advId = await uploadProject(setup, advDir, `e2e-early-adv-${Date.now()}`)
  const slowId = await uploadProject(setup, slowDir, `e2e-early-adv-slow-${Date.now()}`)
  const otId = await uploadProject(setup, advDir, `e2e-early-adv-ot-${Date.now()}`)
  sw = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker')
  await sw.evaluate(() => chrome.storage.local.set({ settings: { earlyCompile: true } }))

  // ---------------- A. sharejs ----------------
  const { p, logs } = await open(advId, 'a')
  const mainId = await storeGet(p, page.openDocKey)

  h.step('A1. edit in an \\input chapter, then click')
  await openDoc(p, 'chapters/second.tex', CHAP)
  await typeAtEnd(p, CHAP, ' CHAPEDITONE.')
  let r = await compileNow(p, logs)
  await check('A1: compiled locally with the early compile', /locally: success/.test(r.line) && r.early, r.line)
  await check('A1: the PDF has the chapter edit', await pdfHas(p, 'CHAPEDITONE'))

  h.step('A2. type in the chapter, switch to main.tex, click')
  await typeAtEnd(p, CHAP, ' SWITCHEDITONE.')
  await openDoc(p, 'main.tex', LINE)
  r = await compileNow(p, logs)
  await check('A2: compiled locally', /locally: success/.test(r.line), r.line)
  await check('A2: the PDF has the edit made in the doc left before clicking', await pdfHas(p, 'SWITCHEDITONE'))

  h.step('A3. type in main.tex, switch to the chapter, click')
  await typeAtEnd(p, LINE, ' SWITCHEDITTWO.')
  await openDoc(p, 'chapters/second.tex', CHAP)
  r = await compileNow(p, logs)
  await check('A3: compiled locally', /locally: success/.test(r.line), r.line)
  await check('A3: the PDF has the edit', await pdfHas(p, 'SWITCHEDITTWO'))
  await openDoc(p, 'main.tex', LINE)

  h.step('A4. double click + Ctrl+Enter right after an edit')
  await typeAtEnd(p, LINE, ' DOUBLEEDIT.')
  await notCompiling(p)
  let n = logs.length
  await p.locator(page.compileButton).first().dblclick()
  await p.locator('.cm-content').first().focus()
  await p.keyboard.press('Control+Enter')
  await compiled(logs, n)
  await quiet(p, logs)
  let lines = logs.slice(n).filter(l => COMPILE_LINE.test(l))
  await check('A4: every compile local and successful', lines.length > 0 && lines.every(l => /locally: success/.test(l)), lines.join(' | '))
  await check('A4: at most one early compile', logs.slice(n).filter(l => /compile clicked/.test(l)).length <= 1, logs.slice(n).filter(l => /compile clicked|early compile/.test(l)).join(' | '))
  await check('A4: the PDF has the edit', await pdfHas(p, 'DOUBLEEDIT'))

  h.step('A5. typing in data.tex right after the click')
  const dataId = await openDoc(p, 'data.tex', DATA)
  await typeAtEnd(p, DATA, ' BEFORECLICK.')
  await notCompiling(p)
  n = logs.length
  await clickCompile(p)
  const atClick = await editorText(p)
  await p.locator('.cm-content .cm-line', { hasText: 'BEFORECLICK' }).first().click()
  await p.keyboard.press('End')
  await p.keyboard.type(' AFTERCLICK.')
  r = { line: await compiled(logs, n) }
  await check('A5: compiled locally', /locally: success/.test(r.line), r.line)
  // the server had either the text at the click or (Overleaf waits for all pending edits) the text after typing
  await dataMatches('A5', p, advId, dataId, [atClick])
  await quiet(p, logs)
  await compileNow(p, logs)
  await dataMatches('A5 (recompile)', p, advId, dataId)

  h.step('A6. undo right after the click')
  await typeAtEnd(p, DATA, ' KEEPUNDO.')
  await p.waitForTimeout(earlyQuietMs) // a separate undo step
  await typeAtEnd(p, 'KEEPUNDO', ' UNDOME.')
  await notCompiling(p)
  n = logs.length
  await clickCompile(p)
  const beforeUndo = await editorText(p)
  await p.locator('.cm-content .cm-line', { hasText: 'KEEPUNDO' }).first().click()
  await p.keyboard.press('Control+z')
  r = { line: await compiled(logs, n) }
  const afterUndo = await editorText(p)
  await check('A6: the undo removed the marker', !afterUndo.includes('UNDOME') && afterUndo.includes('KEEPUNDO'), afterUndo.slice(-80))
  await check('A6: compiled locally', /locally: success/.test(r.line), r.line)
  await dataMatches('A6', p, advId, dataId, [beforeUndo])
  await quiet(p, logs)
  await compileNow(p, logs)
  await dataMatches('A6 (recompile)', p, advId, dataId)

  h.step('A7. deleting text, multi-byte characters, a large paste')
  await p.locator('.cm-content .cm-line', { hasText: 'KEEPUNDO' }).first().click()
  await p.keyboard.press('End')
  await p.keyboard.press('Shift+Home')
  await p.keyboard.press('Backspace')
  r = await compileNow(p, logs)
  await check('A7 delete: compiled locally', /locally: success/.test(r.line), r.line)
  await dataMatches('A7 delete', p, advId, dataId)
  await typeAtEnd(p, DATA, ' Umlaute äöüß ÄÖÜ, 漢字, emoji 😀🎉👩‍👩‍👧, combining é.')
  r = await compileNow(p, logs)
  await dataMatches('A7 multi-byte', p, advId, dataId)
  await p.locator('.cm-content .cm-line', { hasText: 'emoji' }).first().click()
  await p.keyboard.press('End')
  for (let i = 0; i < 6; i++) await p.keyboard.press('Backspace') // through the emoji (surrogate pairs, ZWJ)
  r = await compileNow(p, logs)
  await dataMatches('A7 multi-byte delete', p, advId, dataId)
  await p.locator('.cm-content .cm-line', { hasText: DATA }).first().click()
  await p.keyboard.press('End')
  await p.keyboard.insertText('\n' + Array.from({ length: largePasteLines }, (_, i) => `PASTE${i} ünïcödé 😀 line of pasted text`).join('\n'))
  r = await compileNow(p, logs)
  await check('A7 paste: compiled locally', /locally: success/.test(r.line), r.line)
  await dataMatches('A7 large paste', p, advId, dataId)
  await p.locator('.cm-content').first().click() // the focus is on the Recompile button
  await p.keyboard.press('Control+a')
  await p.keyboard.press('Backspace')
  await p.keyboard.type(DATA)
  r = await compileNow(p, logs)
  await dataMatches('A7 delete everything', p, advId, dataId)
  await check('A7 delete everything: only the retyped line is left', (await editorText(p)) === DATA)
  await openDoc(p, 'main.tex', LINE)

  h.step('A8. "Recompile from scratch" after an early compile, and while one runs')
  await typeAtEnd(p, LINE, ' SCRATCHONE.')
  r = await compileNow(p, logs)
  await check('A8: early compile', r.early && /locally: success/.test(r.line), r.line)
  await pdfHas(p, 'SCRATCHONE')
  await typeAtEnd(p, LINE, ' SCRATCHTWO.')
  r = await compileNow(p, logs, p => menu(p, 'Recompile from scratch'))
  await check('A8: from scratch after it: local', /locally: success/.test(r.line), r.line)
  await check('A8: from scratch after it: the PDF has the edit', await pdfHas(p, 'SCRATCHONE', 'SCRATCHTWO'))
  await typeAtEnd(p, LINE, ' SCRATCHTHREE.')
  await notCompiling(p)
  n = logs.length
  await clickCompile(p)
  await h.waitFor('the early compile to start', () => logs.slice(n).some(l => /compile clicked/.test(l))).catch(() => undefined)
  await notCompiling(p)
  await typeAtEnd(p, LINE, ' SCRATCHFOUR.')
  const m = logs.length
  await menu(p, 'Recompile from scratch')
  await compiled(logs, m)
  await quiet(p, logs)
  lines = logs.slice(n).filter(l => COMPILE_LINE.test(l))
  await check('A8: click, then from scratch: all local', lines.every(l => /locally: success/.test(l)), lines.join(' | '))
  await check('A8: click, then from scratch: the PDF has both edits', await pdfHas(p, 'SCRATCHTHREE', 'SCRATCHFOUR'))

  h.step('A9. the editor shows text the server doesn\'t have, and there is nothing to send (no edit)')
  await quiet(p, logs)
  await p.evaluate(({ store, viewKey }) => {
    let o = window
    for (const part of store.split('.')) o = o[part]
    const get = o.get.bind(o)
    window.__olrRestore = () => { o.get = get }
    o.get = key => {
      const v = get(key)
      if (key !== viewKey || !v) return v
      return { state: { doc: { toString: () => v.state.doc.toString().replace('\\end{document}', 'FAKENOEDIT\n\n\\end{document}') } } }
    }
  }, { store: page.store, viewKey: page.editorViewKey })
  r = await compileNow(p, logs)
  await p.evaluate(() => window.__olrRestore())
  await check('A9: the early compile ran on the editor\'s text', r.logs.some(l => /compile clicked/.test(l)), r.logs.filter(l => /localeaf/.test(l)).join(' | '))
  await check('A9: compiled locally', /locally: success/.test(r.line), r.line)
  await pdfHas(p, 'SCRATCHFOUR')
  await check('A9: the PDF doesn\'t have the editor-only text', !(await pdfText(p)).includes('FAKENOEDIT'), r.line)
  r = await compileNow(p, logs)
  await pdfHas(p, 'SCRATCHFOUR')
  await check('A9: nor does a recompile (no edit since)', !(await pdfText(p)).includes('FAKENOEDIT'), r.line)
  await typeAtEnd(p, LINE, ' AFTERFAKE.')
  r = await compileNow(p, logs)
  await check('A9: an edit afterwards: the PDF has it, not the editor-only text', await pdfHas(p, 'AFTERFAKE') && !(await pdfText(p)).includes('FAKENOEDIT'), r.line)

  h.step('A10. another main document, then edit + click')
  // Overleaf compiles the open doc instead when it has a \documentclass (use-root-doc.ts), so the edit goes into
  // alt.tex, the new main document
  const altId = await openDoc(p, 'alt.tex', ALT)
  await check('A10: main document changed', (await setProjectSettings(p, advId, { rootDocId: altId })) < 300)
  await p.waitForTimeout(earlyQuietMs) // the editor hears of it over the socket
  await typeAtEnd(p, ALT, ' MAINCHANGED.')
  r = await compileNow(p, logs)
  await check('A10: compiled locally', /locally: success/.test(r.line), r.line)
  await check('A10: the PDF is the new main document', await pdfHas(p, ALT, 'MAINCHANGED') && !(await pdfText(p)).includes(LINE), r.line)
  await check('A10: main document back', (await setProjectSettings(p, advId, { rootDocId: mainId })) < 300)
  await openDoc(p, 'main.tex', LINE)
  await p.waitForTimeout(earlyQuietMs)
  await typeAtEnd(p, LINE, ' MAINBACK.')
  r = await compileNow(p, logs)
  await check('A10: back: the PDF is main.tex with the edit', await pdfHas(p, 'MAINBACK'), r.line)

  h.step('A11. another compiler, then edit + click')
  await check('A11: compiler set to xelatex', (await setProjectSettings(p, advId, { compiler: 'xelatex' })) < 300)
  await p.waitForTimeout(earlyQuietMs)
  await typeAtEnd(p, LINE, ' XETEXEDIT.')
  r = await compileNow(p, logs)
  await check('A11: compiled locally', /locally: success/.test(r.line), r.line)
  await check('A11: the PDF comes from XeTeX and has the edit', await pdfHas(p, 'ENGINEXETEX', 'XETEXEDIT'), r.line)
  await check('A11: compiler back to pdflatex', (await setProjectSettings(p, advId, { compiler: 'pdflatex' })) < 300)
  await p.waitForTimeout(earlyQuietMs)
  await typeAtEnd(p, LINE, ' PDFTEXEDIT.')
  r = await compileNow(p, logs)
  await check('A11: back: the PDF comes from pdfTeX and has the edit', await pdfHas(p, 'ENGINEPDFTEX', 'PDFTEXEDIT'), r.line)

  h.step('A12. two tabs of the project, both edit and click at once')
  const b = await open(advId, 'b')
  await typeAtEnd(p, LINE, ' TABAEDIT.')
  await b.p.locator('.cm-content .cm-line', { hasText: 'ENGINEXETEX' }).first().click()
  await b.p.keyboard.press('End')
  await b.p.keyboard.press('Enter')
  await b.p.keyboard.press('Enter')
  await b.p.keyboard.type('TABBEDIT.')
  await notCompiling(p)
  await notCompiling(b.p)
  const na = logs.length
  const nb = b.logs.length
  await Promise.all([clickCompile(p), clickCompile(b.p)])
  const [la, lb] = await Promise.all([compiled(logs, na), compiled(b.logs, nb)])
  await check('A12: tab a: compiled locally', /locally: success/.test(la), la)
  await check('A12: tab b: compiled locally', /locally: success/.test(lb), lb)
  await check('A12: tab a: the PDF has its edit', await pdfHas(p, 'TABAEDIT'))
  await check('A12: tab b: the PDF has its edit', await pdfHas(b.p, 'TABBEDIT'))
  await quiet(p, logs)
  await quiet(b.p, b.logs)
  await Promise.all([compileNow(p, logs), compileNow(b.p, b.logs)])
  await check('A12: tab a: a recompile has both edits', await pdfHas(p, 'TABAEDIT', 'TABBEDIT'))
  await check('A12: tab b: a recompile has both edits', await pdfHas(b.p, 'TABAEDIT', 'TABBEDIT'))
  await b.p.close()

  h.step('A13. the early compile while the fast preamble\'s background build is due')
  await p.locator('.cm-content .cm-line', { hasText: '\\documentclass' }).first().click()
  await p.keyboard.press('End')
  await p.keyboard.press('Enter')
  await p.keyboard.type('\\usepackage{amsmath}')
  r = await compileNow(p, logs)
  await check('A13: preamble changed: compiled locally', /locally: success/.test(r.line), r.line)
  for (const [i, f] of [0.5, 1, 1.5, 3].entries()) {
    await quiet(p, logs)
    await p.waitForTimeout(Math.max(0, preambleCacheIdleMs * f - earlyQuietMs))
    await typeAtEnd(p, LINE, ` PREAMBLEEDIT${i}X.`)
    r = await compileNow(p, logs)
    await check(`A13 (${f} × the idle time): compiled locally`, /locally: success/.test(r.line), r.line)
    await check(`A13 (${f} × the idle time): the PDF has the edit`, await pdfHas(p, `PREAMBLEEDIT${i}X`), r.line)
  }
  await openDoc(p, 'data.tex', DATA)
  await dataMatches('A (end)', p, advId, dataId)
  await p.close()

  // ---------------- B. slow project ----------------
  h.step('B1. Stop right after the click (slow document), then recompile')
  const s = await open(slowId, 's')
  await typeAtEnd(s.p, 'SLOWDONE', ' STOPEDITONE.')
  await notCompiling(s.p)
  n = s.logs.length
  await clickCompile(s.p)
  await h.waitFor('the early compile to start', () => s.logs.slice(n).some(l => /compile clicked/.test(l)))
  await menu(s.p, 'Stop compilation')
  await check('B1: the stop reached the early compile', await h.waitFor('the stop', () => s.logs.slice(n).some(l => /stop requested/.test(l))).then(() => true, () => false), s.logs.slice(n).filter(l => /localeaf/.test(l)).join(' | '))
  await quiet(s.p, s.logs)
  lines = s.logs.slice(n).filter(l => COMPILE_LINE.test(l))
  await check('B1: nothing went to the server', lines.every(l => /locally|compile stopped/.test(l)), lines.join(' | '))
  await typeAtEnd(s.p, 'STOPEDITONE', ' STOPEDITTWO.')
  r = await compileNow(s.p, s.logs)
  await check('B1: the recompile after the stop is local', /locally: success/.test(r.line), r.line)
  await check('B1: its PDF has both edits', await pdfHas(s.p, 'SLOWDONE', 'STOPEDITONE', 'STOPEDITTWO'), r.line)

  h.step('B2. Stop while the early compile runs and Overleaf\'s request is waiting behind it')
  await typeAtEnd(s.p, 'STOPEDITTWO', ' STOPEDITTHREE.')
  await notCompiling(s.p)
  n = s.logs.length
  await clickCompile(s.p)
  await h.waitFor('Overleaf\'s request', () => s.logs.slice(n).some(l => /waiting for your latest edits/.test(l)))
  await menu(s.p, 'Stop compilation')
  r = { line: await compiled(s.logs, n) }
  await check('B2: the compile was stopped', /compile stopped/.test(r.line), r.line)
  await quiet(s.p, s.logs)
  r = await compileNow(s.p, s.logs)
  await check('B2: the recompile has the edit', /locally: success/.test(r.line) && await pdfHas(s.p, 'STOPEDITTHREE'), r.line)

  h.step('B3. an edit that doesn\'t reach the server before Overleaf stops waiting for it')
  await quiet(s.p, s.logs)
  const serverBefore = await pdfText(s.p)
  await setLatency(s.p, overleafPendingOpMaxWaitMs + earlyEditLatencyMs)
  await typeAtEnd(s.p, 'STOPEDITTHREE', ' STALLEDIT.')
  n = s.logs.length
  await clickCompile(s.p)
  r = { line: await compiled(s.logs, n) }
  await check('B3: compiled locally', /locally: success/.test(r.line), r.line)
  // Overleaf asks without the edit; the compile waits for the (slow) early compile, by when the server may have
  // the edit: either is the server's text at compile time, never text the server doesn't have
  const b3 = await pdfText(s.p)
  await check('B3: the PDF is the server\'s text (with or without the edit that was on its way)', b3.includes('STOPEDITTHREE') && serverBefore.includes('STOPEDITTHREE'), r.line)
  await setLatency(s.p, earlyEditLatencyMs)
  await quiet(s.p, s.logs)
  r = await compileNow(s.p, s.logs)
  await check('B3: once it arrived, a recompile has it', await pdfHas(s.p, 'STALLEDIT'), r.line)
  await s.p.close()

  // ---------------- C. history-ot ----------------
  // No emoji or other characters outside the BMP here: Overleaf CE's own history-ot editor breaks on them (with or
  // without LocaLeaf: "The operation's base length must be equal to the string's length", the text is cut off).
  h.step('C. history-ot project')
  const migrated = execFileSync(join(ROOT, 'test/e2e/migrate-history-ot.sh'), [otId], { encoding: 'utf8', timeout: h.stepMs, stdio: ['ignore', 'pipe', 'ignore'] })
  await check('C: project migrated', /"otMigrationStage":1/.test(migrated), migrated.trim().split('\n').pop())
  const ot = await open(otId, 'ot')
  const types = await ot.p.evaluate(() => window.__localeaf.docTypes())
  await check('C: docs are history-ot', Object.values(types).length > 0 && Object.values(types).every(t => t === 'history-ot'), JSON.stringify(types))
  const refetches = from => ot.logs.slice(from).filter(l => /fetching it again|rejoining|mirror behind/.test(l))
  const otData = await openDoc(ot.p, 'data.tex', DATA)
  let from = ot.logs.length
  await typeAtEnd(ot.p, DATA, ' Umlaute äöüß ÄÖÜ, 漢字, emoji, combining é.')
  r = await compileNow(ot.p, ot.logs)
  await check('C1 multi-byte: compiled locally', /locally: success/.test(r.line), r.line)
  await dataMatches('C1 multi-byte', ot.p, otId, otData)
  await ot.p.locator('.cm-content .cm-line', { hasText: 'emoji' }).first().click()
  await ot.p.keyboard.press('End')
  for (let i = 0; i < 6; i++) await ot.p.keyboard.press('Backspace')
  for (let i = 0; i < 3; i++) await ot.p.keyboard.press('ArrowLeft')
  for (let i = 0; i < 2; i++) await ot.p.keyboard.press('Delete')
  r = await compileNow(ot.p, ot.logs)
  await dataMatches('C2 deletes through multi-byte characters', ot.p, otId, otData)
  await ot.p.locator('.cm-content .cm-line', { hasText: DATA }).first().click()
  await ot.p.keyboard.press('End')
  await ot.p.keyboard.insertText('\n' + Array.from({ length: largePasteLines }, (_, i) => `PASTE${i} ünïcödé line of pasted text`).join('\n'))
  r = await compileNow(ot.p, ot.logs)
  await check('C3 large paste: compiled locally', /locally: success/.test(r.line), r.line)
  await dataMatches('C3 large paste', ot.p, otId, otData)
  // type after the click (the early compile has the text at the click)
  await ot.p.keyboard.press('Control+End') // the pasted lines further up aren't all rendered
  await ot.p.keyboard.press('Enter')
  await ot.p.keyboard.press('Enter')
  await ot.p.keyboard.type('OTBEFORECLICK.')
  await notCompiling(ot.p)
  n = ot.logs.length
  await clickCompile(ot.p)
  const otAtClick = await editorText(ot.p)
  await ot.p.keyboard.type(' OTAFTERCLICK ö.')
  await compiled(ot.logs, n)
  await dataMatches('C4 typing after the click', ot.p, otId, otData, [otAtClick])
  await quiet(ot.p, ot.logs)
  await compileNow(ot.p, ot.logs)
  await dataMatches('C4 (recompile)', ot.p, otId, otData)
  await ot.p.locator('.cm-content').first().click() // the focus is on the Recompile button
  await ot.p.keyboard.press('Control+a')
  await ot.p.keyboard.press('Backspace')
  await ot.p.keyboard.type(`${DATA} ß`)
  r = await compileNow(ot.p, ot.logs)
  await dataMatches('C5 delete everything', ot.p, otId, otData)
  await check('C5 delete everything: only the retyped line is left', (await editorText(ot.p)) === `${DATA} ß`)
  await check('C1–C5: the mirror applied the edits without fetching docs again', refetches(from).length === 0, refetches(from).join(' | '))

  h.step('C6. a collaborator (close to the server) edits data.tex while this tab is idle')
  const oc = await open(otId, 'otcollab', 0)
  await openDoc(oc.p, 'data.tex', DATA)
  await typeAtEnd(oc.p, DATA, ' COLLAB äö 漢.')
  await oc.p.keyboard.press('ArrowLeft')
  await oc.p.keyboard.press('ArrowLeft')
  await oc.p.keyboard.press('Backspace')
  await h.waitFor('the collaborator\'s edit in this tab', async () => (await editorText(ot.p))?.includes('COLLAB'))
  await h.waitFor('the collaborator\'s edit to be saved', async () => (await serverText(oc.p, otId, otData)) === (await editorText(oc.p)))
  r = await compileNow(ot.p, ot.logs)
  await dataMatches('C6 a collaborator\'s edits', ot.p, otId, otData)

  h.step('C7. tracked changes appear in history-ot docs, then plain edits')
  from = ot.logs.length
  await applyOt(oc.p, otId, 'second.tex', { at: 'TCDELWORD', remove: 'TCDELWORD'.length, insert: ' TCINSWORD ' })
  await openDoc(ot.p, 'chapters/second.tex', CHAP)
  await h.waitFor('the tracked change in the editor', async () => (await editorText(ot.p))?.includes('TCINSWORD'))
  r = await compileNow(ot.p, ot.logs)
  await check('C7: compiled locally', /locally: success/.test(r.line), r.line)
  await check('C7: the PDF has the tracked insert, not the tracked delete', await pdfHas(ot.p, 'TCINSWORD', 'KEEPWORD') && !(await pdfText(ot.p)).includes('TCDELWORD'), r.line)
  await typeAtEnd(ot.p, CHAP, ' AFTERTRACKONE.')
  await ot.p.locator('.cm-content .cm-line', { hasText: 'KEEPWORD' }).first().click()
  await ot.p.keyboard.press('Home')
  await ot.p.keyboard.type('BEFOREKEEP ')
  r = await compileNow(ot.p, ot.logs)
  await check('C7: plain edits after the tracked change: in the PDF', await pdfHas(ot.p, 'AFTERTRACKONE', 'BEFOREKEEP', 'TCINSWORD') && !(await pdfText(ot.p)).includes('TCDELWORD'), r.line)
  r = await compileNow(ot.p, ot.logs)
  await check('C7: a recompile without edits: still without the tracked delete', await pdfHas(ot.p, 'AFTERTRACKONE', 'BEFOREKEEP') && !(await pdfText(ot.p)).includes('TCDELWORD'), r.line)
  // a tracked change in data.tex (not open here), then plain edits there by this tab
  await applyOt(oc.p, otId, 'data.tex', { remove: 4, insert: 'TRACKEDINS ' })
  await openDoc(ot.p, 'data.tex', 'TRACKEDINS')
  await typeAtEnd(ot.p, 'TRACKEDINS', ' PLAIN ü.')
  r = await compileNow(ot.p, ot.logs)
  await dataMatches('C7 tracked change, then plain edits in data.tex', ot.p, otId, otData)
  await typeAtEnd(ot.p, 'PLAIN', ' MORE ä.')
  r = await compileNow(ot.p, ot.logs)
  await dataMatches('C7 more plain edits', ot.p, otId, otData)
  await oc.p.close()
  await ot.p.close()
  await check('no compile went to the server', serverCompiles.length === 0, serverCompiles.join(' '))
} catch (e) {
  await check('test ran to the end', false, String(e?.stack ?? e).slice(0, 800))
} finally {
  await sw?.evaluate(() => chrome.storage.local.remove('settings')).catch(() => undefined)
  await close()
  rmSync(tmp, { recursive: true, force: true })
  h.done()
}
console.table(results)
process.exit(failures ? 1 : 0)
