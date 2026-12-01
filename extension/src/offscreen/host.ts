// Engine host: runs the TeX engine worker for all Overleaf tabs and serializes requests to it. Chromium runs it in
// the offscreen document (offscreen.ts); Firefox, which has no offscreen documents, in its background page.
// Each worker (re)start is a new "epoch"; pages must send a full snapshot after the epoch changes.
import { fromWire, toBase64 } from '../shared/bytes'
import { ENGINE_PORT, type EngineReply, type EngineRequest, type WireCompileResult } from '../shared/messages'
import type { FromWorker, ToWorker } from '../engine/protocol'
import { ASSET_CACHE, assetCacheKey, readParts } from '../engine/assets'
import { hostPermissions } from '../shared/sites'

export interface EngineConfig {
  idleMinutes: number
  ctanMirror: string
  basePath: string
  bundles: string[]
  partsFile: string
  remoteEndpoint: string
  engine: import('../engine/protocol').EngineSettings
}

export interface HostOptions {
  config: EngineConfig
  /** No tab connected for config.idleMinutes: the engine can go. */
  onIdle: () => void
  /** Tabs are connected or the idle wait runs (true), or neither (false). Firefox keeps its background page alive
   *  meanwhile: it would suspend it after 30 s without events, also in the middle of a compile. */
  onNeeded?: (needed: boolean) => void
}

let config: EngineConfig
let options: HostOptions
let worker: Worker | null = null
let epoch = 0
let ready: Promise<void> = Promise.resolve()
let pending: { resolve: (m: FromWorker) => void; reject: (e: Error) => void } | null = null
let queue: Promise<unknown> = Promise.resolve()
let compileId = 0
/** Errors after which the WASM module is unusable. */
const FATAL = /abort|RuntimeError|out of memory|memory access out of bounds|unreachable|crashed/i
/** Where progress of the request being handled goes (its tab). */
let notify: ((text: string) => void) | null = null
/** Bumped by stop(): compiles queued before the stop are dropped instead of run on the new worker. */
let generation = 0
/** The tab whose request the worker runs now, and the tab whose Stop restarted it last. */
let running: chrome.runtime.Port | null = null
let stoppedBy: chrome.runtime.Port | null = null
/** Per tab: bumped by its Stop when the worker runs another tab's request, so only its own queued compiles go. */
const portGeneration = new WeakMap<chrome.runtime.Port, number>()
/** Which page last synced each project: diffs from another page (second tab) need a full snapshot first. */
const lastClient = new Map<string, string>()
/** Connected tabs: progress that isn't one tab's request (the first-run download) goes to all of them. */
const ports = new Set<chrome.runtime.Port>()
const broadcast = (text: string) => { for (const p of ports) { try { p.postMessage({ progress: text }) } catch { /* tab went away */ } } }
const mb = (n: number) => `${(n / 1048576).toFixed(0)} MB`

/** Engine files the build left out (Firefox: the TeX Live bundle): downloaded once, checked against the SHA-256 the
 *  build recorded, kept in CacheStorage for the worker. Nothing to do when everything is in the package. */
async function ensureDownloads() {
  const parts = await readParts(config.basePath, config.partsFile)
  for (const [name, entry] of Object.entries(parts)) {
    if (!entry.download || !entry.sha256) continue
    const cache = await caches.open(ASSET_CACHE)
    const key = assetCacheKey(name, entry.sha256)
    if (await cache.match(key)) continue
    if (!(await chrome.permissions.contains({ origins: hostPermissions(__ASSET_HOSTS__) }))) {
      throw new Error(`LocaLeaf downloads TeX Live (${mb(entry.size)}) once from ${new URL(entry.download).host}: allow that in LocaLeaf's popup`)
    }
    broadcast(`downloading TeX Live (${mb(entry.size)}, only this once)`)
    const res = await fetch(entry.download)
    if (!res.ok || !res.body) throw new Error(`downloading TeX Live failed: ${res.status} ${res.statusText}`)
    const bytes = new Uint8Array(entry.size)
    let loaded = 0, shown = 0
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (loaded + value.length > entry.size) { await reader.cancel(); throw new Error('downloading TeX Live: larger than expected') }
      bytes.set(value, loaded)
      loaded += value.length
      if (loaded - shown >= entry.size / 50) { shown = loaded; broadcast(`downloading TeX Live: ${mb(loaded)} of ${mb(entry.size)} (only this once)`) }
    }
    if (loaded !== entry.size) throw new Error('downloading TeX Live: incomplete')
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    if ([...digest].map(b => b.toString(16).padStart(2, '0')).join('') !== entry.sha256) throw new Error('downloading TeX Live: the file differs from the expected one (SHA-256), not used')
    await cache.put(key, new Response(bytes, { headers: { 'Content-Length': String(entry.size) } }))
    // files of earlier engine versions go
    for (const req of await cache.keys()) if (req.url.endsWith(`/${encodeURIComponent(name)}`) && req.url !== key) await cache.delete(req)
    broadcast('TeX Live downloaded; starting the TeX engine')
  }
}

function startWorker() {
  worker?.terminate()
  epoch++
  lastClient.clear()
  const w = new Worker(chrome.runtime.getURL('engine-worker.js'))
  worker = w
  w.onmessage = ({ data }: MessageEvent<FromWorker>) => {
    if (data.type === 'print') return
    if (data.type === 'progress') { notify?.(data.text); return }
    const p = pending
    pending = null
    if (data.type === 'error') p?.reject(new Error(data.message))
    else p?.resolve(data)
  }
  w.onerror = e => {
    const p = pending
    pending = null
    p?.reject(new Error(`engine worker crashed: ${e.message}`))
  }
  // The downloads are async: a restart meanwhile (Stop) makes a newer worker, which must get only its own init
  ready = ensureDownloads().then(() => {
    if (worker !== w) throw new Error('the engine restarted while starting')
    return call({ type: 'init', basePath: config.basePath, bundles: config.bundles, partsFile: config.partsFile, remoteEndpoint: config.remoteEndpoint, fontIndexUrl: chrome.runtime.getURL('font-index.json'), texliveIndexUrl: chrome.runtime.getURL('texlive-files.json'), ctanMirror: config.ctanMirror, settings: config.engine })
  }).then(() => undefined)
}

function call(msg: ToWorker, transfer: Transferable[] = []): Promise<FromWorker> {
  return new Promise((resolve, reject) => {
    pending = { resolve, reject }
    worker!.postMessage(msg, transfer)
  })
}

interface Job { gen: number; port: chrome.runtime.Port | null; portGen: number }

async function handle(req: EngineRequest, job: Job): Promise<EngineReply> {
  const starting = ready
  try {
    await starting
  } catch {
    // a failed init gets one fresh attempt per request, unless a newer start (a restart meanwhile) is already running
    if (ready === starting) startWorker()
    await ready
  }
  if (req.type === 'compile') {
    if (job.port && (portGeneration.get(job.port) ?? 0) !== job.portGen) throw new Error('compile stopped')
    // another tab's Stop restarted the worker: this tab's files are gone, its page resyncs and retries
    if (job.gen !== generation) throw new Error(job.port === stoppedBy ? 'compile stopped' : 'engine crashed and was restarted: another tab stopped its compile')
  }
  switch (req.type) {
    case 'sync': {
      if (!req.sync.reset && ((req.expectEpoch !== null && req.expectEpoch !== epoch) || lastClient.get(req.projectId) !== req.clientId)) {
        return { kind: 'epochMismatch', epoch }
      }
      lastClient.set(req.projectId, req.clientId)
      const writes = req.sync.writes.map(w => ({ path: w.path, content: fromWire(w.content) }))
      const transfer = writes.flatMap(w => (typeof w.content === 'string' ? [] : [w.content.buffer as ArrayBuffer]))
      const r = await call({ type: 'sync', projectId: req.projectId, writes, deletes: req.sync.deletes, reset: req.sync.reset }, transfer)
      if (r.type === 'synced' && r.needReset) {
        lastClient.delete(req.projectId)
        return { kind: 'epochMismatch', epoch }
      }
      return { kind: 'synced', epoch }
    }
    case 'debugAbort':
      if (__TEST_HOOKS__) await call({ type: 'debugAbort' })
      return { kind: 'ok' }
    case 'compile': {
      let reply
      try {
        reply = await call({ type: 'compile', id: ++compileId, projectId: req.projectId, ...req.options })
      } catch (e: any) {
        // An aborted WASM module (out of memory, …) fails every later call: start a fresh engine.
        if (FATAL.test(String(e?.message ?? e))) {
          startWorker()
          throw new Error(`engine crashed and was restarted: ${String(e?.message ?? e).split('\n')[0]}`)
        }
        throw e
      }
      if (reply.type !== 'compiled') throw new Error(`unexpected engine reply ${reply.type}`)
      const r = reply.result
      const result: WireCompileResult = { ...r, files: Object.fromEntries(Object.entries(r.files).map(([k, v]) => [k, toBase64(v)])) }
      return { kind: 'compiled', epoch, result }
    }
    case 'clear':
      await call({ type: 'clear', projectId: req.projectId })
      return { kind: 'ok' }
    case 'stop':
      return { kind: 'ok' }
  }
}

/** Stopping can't wait in the queue (a compile is blocking it): restart the worker right away. */
function stop(by: chrome.runtime.Port | null = null) {
  stoppedBy = by
  generation++
  const p = pending
  pending = null
  p?.reject(new Error('compile stopped'))
  startWorker()
}

// Idle shutdown: with no Overleaf tab connected for a while, ask the background to close this document.
let connected = 0
let idleTimer: number | undefined
function trackIdle(delta: number) {
  connected += delta
  clearTimeout(idleTimer)
  idleTimer = undefined
  if (connected === 0 && config?.idleMinutes > 0) {
    idleTimer = window.setTimeout(() => { idleTimer = undefined; options.onNeeded?.(false); options.onIdle() }, config.idleMinutes * 60_000)
  }
  options.onNeeded?.(connected > 0 || idleTimer !== undefined)
}

/** Stops the worker for good (the host is being closed). */
export function shutdownEngineHost() {
  generation++
  const p = pending
  pending = null
  p?.reject(new Error('engine closed'))
  worker?.terminate()
  worker = null
}

/** Answers the tabs' engine ports and the popup's engine messages. Call it when the context starts: Firefox only
 *  wakes a suspended background page for listeners registered then. */
export function listenForEngineRequests() {
  chrome.runtime.onConnect.addListener(onConnect)
  chrome.runtime.onMessage.addListener(onMessage)
}

/** Starts the engine (tabs ask for it with "ensureEngine" before they connect). */
export function startEngineHost(opts: HostOptions) {
  options = opts
  config = opts.config
  startWorker()
  trackIdle(0) // the idle wait starts now: the tab that wanted the engine may never connect
}

function onConnect(port: chrome.runtime.Port) {
  if (port.name !== ENGINE_PORT) return
  if (!worker) { port.disconnect(); return } // no engine (gone idle): the tab asks for it again
  trackIdle(1)
  ports.add(port)
  port.onDisconnect.addListener(() => { ports.delete(port); trackIdle(-1) })
  port.onMessage.addListener(({ id, req }: { id: number; req: EngineRequest }) => {
    const reply = (msg: object) => { try { port.postMessage({ id, ...msg }) } catch { /* tab went away */ } }
    if (req.type === 'stop') {
      // A tab stops only its own work: the worker restarts only if it runs this tab's request right now
      if (running === port) stop(port)
      else portGeneration.set(port, (portGeneration.get(port) ?? 0) + 1)
      reply({ ok: true, value: { kind: 'ok' } })
      return
    }
    const job: Job = { gen: generation, port, portGen: portGeneration.get(port) ?? 0 }
    const run = queue.then(() => {
      notify = text => { try { port.postMessage({ id, progress: text }) } catch { /* tab went away */ } }
      running = port
      return handle(req, job).finally(() => { if (running === port) running = null })
    })
    queue = run.catch(() => undefined)
    run.then(value => reply({ ok: true, value }), err => reply({ ok: false, error: String(err?.message ?? err) }))
  })
}

function onMessage(msg: any, _sender: chrome.runtime.MessageSender, sendResponse: (r: unknown) => void): boolean | undefined {
  if (!worker) return undefined // shut down (Firefox: the background page stays, the engine went idle)
  if (msg?.type === 'restartEngine') {
    // from the popup: fresh worker (pages resync on their next compile, as after a stop)
    stop()
    sendResponse({ ok: true })
    return false
  }
  if (msg?.type === 'engineStatus') {
    // answers at once (also while the engine is still starting), so callers never wait on it
    let state = 'starting'
    ready.then(() => { state = 'ready' }, () => { state = 'error' })
    queueMicrotask(() => sendResponse({ state, epoch }))
    return true
  }
  return undefined
}
