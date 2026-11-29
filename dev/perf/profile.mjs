// Profiles the engine worker: runs bench fixtures in the engine test page and records a CPU profile of the
// worker per compile (first compile, recompile after a one-line edit). Prints where the time goes: WASM code,
// Emscripten's JS glue (file system, syscalls), our worker code, GC. Profiles are saved for DevTools.
// Usage: node dev/perf/profile.mjs [fixture ...]   env: OLR_PERF_JS_FLAGS="--no-liftoff" (V8 flags to compare)
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { ROOT, readJson } from '../../scripts/lib.mjs'
import { serve } from '../../test/lib/server.mjs'
import { findBrowser } from '../../test/lib/browser.mjs'

const STEP_MS = 5 * 60_000
const SAMPLE_US = 1000
const TOP = 12
const OUT = join(ROOT, 'dev/perf/.profiles')
const deadline = setTimeout(() => { console.error('deadline passed'); process.exit(124) }, 30 * 60_000)

const engineCfg = readJson('config/engine.json')
const defaults = readJson('config/settings.defaults.json')
const all = readJson('bench/fixtures.json').fixtures
const names = process.argv.slice(2)
const fixtures = names.length ? all.filter(f => names.includes(f.name)) : all
const BUILD = join(ROOT, 'test/engine/.build')
await build({ entryPoints: [join(ROOT, 'extension/src/engine/worker.ts')], bundle: true, format: 'iife', define: { __TEST_HOOKS__: 'true' }, outfile: join(BUILD, 'engine-worker.js'), target: 'chrome120', logLevel: 'warning' })
const server = await serve({ '/ctan/': { proxy: defaults.ctanMirror, cacheDir: join(ROOT, 'test/.cache/ctan') }, '/config/': join(ROOT, 'config'), '/build/': BUILD, '/vendor/busytex/': join(ROOT, engineCfg.vendorDir), '/fixtures/': join(ROOT, 'bench/fixtures'), '/page/': join(ROOT, 'test/engine') })

// ---- a browser with a raw CDP connection (the worker's profiler needs a flat session per target) ----
const profileDir = mkdtempSync(join(tmpdir(), 'olr-perf-profile-'))
const jsFlags = process.env.OLR_PERF_JS_FLAGS
const proc = spawn(findBrowser(), ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profileDir}`, ...(jsFlags ? [`--js-flags=${jsFlags}`] : []), 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] })
const wsUrl = await new Promise((resolve, reject) => {
  let err = ''
  proc.stderr.on('data', d => { err += d; const m = err.match(/DevTools listening on (ws:\S+)/); if (m) resolve(m[1]) })
  proc.on('exit', c => reject(new Error(`browser exited (${c}): ${err}`)))
})
const ws = new WebSocket(wsUrl)
await new Promise(r => ws.addEventListener('open', r, { once: true }))
let nextId = 1
const waiting = new Map()
const listeners = []
const requests = new Map() // requestId → { url, t0, status, ms }
listeners.push(msg => {
  if (msg.method === 'Network.requestWillBeSent') requests.set(msg.params.requestId, { url: msg.params.request.url, t0: msg.params.timestamp })
  const r = requests.get(msg.params?.requestId)
  if (r && msg.method === 'Network.responseReceived') r.status = msg.params.response.status
  if (r && (msg.method === 'Network.loadingFinished' || msg.method === 'Network.loadingFailed')) r.ms = (msg.params.timestamp - r.t0) * 1000
})
const takeRequests = () => { const out = [...requests.values()]; requests.clear(); return out }
ws.addEventListener('message', ({ data }) => {
  const msg = JSON.parse(data)
  if (msg.id && waiting.has(msg.id)) {
    const { resolve, reject } = waiting.get(msg.id); waiting.delete(msg.id)
    msg.error ? reject(new Error(`${msg.error.message} ${msg.error.data ?? ''}`)) : resolve(msg.result)
  } else for (const l of listeners) l(msg)
})
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = nextId++
  const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`CDP ${method} timed out`)) }, STEP_MS)
  waiting.set(id, { resolve: v => { clearTimeout(timer); resolve(v) }, reject: e => { clearTimeout(timer); reject(e) } })
  ws.send(JSON.stringify({ id, method, params, sessionId }))
})

const cleanup = async () => {
  try { ws.close() } catch {}
  const exited = new Promise(r => proc.once('exit', r))
  proc.kill()
  await Promise.race([exited, new Promise(r => setTimeout(r, 5000))])
  rmSync(profileDir, { recursive: true, force: true, maxRetries: 3 })
}
try {
  const { targetInfos } = await send('Target.getTargets')
  const { sessionId: page } = await send('Target.attachToTarget', { targetId: targetInfos.find(t => t.type === 'page').targetId, flatten: true })
  // The engine worker pauses at start until its profiler is set up (each new worker, also after a reload).
  let workerReady
  let worker = new Promise(r => { workerReady = r })
  listeners.push(async msg => {
    if (msg.method !== 'Target.attachedToTarget' || msg.params.targetInfo.type !== 'worker') return
    const s = msg.params.sessionId
    await send('Profiler.enable', {}, s)
    await send('Profiler.setSamplingInterval', { interval: SAMPLE_US }, s)
    await send('Network.enable', {}, s).catch(() => {})
    await send('Runtime.runIfWaitingForDebugger', {}, s)
    workerReady(s)
  })
  await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, page)
  await send('Runtime.enable', {}, page)
  await send('Page.enable', {}, page)
  await send('Page.navigate', { url: `${server.origin}/page/page.html` }, page)
  const evaluate = async (fn, ...args) => {
    const r = await send('Runtime.evaluate', { expression: `(${fn})(...${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true }, page)
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    return r.result.value
  }
  for (let i = 0; i < 100 && !(await evaluate(() => !!window.engineReady).catch(() => false)); i++) await new Promise(r => setTimeout(r, 100))

  const initOpts = { basePath: '/vendor/busytex', bundles: engineCfg.bundles, remoteEndpoint: defaults.remoteEndpoint, fontIndexUrl: '/config/font-index.json', texliveIndexUrl: '/config/texlive-files.json.gz', ctanMirror: `${server.origin}/ctan`, settings: defaults.engine }
  const initP = evaluate(o => window.engine.init(o), initOpts)
  let ws_ = await worker
  await send('Profiler.start', {}, ws_)
  const init = await initP
  report('engine start', (await send('Profiler.stop', {}, ws_)).profile, init.ms)
  takeRequests()

  const listFiles = dir => readdirSync(dir).flatMap(n => statSync(join(dir, n)).isDirectory() ? listFiles(join(dir, n)).map(p => `${n}/${p}`) : [n])
  mkdirSync(OUT, { recursive: true })
  for (const fx of fixtures) {
    const dir = join(ROOT, 'bench/fixtures', fx.name)
    const files = listFiles(dir).map(p => ({ path: p, url: `/fixtures/${fx.name}/${p.split('/').map(encodeURIComponent).join('/')}` }))
    const opts = { main: fx.main, compiler: fx.compiler, draft: false, stopOnFirstError: false }
    await evaluate((id, f) => window.engine.sync(id, f, { reset: true }), fx.name, files)
    const profiled = async label => {
      await send('Profiler.start', {}, ws_)
      const r = await evaluate((id, o) => window.engine.compile(id, o), fx.name, opts)
      const { profile } = await send('Profiler.stop', {}, ws_)
      writeFileSync(join(OUT, `${fx.name}-${label}.cpuprofile`), JSON.stringify(profile))
      report(`${fx.name} ${label} (${r.status}, ${r.passes.join(' ')})`, profile, r.ms)
      const reqs = takeRequests()
      if (reqs.length) {
        const total = reqs.reduce((n, q) => n + (q.ms ?? 0), 0)
        console.log(`  network: ${reqs.length} requests, ${total.toFixed(0)} ms summed; ${reqs.filter(q => q.status === 404).length} not found`)
        for (const q of reqs.slice(0, 40)) console.log(`    ${String(q.status ?? '-').padEnd(4)} ${(q.ms ?? 0).toFixed(0).padStart(5)} ms  ${decodeURIComponent(q.url.replace(/^https?:\/\/[^/]+/, ''))}`)
      }
    }
    await profiled('first')
    const editPath = fx.edit ?? fx.main
    const text = readFileSync(join(dir, editPath), 'utf8')
    const at = text.lastIndexOf('\\end{document}')
    const edited = at < 0 ? `${text}\n\\par Perf edit.\n` : `${text.slice(0, at)}\\par Perf edit.\n${text.slice(at)}`
    await evaluate((id, f, ov) => window.engine.sync(id, f, { overrides: ov }), fx.name, files.filter(f => f.path === editPath), { [editPath]: edited })
    await profiled('edit')
  }
  // A new engine in the same profile, as after a browser restart: caches and build states come from IndexedDB.
  worker = new Promise(r => { workerReady = r })
  await send('Page.reload', {}, page)
  for (let i = 0; i < 100 && !(await evaluate(() => !!window.engineReady).catch(() => false)); i++) await new Promise(r => setTimeout(r, 100))
  const again = evaluate(o => window.engine.init(o), initOpts)
  ws_ = await worker
  await send('Profiler.start', {}, ws_)
  report('engine restart (warm caches)', (await send('Profiler.stop', {}, ws_).then(async p => { await again; return p })).profile, (await again).ms)
  takeRequests()
  for (const fx of fixtures) {
    const dir = join(ROOT, 'bench/fixtures', fx.name)
    const files = listFiles(dir).map(p => ({ path: p, url: `/fixtures/${fx.name}/${p.split('/').map(encodeURIComponent).join('/')}` }))
    await evaluate((id, f) => window.engine.sync(id, f, { reset: true }), `${fx.name}-new`, files)
    await send('Profiler.start', {}, ws_)
    const r = await evaluate((id, o) => window.engine.compile(id, o), `${fx.name}-new`, { main: fx.main, compiler: fx.compiler, draft: false, stopOnFirstError: false })
    report(`${fx.name} first after restart (${r.status}, ${r.passes.join(' ')})`, (await send('Profiler.stop', {}, ws_)).profile, r.ms)
    const reqs = takeRequests()
    console.log(`  network: ${reqs.length} requests, ${reqs.reduce((n, q) => n + (q.ms ?? 0), 0).toFixed(0)} ms summed`)
  }
  console.log(`\nprofiles: ${OUT} (open in DevTools → Performance)`)
} finally {
  clearTimeout(deadline)
  await cleanup()
  server.close?.()
}
process.exit(0)

/** Self time per category and the top functions of a V8 CPU profile. */
function report(label, profile, wallMs) {
  const self = new Map()
  const byId = new Map(profile.nodes.map(n => [n.id, n]))
  profile.samples.forEach((id, i) => self.set(id, (self.get(id) ?? 0) + (profile.timeDeltas[i] ?? 0)))
  const cats = {}
  const fns = new Map()
  for (const [id, us] of self) {
    const { functionName: fn, url } = byId.get(id).callFrame
    const cat = /\.wasm$|^wasm:/.test(url) ? 'wasm' : fn.startsWith('(') ? fn : url.includes('busytex') ? 'busytex JS' : url.includes('engine-worker') ? 'worker JS' : `other JS`
    cats[cat] = (cats[cat] ?? 0) + us
    const key = `${fn || '(anonymous)'} ${url.split('/').pop()}`
    fns.set(key, (fns.get(key) ?? 0) + us)
  }
  const ms = us => `${(us / 1000).toFixed(0)} ms`
  console.log(`\n## ${label}: ${(wallMs / 1000).toFixed(2)} s`)
  console.log('  ' + Object.entries(cats).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${ms(v)}`).join(' · '))
  for (const [k, v] of [...fns].sort((a, b) => b[1] - a[1]).slice(0, TOP)) console.log(`    ${ms(v).padStart(8)}  ${k}`)
}
