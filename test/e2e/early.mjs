// End-to-end: the early compile (settings.earlyCompile). A click on Recompile compiles the editor's text before the
// server confirmed the edits; the result is used only if the server's text is the same.
// Every websocket frame the page sends is delayed by config/test.json earlyEditLatencyMs, like a distant server.
//  1. an edit + click: the early compile is used, the PDF shows the edit, and it's faster than with the setting off
//  2. the editor's text differs from what the server gets (faked): compiled again, the PDF shows the server's text
//  3. a collaborator types while the click's edit is still on its way: the PDF has both edits
//  4. the same on a history-ot project, whose edits the mirror applies without fetching the doc again
//  5. Overleaf's Auto compile on, no click: the compile starts after settings.autoCompileAfterMs, sooner than
//     Overleaf's own wait, and Overleaf's own auto compile afterwards gets the cached result
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { ROOT, readJson } from '../../scripts/lib.mjs'
import { EXTENSION_DIR, launch } from '../lib/browser.mjs'
import { harness, preflight } from '../lib/harness.mjs'
import { OVERLEAF_URL, ensureAdmin, login, uploadProject } from './overleaf.mjs'

const h = harness('e2e-early')
await preflight(OVERLEAF_URL)
const { earlyEditLatencyMs, earlyRuns, earlyQuietMs } = readJson('config/test.json')
const page = readJson('config/overleaf.json')
const results = []
let failures = 0
const check = async (name, ok, detail = '') => {
  results.push({ check: name, result: ok ? 'ok' : 'FAIL', detail })
  h.step(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${String(detail).slice(0, 200)}` : ''}`)
  if (!ok) { failures++; await h.saveArtifacts(`check failed: ${name}`) }
}
const compiled = (logs, from) => h.waitFor('a compile result', () => logs.slice(from).find(l => /compiled .* locally|local compile failed|Compiled on the server/.test(l)))
const pdfText = p => p.evaluate(() => [...document.querySelectorAll('.pdfViewer .textLayer')].map(e => e.textContent).join(' '))
const pdfHas = (p, ...texts) => h.waitFor(`${texts.join(', ')} in the PDF`, async () => { const t = await pdfText(p); return texts.every(x => t.includes(x)) }, h.pdfTextMs).then(() => true, () => false)
// each marker in a paragraph of its own: on one long line TeX would hyphenate them
const typeAtEnd = async (p, lineText, text) => {
  await p.locator('.cm-content .cm-line', { hasText: lineText }).first().click()
  await p.keyboard.press('End')
  await p.keyboard.press('Enter')
  await p.keyboard.press('Enter')
  await p.keyboard.type(text.trim())
}
const median = a => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]
const LINE = 'This paragraph comes from the main file.'

// Delays every frame the page sends (both the editor's socket and LocaLeaf's), keeping their order; on once
// window.__olrLatency is set. Also times click → compile response → PDF shown.
const instrument = (latency) => {
  const send = WebSocket.prototype.send
  WebSocket.prototype.send = function (data) {
    const ms = window.__olrLatency ?? 0
    if (!ms) return send.call(this, data)
    setTimeout(() => { try { send.call(this, data) } catch { /* closed meanwhile */ } }, ms)
  }
  window.__olrSetLatency = () => { window.__olrLatency = latency }
  window.__olrTimes = {}
  const wrap = () => {
    const f = window.fetch
    window.fetch = async function (input, init) {
      const c = /\/compile(\?|$)/.test(String(input instanceof Request ? input.url : input))
      if (c) window.__olrTimes.request = performance.now()
      const r = await f.call(this, input, init)
      if (c) window.__olrTimes.response = performance.now()
      return r
    }
  }
  document.addEventListener('DOMContentLoaded', () => setTimeout(wrap, 0))
}

const { context, close } = await launch({ extensionDir: EXTENSION_DIR })
h.onCleanup(close)
context.setDefaultTimeout(h.stepMs)
const serverCompiles = []
context.on('request', r => { if (/\/project\/[^/]+\/compile(\?|$)/.test(r.url())) serverCompiles.push(r.url()) })
const setSettings = s => sw.evaluate(v => chrome.storage.local.set({ settings: v }), s)
let sw

/** Types, clicks Recompile; returns the log line, click → response ms, and whether the early compile was used. */
async function editAndCompile(p, logs, text) {
  await typeAtEnd(p, LINE, text)
  const n = logs.length
  await p.evaluate(() => { window.__olrTimes = {} })
  const t = await p.evaluate(() => performance.now())
  await p.locator(page.compileButton).first().click()
  const line = await compiled(logs, n)
  await h.waitFor('the compile response', () => p.evaluate(() => window.__olrTimes.response))
  const ms = (await p.evaluate(() => window.__olrTimes.response)) - t
  return { line, ms, early: /started on the click/.test(line), again: /wasn't reusable/.test(line), logs: logs.slice(n) }
}

async function open(projectId, label, latency = true, autoCompile = false) {
  const p = await context.newPage()
  await p.addInitScript(instrument, earlyEditLatencyMs)
  if (autoCompile) await p.addInitScript(key => localStorage.setItem(key, 'true'), page.autoCompileKey + projectId)
  const logs = h.track(label, p)
  await p.goto(`${OVERLEAF_URL}/project/${projectId}`)
  const first = await compiled(logs, 0)
  await check(`${label}: compile on load is local`, /locally: success/.test(first), first)
  if (latency) await p.evaluate(() => window.__olrSetLatency())
  return { p, logs }
}

try {
  const setup = await context.newPage()
  await ensureAdmin(setup)
  await login(setup)
  const projectId = await uploadProject(setup, join(ROOT, 'test/e2e/projects/basic'), `e2e-early-${Date.now()}`)
  const otId = await uploadProject(setup, join(ROOT, 'test/e2e/projects/basic'), `e2e-early-ot-${Date.now()}`)
  await setup.close()
  sw = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker')

  h.step(`1. edit + click, ${earlyEditLatencyMs} ms latency to the server`)
  const { p, logs } = await open(projectId, 'tab1')
  const on = [], off = []
  let i = 0
  for (let r = 0; r < earlyRuns; r++) {
    await setSettings({ earlyCompile: true })
    const a = await editAndCompile(p, logs, ` EARLYON${i}.`)
    await check(`early compile used (run ${r + 1})`, a.early && /locally: success/.test(a.line), a.line)
    await check(`its PDF has the edit (run ${r + 1})`, await pdfHas(p, `EARLYON${i}`))
    on.push(a.ms)
    i++
    await setSettings({ earlyCompile: false })
    const b = await editAndCompile(p, logs, ` EARLYOFF${i}.`)
    await check(`setting off: no early compile (run ${r + 1})`, !b.early && !b.logs.some(l => /compile clicked/.test(l)) && /locally: success/.test(b.line), b.line)
    await check(`setting off: PDF has the edit (run ${r + 1})`, await pdfHas(p, `EARLYOFF${i}`))
    off.push(b.ms)
    i++
  }
  await check('the early compile is faster (median click → response)', median(on) < median(off), `on ${on.map(Math.round).join('/')} ms, off ${off.map(Math.round).join('/')} ms`)
  await setSettings({ earlyCompile: true })

  h.step('2. the editor shows other text than the server gets')
  await p.evaluate(({ store, viewKey }) => {
    let o = window
    for (const part of store.split('.')) o = o[part]
    const get = o.get.bind(o)
    o.get = key => {
      const v = get(key)
      if (key !== viewKey || !v) return v
      window.__olrFaked = true
      return { state: { doc: { toString: () => v.state.doc.toString().replace('\\end{document}', 'FAKEEARLY\\typeout{FAKEEARLY}\n\\end{document}') } } }
    }
  }, { store: page.store, viewKey: page.editorViewKey })
  const c = await editAndCompile(p, logs, ' REALTEXT.')
  await check('the early compile ran on the faked text', await p.evaluate(() => window.__olrFaked === true) && c.logs.some(l => /compile clicked/.test(l)), c.logs.join(' | '))
  await check('it was not used: compiled again', c.again && /locally: success/.test(c.line), c.line)
  await check('the PDF shows the server\'s text', await pdfHas(p, 'REALTEXT') && !(await pdfText(p)).includes('FAKEEARLY'))
  // no edit at all: Overleaf asks at once, while the early compile of the faked text may still run (as when a
  // doc is opening and the editor still shows the previous one)
  for (let r = 0; r < 2; r++) {
    const n = logs.length
    await p.locator(page.compileButton).first().click()
    const line = await compiled(logs, n)
    await check(`no edit (click ${r + 1}): an early compile ran`, logs.slice(n).some(l => /compile clicked/.test(l)), logs.slice(n).join(' | '))
    // the log of the compile Overleaf got (the PDF on screen may still be the previous one)
    const answered = await p.evaluate(() => window.__localeaf.lastCompile()?.log ?? '')
    await check(`no edit (click ${r + 1}): Overleaf gets the server's text, not the editor's`, /locally: success/.test(line) && answered.length > 0 && !answered.includes('FAKEEARLY'), line)
  }
  await p.close()

  h.step('3. a collaborator types while the edit is on its way')
  const one = await open(projectId, 'mine')
  const two = await open(projectId, 'collab', false) // a collaborator close to the server
  await typeAtEnd(one.p, LINE, ' MINETEXT.')
  const n = one.logs.length
  await one.p.locator(page.compileButton).first().click() // its edit now waits earlyEditLatencyMs to go out
  await typeAtEnd(two.p, LINE, ' COLLABTEXT.')
  // Overleaf sends the collaborator's edit within its flush delay (at most 2 s), before mine arrives
  const mine = await compiled(one.logs, n)
  await check('mine: compiled locally', /locally: success/.test(mine), mine)
  await check('mine: the early compile (without the collaborator\'s edit) isn\'t used', /wasn't reusable/.test(mine), mine)
  await check('mine: the PDF has both edits', await pdfHas(one.p, 'MINETEXT', 'COLLABTEXT'))
  // whatever happened above, the next compile of the converged text must show both
  const n2 = one.logs.length
  await one.p.locator(page.compileButton).first().click()
  await compiled(one.logs, n2)
  await check('mine: a recompile shows both edits', await pdfHas(one.p, 'MINETEXT', 'COLLABTEXT'))
  await one.p.close()
  await two.p.close()

  h.step('4. history-ot project')
  const migrated = execFileSync(join(ROOT, 'test/e2e/migrate-history-ot.sh'), [otId], { encoding: 'utf8', timeout: h.stepMs, stdio: ['ignore', 'pipe', 'ignore'] })
  await check('project migrated', /"otMigrationStage":1/.test(migrated), migrated.trim().split('\n').pop())
  const ot = await open(otId, 'ot')
  const types = await ot.p.evaluate(() => window.__localeaf.docTypes())
  await check('docs are history-ot', Object.values(types).length > 0 && Object.values(types).every(t => t === 'history-ot'), JSON.stringify(types))
  const d = await editAndCompile(ot.p, ot.logs, ' OTEARLY.')
  await check('history-ot: compiled locally', /locally: success/.test(d.line), d.line)
  await check('history-ot: the PDF has the edit', await pdfHas(ot.p, 'OTEARLY'))
  await check('history-ot: the early compile is used', d.early, d.line)
  // the mirror applies plain history-ot edits instead of fetching the doc again (two more round trips)
  await check('history-ot: no extra round trips after Overleaf asks', d.ms < 2 * earlyEditLatencyMs, `${Math.round(d.ms)} ms click → response, latency ${earlyEditLatencyMs} ms`)
  await check('no compile went to the server', serverCompiles.length === 0, serverCompiles.join(' '))
  await ot.p.close()

  h.step('5. Overleaf\'s Auto compile on: typing without a click')
  const auto = await open(projectId, 'auto', true, true)
  const quick = [], slow = []
  for (let r = 0; r < earlyRuns; r++) {
    for (const [ms, into, tag] of [[undefined, quick, 'AUTOQUICK'], [0, slow, 'AUTOSLOW']]) {
      await setSettings(ms === undefined ? { earlyCompile: true } : { earlyCompile: true, autoCompileAfterMs: ms })
      const n = auto.logs.length
      await typeAtEnd(auto.p, LINE, ` ${tag}${r}.`)
      const t = await auto.p.evaluate(() => performance.now())
      const line = await compiled(auto.logs, n)
      const shown = await pdfHas(auto.p, `${tag}${r}`)
      await h.waitFor('the compile response', () => auto.p.evaluate(() => window.__olrTimes.response > 0))
      const took = (await auto.p.evaluate(() => window.__olrTimes.response)) - t
      await check(`${tag} run ${r + 1}: compiled locally without a click, PDF has the edit`, /locally: success/.test(line) && shown, line)
      into.push(took)
      // let Overleaf's own auto compile (still due after ours) come and go: no new log line for earlyQuietMs
      await h.waitFor('the page to settle', async () => {
        const len = auto.logs.length
        await new Promise(res => setTimeout(res, earlyQuietMs))
        return auto.logs.length === len
      })
      h.step(`  ${tag}${r}: ${auto.logs.slice(n).filter(l => /compiled .* locally/.test(l)).length} compile(s) answered`)
      await auto.p.evaluate(() => { window.__olrTimes = {} })
    }
  }
  await check('auto compile: the quick pause beats Overleaf\'s own wait (median last key → response)', median(quick) < median(slow), `quick ${quick.map(Math.round).join('/')} ms, Overleaf's ${slow.map(Math.round).join('/')} ms`)
  await auto.p.close()
  await sw.evaluate(() => chrome.storage.local.remove('settings'))
} catch (e) {
  await check('test ran to the end', false, String(e?.stack ?? e).slice(0, 800))
} finally {
  await close()
  h.done()
}
console.table(results)
process.exit(failures ? 1 : 0)
