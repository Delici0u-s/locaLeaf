// Fast-preamble tests: with the cached preamble format, every output must equal a normal compile.
// Two engines (separate browsers, separate IndexedDB) run the same steps on the same projects: A with the default
// settings (cache on), B with preambleCache off (the reference). After every compile, the results and every
// generated file of the project folder are compared (PDF minus dates and /ID, log minus the timestamp and memory
// statistics, SyncTeX with input tags mapped to file names, everything else byte-equal), and A's use or refusal of
// the format is checked against the case. Cases: test/engine/preamble/cases.json.
// Usage: node test/engine/preamble.mjs [case-name-substring ...]
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { build } from 'esbuild'
import { ROOT, readJson } from '../../scripts/lib.mjs'
import { serve } from '../lib/server.mjs'
import { launch } from '../lib/browser.mjs'
import { harness } from '../lib/harness.mjs'

const h = harness('engine-preamble')
const HERE = join(ROOT, 'test/engine')
const CASES = join(HERE, 'preamble')
const BUILD = join(HERE, '.build/preamble')
const filters = process.argv.slice(2)
const engineCfg = readJson('config/engine.json')
const defaults = readJson('config/settings.defaults.json')
const spec = readJson('test/engine/preamble/cases.json')
const fixtures = Object.fromEntries(readJson('bench/fixtures.json').fixtures.map(f => [f.name, f]))
const cases = spec.cases.filter(c => !filters.length || filters.some(f => c.name.includes(f)))
const T = spec.timing

// Test-only probe: keeps busytex's pipeline reachable from Playwright (worker.evaluate), so the test can read the
// project folder in the engine's file system and shift the worker's clock. Nothing in the engine changes.
const PROBE = `(() => { let P; Object.defineProperty(self, 'BusytexPipeline', { configurable: true, get: () => P,
  set: v => { P = new Proxy(v, { construct: (t, a, n) => (self.__olrPipeline = Reflect.construct(t, a, n)) }) } }) })();`
await build({ entryPoints: [join(ROOT, 'extension/src/engine/worker.ts')], bundle: true, format: 'iife', define: { __TEST_HOOKS__: 'true' }, banner: { js: PROBE }, outfile: join(BUILD, 'engine-worker.js'), target: 'chrome120', logLevel: 'warning' })

const server = await serve({ '/ctan/': { proxy: defaults.ctanMirror, cacheDir: join(ROOT, 'test/.cache/ctan') }, '/config/': join(ROOT, 'config'), '/build/': BUILD, '/vendor/busytex/': join(ROOT, engineCfg.vendorDir), '/fixtures/': join(ROOT, 'bench/fixtures'), '/cases/': CASES, '/page/': HERE })
const sleep = ms => new Promise(r => setTimeout(r, ms))
const listFiles = dir => readdirSync(dir).flatMap(n => statSync(join(dir, n)).isDirectory() ? listFiles(join(dir, n)).map(p => `${n}/${p}`) : [n])

// ---- engines ----

// The page keeps the metadata of the last compile result (projectRoot) that test/engine/page.js doesn't return.
const KEEP_RESULT = () => {
  const W = window.Worker
  window.Worker = class extends W {
    constructor(...a) {
      super(...a)
      this.addEventListener('message', ({ data }) => { if (data.type === 'compiled') window.lastResultMeta = { projectRoot: data.result.projectRoot } })
    }
  }
}

async function engine(label, settings) {
  const { context, close } = await launch()
  h.onCleanup(close)
  await context.addInitScript(KEEP_RESULT)
  const page = await context.newPage()
  h.track(label, page)
  page.setDefaultTimeout(h.stepMs)
  const e = { label, page, settings, prints: [], close }
  await page.goto(`${server.origin}/page/page.html`)
  await start(e)
  return e
}

async function start(e) {
  await e.page.waitForFunction(() => window.engineReady)
  const init = await e.page.evaluate(o => window.engine.init(o), {
    basePath: '/vendor/busytex', bundles: engineCfg.bundles, remoteEndpoint: defaults.remoteEndpoint, fontIndexUrl: '/config/font-index.json', texliveIndexUrl: '/config/texlive-files.json', ctanMirror: `${server.origin}/ctan`, settings: e.settings,
  })
  e.worker = e.page.workers().find(w => w.url().endsWith('/build/engine-worker.js'))
  if (!e.worker) throw new Error(`${e.label}: engine worker not found`)
  if (e.clockShiftMs) await shiftClock(e, e.clockShiftMs)
  return init
}

/** Engine restart: the page (and its worker) goes, a new one starts with the same browser profile. */
async function restart(e) {
  await e.page.reload()
  await start(e)
}

async function pullPrints(e) {
  e.prints.push(...await e.page.evaluate(() => window.engine.prints()))
  return e.prints
}

/** The worker's Date runs ms ahead (TeX's clock and the format cache's date both read it). */
async function shiftClock(e, ms) {
  e.clockShiftMs = ms
  await e.worker.evaluate(shift => {
    const Real = self.__olrRealDate ??= Date
    self.Date = class extends Real {
      constructor(...a) { super(...(a.length ? a : [Real.now() + shift])) }
      static now() { return Real.now() + shift }
    }
  }, ms)
}

/** Every file in the project folder that isn't a source, base64 (busytex's own side files excepted). */
async function generated(e, root, sources) {
  return e.worker.evaluate(async ([root, sources]) => {
    const pipeline = self.__olrPipeline
    const FS = (await pipeline.Module).FS
    const side = new Set([pipeline.missfontlog])
    const out = {}
    const b64 = bytes => { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s) }
    const walk = (dir, rel) => {
      for (const n of FS.readdir(dir)) {
        if (n === '.' || n === '..') continue
        const full = `${dir}/${n}`, r = rel ? `${rel}/${n}` : n
        if (FS.isDir(FS.stat(full).mode)) walk(full, r)
        else if (!sources.includes(r) && !side.has(n)) out[r] = b64(FS.readFile(full))
      }
    }
    if (FS.analyzePath(root).exists) walk(root, '')
    return out
  }, [root, sources])
}

/** The worker has no background work: quietProbes probes in a row answered at once, no build line in between. A TeX run
 *  blocks the worker, so a probe waits for it. A build starts once the engine has been idle for preambleCacheIdleMs. */
async function settle(e, since) {
  await sleep(e.settings.preambleCacheIdleMs + T.settleMarginMs)
  const start = Date.now()
  let quiet = 0, seen = -1
  for (;;) {
    const t = Date.now()
    await e.worker.evaluate(() => 0)
    const quick = Date.now() - t < T.quickProbeMs
    const lines = (await pullPrints(e)).slice(since).filter(l => l.startsWith('fast preamble:'))
    // another build (e.g. of the previous case's project) may run after this one: wait until all are done
    quiet = quick && lines.length === seen ? quiet + 1 : 0
    seen = lines.length
    if (quiet >= T.quietProbes) return lines
    if (Date.now() - start > h.stepMs) throw new Error(`${e.label}: background work didn't settle`)
    await sleep(T.probeEveryMs)
  }
}
const TERMINAL = /^fast preamble: (format for .* ready|not used for this preamble|no format|building failed)/

/** Until the project's verified format is in IndexedDB (written right after "ready"). */
async function formatSaved(e, projectId) {
  await h.waitFor(`${e.label}: format of ${projectId} saved`, () => e.page.evaluate(([db, store, key]) => new Promise(resolve => {
    const req = indexedDB.open(db)
    req.onerror = () => resolve(false)
    req.onsuccess = () => {
      const d = req.result
      if (!d.objectStoreNames.contains(store)) { d.close(); resolve(false); return }
      const get = d.transaction(store).objectStore(store).count(key)
      get.onsuccess = () => { d.close(); resolve(get.result > 0) }
      get.onerror = () => { d.close(); resolve(false) }
    }
  }), [spec.idb.name, spec.idb.store, `fmt:${projectId}`]), h.stepMs, T.probeEveryMs)
}

async function buildSaved(e, projectId, since) {
  await h.waitFor(`${e.label}: build of ${projectId} saved`, async () => (await pullPrints(e)).slice(since).some(l => l.startsWith(`build saved: ${projectId} `)), h.stepMs, T.probeEveryMs)
}

// ---- comparing ----

const latin1 = b => Buffer.from(b, 'base64').toString('latin1')
// as comparablePdf (extension/src/engine/preamble.ts): dates and IDs (also in XMP metadata, only inside its packet)
const normPdf = s => s.replace(/\/(CreationDate|ModDate) \(D:[^)]*\)/g, '/$1 (D:X)').replace(/\/ID\s*\[\s*<[0-9A-Fa-f]+>\s*<[0-9A-Fa-f]+>\s*\]/g, '/ID [X]')
  .replace(/<\?xpacket begin[\s\S]*?<\?xpacket end[^>]*>/g, xmp => xmp.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?(Z|[+-]\d\d:\d\d)?/g, 'X').replace(/uuid:[0-9a-fA-F-]{36}/g, 'uuid:X'))
function normLog(s) {
  const lines = s.split('\n')
  lines[0] = lines[0].replace(/ +\d+ [A-Z]{3} \d{4} \d\d:\d\d$/, '')
  const i = lines.findIndex(l => l.startsWith("Here is how much of TeX's memory you used:"))
  if (i >= 0) { let j = i + 1; while (j < lines.length && lines[j].startsWith(' ')) j++; lines.splice(i, j - i) }
  return lines.join('\n')
}
function normSynctex(b64) {
  const tags = {}
  const out = []
  for (const l of gunzipSync(Buffer.from(b64, 'base64')).toString('latin1').split('\n')) {
    const m = l.match(/^Input:(\d+):(.*)$/)
    if (m) { tags[m[1]] = m[2]; continue }
    if (/^!\d+$/.test(l)) continue
    out.push(l.replace(/^([[(vhxkg$rf])(\d+),/, (_, t, n) => `${t}<${tags[n] ?? `unknown tag ${n}`}>,`))
  }
  return out.join('\n')
}
// biber's .blg carries timings ("[123] Biber.pm:…"), the time of the run ("=== Sun Nov 29, 2026, 17:39:40"), and prints some lines in hash order (differs between two normal runs)
const normBlg = s => (/^\[\d+\] Biber\.pm/m.test(s) ? s.replace(/^\[\d+\] /gm, '[t] ').replace(/^(\[t\] biber:\d+> INFO - === ).*$/m, '$1<date>').split('\n').sort().join('\n') : s)

function firstDiff(a, b, text) {
  if (text) {
    const la = a.split('\n'), lb = b.split('\n')
    let i = 0
    while (i < la.length && i < lb.length && la[i] === lb[i]) i++
    const cut = s => (s === undefined ? '<end>' : JSON.stringify(s.length > 160 ? s.slice(0, 160) + '…' : s))
    return `line ${i + 1}: cached ${cut(la[i])} / normal ${cut(lb[i])}`
  }
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  const ctx = s => JSON.stringify(s.slice(Math.max(0, i - 20), i + 40))
  return `byte ${i} (sizes ${a.length}/${b.length}): cached ${ctx(a)} / normal ${ctx(b)}`
}

/** What differs between the cached engine's files (a) and the reference's (b). */
function compareFiles(a, b) {
  const out = []
  for (const name of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (!(name in a)) { out.push(`${name}: only in the normal compile`); continue }
    if (!(name in b)) { out.push(`${name}: only in the cached compile`); continue }
    if (a[name] === b[name]) continue
    let x, y, text = true
    if (name.endsWith('.pdf')) { x = normPdf(latin1(a[name])); y = normPdf(latin1(b[name])); text = false }
    else if (name.endsWith('.log')) { x = normLog(latin1(a[name])); y = normLog(latin1(b[name])) }
    else if (name.endsWith('.synctex.gz')) { x = normSynctex(a[name]); y = normSynctex(b[name]) }
    else if (name.endsWith('.blg')) { x = normBlg(latin1(a[name])); y = normBlg(latin1(b[name])) }
    else { x = latin1(a[name]); y = latin1(b[name]); text = !/[\0-\x08]/.test(x) }
    if (x !== y) out.push(`${name}: ${firstDiff(x, y, text)}`)
  }
  return out
}

function compareResults(a, b) {
  const out = []
  for (const k of ['status', 'errors', 'cached', 'needsShellEscape']) if (a[k] !== b[k]) out.push(`result.${k}: cached ${a[k]} / normal ${b[k]}`)
  a = { ...a, files: [...a.files].sort() }
  b = { ...b, files: [...b.files].sort() }
  for (const k of ['passes', 'missingPackages', 'missingFonts', 'files']) if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) out.push(`result.${k}: cached ${JSON.stringify(a[k])} / normal ${JSON.stringify(b[k])}`)
  return out
}

// ---- projects ----

function loadProject(c) {
  const fx = c.fixture ? fixtures[c.fixture] : null
  const dir = fx ? join(ROOT, 'bench/fixtures', fx.name) : join(CASES, c.project ?? c.name)
  if (!existsSync(dir)) return null
  const urlBase = fx ? `/fixtures/${fx.name}` : `/cases/${c.project ?? c.name}`
  const files = new Map()
  for (const p of listFiles(dir)) {
    const url = `${urlBase}/${p.split('/').map(encodeURIComponent).join('/')}`
    const eol = spec.lineEnds[c.lineEnds]
    files.set(p, eol && /\.(tex|sty|cls)$/.test(p) ? { content: readFileSync(join(dir, p), 'utf8').replace(/\n/g, eol) } : { url, disk: join(dir, p) })
  }
  return { files, main: fx?.main ?? c.main ?? spec.defaults.main, compiler: fx?.compiler ?? c.compiler ?? spec.defaults.compiler, editPath: fx?.edit ?? fx?.main }
}

const text = f => f.content ?? readFileSync(f.disk, 'utf8')
const beforeEnd = (t, add) => { const at = t.lastIndexOf('\\end{document}'); return at < 0 ? `${t}\n${add}\n` : t.slice(0, at) + add + '\n' + t.slice(at) }

/** Applies a step's edits to the project; returns what to sync. */
function applyEdits(project, edits) {
  const changed = new Set(), deletes = []
  for (const ed of edits) {
    const path = ed.path ?? project.editPath ?? project.main
    if (ed.delete) { project.files.delete(path); deletes.push(path); continue }
    const cur = project.files.get(path)
    let t
    if (ed.content !== undefined) t = ed.content
    else if (ed.append !== undefined) t = beforeEnd(text(cur), ed.append)
    else if (ed.replace) {
      t = text(cur)
      if (!t.includes(ed.replace[0])) throw new Error(`edit: "${ed.replace[0]}" not in ${path}`)
      t = t.replace(ed.replace[0], ed.replace[1])
    } else throw new Error(`edit without an action: ${JSON.stringify(ed)}`)
    project.files.set(path, { content: t })
    changed.add(path)
  }
  return { changed: [...changed], deletes }
}

async function sync(e, projectId, project, paths, { reset = false, deletes = [] } = {}) {
  const files = paths.map(p => ({ path: p, url: project.files.get(p).url ?? '' }))
  const overrides = Object.fromEntries(paths.filter(p => project.files.get(p).content !== undefined).map(p => [p, project.files.get(p).content]))
  await e.page.evaluate(([id, f, o]) => window.engine.sync(id, f, o), [projectId, files, { reset, overrides, deletes }])
}

async function compile(e, projectId, opts) {
  const r = await e.page.evaluate(([id, o]) => window.engine.compile(id, o), [projectId, opts])
  r.projectRoot = await e.page.evaluate(() => window.lastResultMeta?.projectRoot)
  return r
}

// ---- running a case ----

/** Default flow: compile, the format gets built (or refused), edit the body, compile again. */
function defaultSteps(c) {
  const used = c.expect === 'used'
  return [
    { compile: {}, build: used ? 'ready' : c.expect === 'refused' ? 'refused' : 'any', ...(c.reason ? { reason: c.reason } : {}) },
    { edit: c.edit ?? [{ append: spec.defaults.bodyEdit }] },
    { compile: {}, ...(used ? { expect: 'used' } : c.expect === 'refused' ? { expect: 'normal' } : {}) },
  ]
}

async function runCase(c, A, B) {
  const project = loadProject(c)
  if (!project) return { skipped: `project not found (${c.fixture ? 'bench fixture not downloaded' : c.project ?? c.name})` }
  const projectId = `p-${c.name}`.replace(/[^A-Za-z0-9_-]/g, '_') // the engine takes plain ids only
  const problems = []
  const trail = []
  const ms = { A: 0, B: 0 }
  const both = fn => Promise.all([fn(A), fn(B)])
  let lastSuccess = false
  await both(e => sync(e, projectId, project, [...project.files.keys()], { reset: true }))
  for (const [i, s] of (c.steps ?? defaultSteps(c)).entries()) {
    const where = `step ${i + 1}`
    if (s.edit) {
      const { changed, deletes } = applyEdits(project, s.edit)
      await both(e => sync(e, projectId, project, changed, { deletes }))
    } else if (s.clear) {
      await both(e => e.page.evaluate(id => window.engine.raw({ type: 'clear', projectId: id }), projectId))
      trail.push('clear')
    } else if (s.abort) {
      // wipes the engine's memory, so the next TeX run crashes (the reference can't take that: its pass would fail)
      await A.page.evaluate(() => window.engine.raw({ type: 'debugAbort' }))
      trail.push('abort')
    } else if (s.shiftDays !== undefined) {
      await both(e => shiftClock(e, s.shiftDays * 86400000))
      trail.push(`+${s.shiftDays}d`)
    } else if (s.waitIdle !== undefined) {
      // the background build starts after the idle time: the next step lands while it runs
      await sleep(A.settings.preambleCacheIdleMs + s.waitIdle)
    } else if (s.restart) {
      if (s.restart !== 'now') {
        if (lastSuccess) await Promise.all([A, B].map(e => buildSaved(e, projectId, e.mark)))
        if (s.formatSaved) await formatSaved(A, projectId)
      }
      const ready = (await pullPrints(A)).slice(A.mark ?? 0).some(l => TERMINAL.test(l))
      await both(e => restart(e))
      await both(e => sync(e, projectId, project, [...project.files.keys()], { reset: true }))
      trail.push(s.restart === 'now' ? `restart(${ready ? 'after the build' : 'mid-build'})` : 'restart')
    } else if (s.evict) {
      // as many other projects as the engine keeps: this one leaves its memory, then comes back
      const filler = loadProject({ name: spec.filler })
      for (let k = 0; k < A.settings.maxProjects; k++) {
        await both(async e => { await sync(e, `filler-${k}`, filler, [...filler.files.keys()], { reset: true }); await compile(e, `filler-${k}`, { main: filler.main, compiler: filler.compiler, draft: false, stopOnFirstError: false }) })
        await settle(A, (await pullPrints(A)).length)
      }
      await both(e => sync(e, projectId, project, [...project.files.keys()], { reset: true }))
      trail.push('evicted')
    } else if (s.compile) {
      const opts = { main: project.main, compiler: project.compiler, draft: false, stopOnFirstError: false, ...s.compile }
      A.mark = (await pullPrints(A)).length
      B.mark = (await pullPrints(B)).length
      const [ra, rb] = await both(e => compile(e, projectId, opts))
      ms.A += ra.ms; ms.B += rb.ms
      lastSuccess = rb.status === 'success'
      const sources = [...project.files.keys()]
      const [fa, fb] = await both(e => generated(e, ra.projectRoot ?? rb.projectRoot, sources))
      const diffs = [...compareResults(ra, rb), ...compareFiles(fa, fb)]
      if (diffs.length) problems.push(`${where} (preamble=${ra.preamble ?? '-'}): outputs differ:\n      ${diffs.join('\n      ')}`)
      const fallbacks = (await pullPrints(A)).slice(A.mark).filter(l => /^fast preamble: (pass ran normally|not used)/.test(l))
      if (s.noBlame && fallbacks.some(l => l.includes('not used for this preamble'))) problems.push(`${where}: the format was blamed: ${fallbacks.join(' | ')}`)
      if (s.expect === 'used' && ra.preamble !== 'used') problems.push(`${where}: format not used (preamble=${ra.preamble ?? '-'}${fallbacks.length ? `; ${fallbacks.join(' | ')}` : ''})`)
      if (s.expect === 'normal' && ra.preamble === 'used') problems.push(`${where}: format used, expected a normal compile`)
      if (s.status && rb.status !== s.status) problems.push(`${where}: status ${rb.status}, expected ${s.status} (case premise)`)
      if (s.preambleMatches && !new RegExp(s.preambleMatches).test(ra.preamble ?? '')) problems.push(`${where}: preamble=${ra.preamble ?? '-'}, expected /${s.preambleMatches}/`)
      if (s.undefinedPreamble && ra.preamble !== undefined) problems.push(`${where}: preamble=${ra.preamble}, expected none for ${opts.compiler}`)
      let tag = ra.preamble === 'used' ? 'U' : 'N'
      if (s.build && s.build !== 'skip') {
        const lines = await settle(A, A.mark)
        const last = lines.filter(l => TERMINAL.test(l)).at(-1) ?? ''
        const got = /ready/.test(last) ? 'ready' : last ? 'refused' : 'none'
        tag += got === 'ready' ? '+R' : got === 'refused' ? '+X' : ''
        if (s.build !== 'any' && got !== s.build) problems.push(`${where}: build ${got}, expected ${s.build}${lines.length ? ` (${lines.join(' | ')})` : ''}`)
        const reason = `${last} ${ra.preamble ?? ''}`
        if (s.reason && !new RegExp(s.reason).test(reason)) problems.push(`${where}: refusal reason "${last || ra.preamble}" doesn't match /${s.reason}/`)
        if (got !== 'ready' && last) trail.push(`${tag}: ${last.replace(/^fast preamble: /, '')}`)
        else trail.push(tag)
      } else trail.push(tag)
    }
  }
  // no background build of this project may run into the next case
  await settle(A, (await pullPrints(A)).length)
  return { problems, trail, ms }
}

// ---- main ----

const results = []
let failed = 0
const t0 = Date.now()
const engines = []
// The cases are independent (each has its own project): spread over parallel lanes, each with its own pair of
// engines (config/test.json preambleLanes; OLR_PREAMBLE_LANES overrides).
const lanes = Math.max(1, Math.min(Number(process.env.OLR_PREAMBLE_LANES ?? readJson('config/test.json').preambleLanes ?? 1), cases.length))
async function lane(i) {
  const settingsA = { ...defaults.engine }
  const settingsB = { ...defaults.engine, preambleCache: false }
  const [A, B] = await Promise.all([engine(`cached-${i}`, settingsA), engine(`normal-${i}`, settingsB)])
  engines.push(A, B)
  for (let k = i; k < cases.length; k += lanes) {
    const c = cases[k]
    h.step(`case ${c.name}${lanes > 1 ? ` (lane ${i})` : ''}`)
    let r
    try {
      r = await runCase(c, A, B)
    } catch (e) {
      r = { problems: [`error: ${e?.message ?? e}`], trail: [], ms: { A: 0, B: 0 } }
      // a broken engine would fail every later case: start both again
      await Promise.all([A, B].map(x => restart(x).catch(() => undefined)))
    }
    if (r.skipped) { results[k] = { case: c.name, result: 'skip', steps: r.skipped, cached: '', normal: '' }; continue }
    const ok = r.problems.length === 0
    const known = !ok && c.knownFailure
    if (!ok && !known) failed++
    // a known failure that passes: the cause is gone, drop knownFailure from the case
    results[k] = { case: c.name, result: ok ? (c.knownFailure ? 'ok (was known)' : 'ok') : known ? 'KNOWN' : 'FAIL', steps: r.trail.join(' → ').slice(0, 110), cached: `${(r.ms.A / 1000).toFixed(2)}s`, normal: `${(r.ms.B / 1000).toFixed(2)}s` }
    if (!ok) console.log(`\n${known ? 'KNOWN' : 'FAIL'} ${c.name}${known ? ` (${c.knownFailure})` : ''}:\n    ${r.problems.join('\n    ')}\n    steps: ${r.trail.join(' → ')}`)
  }
}
try {
  h.step(`${cases.length} cases in ${lanes} lane${lanes > 1 ? 's' : ''}`)
  await Promise.all(Array.from({ length: lanes }, (_, i) => lane(i)))
} catch (e) {
  failed++
  console.log(`ERROR: ${e?.stack ?? e}`)
  await h.saveArtifacts(String(e?.stack ?? e))
} finally {
  await Promise.all(engines.map(e => e.close()))
  h.done()
  server.close()
}
console.log()
console.table(results.filter(Boolean))
console.log(`steps: N normal pass, U cached pass, +R format built and verified, +X refused; ${((Date.now() - t0) / 1000).toFixed(0)} s`)
process.exit(failed ? 1 : 0)
