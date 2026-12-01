// Page script (MAIN world, document_start): answers Overleaf's compile requests with local builds.
// Overleaf's own UI then shows the PDF, log, error markers and SyncTeX as if the server had compiled.
import type { CompileOptions, CompileResult, Compiler } from '../engine/protocol'
import type { CompileReply, HelloReply } from '../shared/messages'
import { OFF_HERE } from '../shared/messages'
import type { Settings } from '../shared/settings'
import { ext, getMeta, onProgress, onSettings, whenDomReady } from './bridge'
import { beginStatus, configureStatus, finishStatus, previewStatus, updateStatus } from './status'
import type { LiveState } from '../shared/messages'
import { ProjectMirror } from './mirror'
import { OUTPUT_PREFIX, OutputStore, compileResponse } from './outputs'
import { installSocketHook, onEditorSocket, whenIo } from './socket-hook'
import { syncFromCode, syncFromPdf } from './synctex'
import { raceCompiles } from './race'
import { showToast } from './toast'
import overleafPage from '../../../config/overleaf.json'

const SUPPORTED: Compiler[] = ['pdflatex', 'xelatex', 'lualatex']
const log = (...a: unknown[]) => console.info('[localeaf]', ...a)

installSocketHook()

const originalFetch = window.fetch.bind(window)
const editorVersions = new Map<string, number>()
let settings: Settings | null = null
let mode: 'local' | 'server' = 'local'
let projectId = ''
let mirror: ProjectMirror | null = null
let knownEpoch: number | null = null
/** A local compile in progress. `server` is set while the server compiles the same request in a race. */
interface LocalRun { stopped: boolean; abandoned: boolean; lost: boolean; server: AbortController | null }
let compiling: LocalRun | null = null
/** Set once a local compile finished in this tab: from then on compiles are local only (no race). */
let localWarm = false
/** Appended to the progress text while the server races the local compile. */
let raceNote = ''
/** Set when this project needs something only the server has (e.g. fonts); later compiles go there directly. */
let serverOnly: string | null = null
const clientId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
const store = new OutputStore(() => settings?.keepBuilds ?? 1)
const helloDone = start()

// What this tab is doing, for the popup's live "Now" tile. State changes go out at once, text-only updates at
// most every settings.liveUpdateMs.
let liveState: LiveState | null = null
let liveTimer: number | undefined
let livePending: string | null = null
let livePageSent = false
function live(state: LiveState, text: string) {
  // the first report of this page tells the background it's a new page (its badge starts fresh)
  const newPage = !livePageSent
  livePageSent = true
  const send = (t: string) => ext({ type: 'live', state, text: t, newPage }).catch(() => undefined)
  if (state !== liveState) {
    liveState = state
    clearTimeout(liveTimer)
    liveTimer = undefined
    livePending = null
    send(text)
    return
  }
  livePending = text
  liveTimer ??= window.setTimeout(() => {
    liveTimer = undefined
    if (livePending !== null && liveState === state) send(livePending)
    livePending = null
  }, settings?.liveUpdateMs ?? 0)
}

// Engine progress → indicator, popup and console (download percentages only every quarter).
onProgress(text => {
  updateStatus(text + raceNote)
  live('compiling', text)
  const pct = text.match(/\((\d+)%\)$/)
  if (!pct || Number(pct[1]) % 25 === 0) log(text)
})
const mirrorProgress = (text: string) => {
  updateStatus(text)
  live(compiling ? 'compiling' : 'loading', text)
}

// Settings changed in the popup: apply now; a new chip position is shown for a moment.
onSettings(next => {
  const moved = next.statusPosition !== settings?.statusPosition || next.statusFallbackPosition !== settings?.statusFallbackPosition || next.statusX !== settings?.statusX || next.statusY !== settings?.statusY
  settings = next
  configureStatus(next, savePosition)
  if (moved && mode === 'local') previewStatus(next.previewMs)
})
const savePosition = (x: number, y: number) => ext({ type: 'updateSettings', patch: { statusPosition: 'custom', statusX: x, statusY: y } }).catch(() => undefined)
let lastCompile: { status: string; passes: string[]; errors: number; main: string; log: string; ms: number } | null = null

// Debug hook (also handy in the browser console): what the last local compile did.
;(window as any).__localeaf = {
  lastCompile: () => lastCompile,
  docTypes: () => mirror?.docTypes() ?? {},
  ...(__TEST_HOOKS__ ? { debugAbortEngine: () => ext({ type: 'debugAbort' }) } : {}),
  mirrorPaths: () => (mirror ? [...mirror.entities.keys()].map(id => mirror!.pathOf(id)).filter(Boolean).sort() : []),
}

onEditorSocket(socket => {
  // The editor's acks tell us which version of each doc the server has; the mirror must reach it
  // before we compile (the compile barrier).
  socket.on('otUpdateApplied', (u: { doc?: string; v?: number }) => {
    if (u?.doc && typeof u.v === 'number') editorVersions.set(u.doc, Math.max(editorVersions.get(u.doc) ?? 0, u.v + 1))
  })
})

async function start() {
  await whenDomReady()
  // only the editor has a project; elsewhere (project list, settings, …) LocaLeaf stays out of the way: no
  // mirror, no badge
  const id = getMeta('ol-project_id')
  if (!id) {
    log('not a project page: nothing to do')
    return
  }
  projectId = id
  let hello: HelloReply
  try {
    hello = await ext<HelloReply>({ type: 'hello', projectId })
  } catch (e: any) {
    if (e?.message !== OFF_HERE) throw e
    log(`${OFF_HERE}: nothing to do`)
    return
  }
  settings = hello.settings
  mode = hello.mode
  configureStatus(settings, savePosition)
  log(`mode: ${mode}`)
  if (mode !== 'local') {
    live('off', 'this project compiles on the server (switched off for it)')
    return
  }
  live('loading', 'loading the project')
  await whenIo()
  mirror = new ProjectMirror(projectId, getMeta('ol-wsUrl') ?? '', settings, log, mirrorProgress)
  mirror.ready.then(() => {
    if (!compiling) live('idle', 'project loaded, ready to compile')
    noticeTexLiveYear(hello.texliveYear)
  }, e => { log('mirror failed to start', e); live('idle', `couldn't load the project: ${e?.message ?? e}`) })
}

window.fetch = async function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input), location.href)
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
  if (url.origin !== location.origin) return originalFetch(input, init)

  if (url.pathname.startsWith(OUTPUT_PREFIX)) return store.respond(url.pathname, header(input, init, 'Range'))

  const tree = treeChange(url, method)
  if (tree) return trackTreeChange(tree, input, init)

  const m = url.pathname.match(/^\/project\/([^/]+)\/(compile|compile\/stop|output|sync\/code|sync\/pdf)$/)
  if (!m) return originalFetch(input, init)
  await helloDone.catch(() => undefined)
  if (mode !== 'local' || !mirror || m[1] !== projectId) return originalFetch(input, init)

  const action = m[2]
  if (action === 'compile' && method === 'POST') {
    if (serverOnly) {
      const t = performance.now()
      const res = await serverCompile(input, init, serverOnly)
      ext({ type: 'status', state: 'fallback', detail: serverOnly, projectId, ms: performance.now() - t }).catch(() => undefined)
      return res
    }
    return handleCompile(input, init)
  }
  if (action === 'compile/stop' && method === 'POST' && early && !compiling) {
    // only the early compile runs (Overleaf hadn't asked yet): stop it; the server's stop goes through as usual
    log('stop requested during the early compile')
    await ext({ type: 'stop' }).catch(() => undefined)
    knownEpoch = null
  }
  if (action === 'compile/stop' && method === 'POST' && compiling) {
    log('stop requested')
    const run = compiling
    run.stopped = true
    await ext({ type: 'stop' }).catch(() => undefined)
    knownEpoch = null
    // racing: the server is compiling the same request, stop it too
    return run.server ? originalFetch(input, init) : json({})
  }
  if (action === 'output' && method === 'DELETE') {
    await ext({ type: 'clear', projectId }).catch(() => undefined)
    return new Response(null, { status: 204 })
  }
  if ((action === 'sync/code' || action === 'sync/pdf') && url.searchParams.get('clsiserverid') === 'olr-local') {
    const build = store.latest(projectId)
    if (!build) return json(action === 'sync/code' ? { pdf: [] } : { code: [] })
    return json(action === 'sync/code' ? await syncFromCode(build, url.searchParams) : await syncFromPdf(build, url.searchParams))
  }
  return originalFetch(input, init)
}

async function handleCompile(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const t0 = performance.now()
  earlyLead = earlyStarted === null ? null : t0 - earlyStarted
  earlyStarted = null
  const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}')
  const state: LocalRun = { stopped: false, abandoned: false, lost: false, server: null }
  compiling = state
  beginStatus('compiling locally', settings?.statusDelayMs ?? 0)
  live('compiling', 'compiling locally')
  // A local compile that runs past the limit is stopped and compiled on the server instead.
  const limitS = settings?.localTimeoutSeconds ?? 0
  let timer: number | undefined
  const tooLong = new Promise<never>((_, reject) => {
    if (limitS > 0) timer = window.setTimeout(() => {
      state.abandoned = true
      ext({ type: 'stop' }).catch(() => undefined)
      knownEpoch = null
      reject(new Fallback(`the local compile took longer than ${limitS} s`))
    }, limitS * 1000)
  })
  const local = Promise.race([compileLocally(state, t0, body), tooLong])
  // the local compile may outlive this request (it lost a race and keeps warming up in the background)
  const done = () => {
    clearTimeout(timer)
    if (compiling === state) compiling = null
  }
  local.then(done, done)
  try {
    // Until a local compile has finished in this tab (engine starting, first build, downloads), the server
    // may race it; see settings.raceWhileCold.
    if (!settings?.raceWhileCold || localWarm) return await local
    const winner = await raceCompiles(local, () => raceServer(state, input, init), settings.raceHeadStartMs)
    if (winner.from === 'local') stopRacingServer(state, init)
    else serverWon(state, t0)
    return winner.value
  } catch (e: any) {
    knownEpoch = null
    if (state.stopped) {
      live('idle', 'compile stopped')
      log(`compile stopped after ${Math.round(performance.now() - t0)} ms`)
      return json({ status: 'terminated', outputFiles: [], pdfCachingMinChunkSize: 0, validationProblems: null })
    }
    log('local compile failed:', e)
    if (settings?.fallbackToServer === false && !(e instanceof Fallback)) throw e
    ext({ type: 'status', state: 'fallback', detail: String(e?.message ?? e), projectId, ms: performance.now() - t0 }).catch(() => undefined)
    showToast(`Compiled on the server: ${e?.message ?? e}`, settings?.toastMs)
    return serverCompile(input, init, String(e?.message ?? e))
  } finally {
    raceNote = ''
    finishStatus()
  }
}

/** The server's side of a race: the original request, abortable if the local compile wins. */
async function raceServer(state: LocalRun, input: RequestInfo | URL, init: RequestInit | undefined): Promise<Response> {
  const controller = new AbortController()
  state.server = controller
  raceNote = ' · also on the server'
  updateStatus('compiling locally · also on the server')
  live('compiling', 'LocaLeaf is warming up: compiling locally and on the server, whichever is first')
  log(`local compile not done after ${settings?.raceHeadStartMs} ms while warming up: compiling on the server too`)
  const signal = init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal
  const res = await originalFetch(input, { ...init, signal })
  if (!res.ok) throw new Error(`the server answered ${res.status}`)
  // Only a finished PDF counts as the server winning. Answers like "compile-in-progress" or
  // "too-recently-compiled" (a 200 with no output) would otherwise beat the local PDF and show only that message.
  const status = (await res.clone().json().catch(() => null))?.status
  if (status !== 'success') throw new Error(`the server answered "${status ?? 'no status'}"`)
  return res
}

/** The local compile won the race: the server needn't finish. */
function stopRacingServer(state: LocalRun, init: RequestInit | undefined) {
  if (!state.server) return
  state.server.abort()
  state.server = null
  log('local compile was first: stopping the server compile')
  originalFetch(`/project/${projectId}/compile/stop`, { method: 'POST', headers: init?.headers }).catch(() => undefined)
}

/** The server won the race: its PDF is shown; the local compile keeps going to get fast compiles ready. */
function serverWon(state: LocalRun, t0: number) {
  state.lost = true
  state.server = null
  const ms = performance.now() - t0
  log(`the server was first (${Math.round(ms)} ms) while LocaLeaf warms up; the local compile continues in the background`)
  ext({ type: 'status', state: 'fallback', detail: 'the server was faster while LocaLeaf warmed up', projectId, ms }).catch(() => undefined)
  live('compiling', 'PDF from the server; getting fast local compiles ready in the background')
}

async function compileLocally(state: LocalRun, t0: number, body: any): Promise<Response> {
  {
    // A mirror that failed to start or lost its connection (server hiccup, idle disconnect) is reconnected
    // before anything waits on it.
    await mirror!.ready.catch(() => restartMirror())
    if (mirror!.broken) await restartMirror()
    const compiler = mirror!.project.compiler as Compiler
    if (!SUPPORTED.includes(compiler)) throw new Fallback(`compiler "${compiler}" isn't supported locally`)
    const main = body.rootResourcePath || (body.rootDoc_id && mirror!.pathOf(body.rootDoc_id))
    if (!main) throw new Fallback('no main document')
    phase('waiting for your latest edits to reach LocaLeaf')
    await barrier()
    const options: CompileOptions = { main, compiler, draft: !!body.draft, stopOnFirstError: !!body.stopOnFirstError }
    lastOptions = options
    if (state.abandoned) throw new Error('abandoned after the time limit')
    // An early compile still on its way: let it finish first, so this compile's sync is the last word on the
    // texts it overrode (its outcome doesn't matter; the engine compares by content).
    await early?.done
    if (state.stopped || state.abandoned) throw new Error('stopped while the early compile ran')
    const result = await compileWithEngine(options)
    if (state.stopped) throw new Error('stopped') // finished anyway (e.g. it was still queued): discard it
    if (result.missingFonts.length && settings?.serverOnMissingFonts) {
      serverOnly = `fonts not available locally: ${result.missingFonts.join(', ')}`
      throw new Fallback(serverOnly)
    }
    if (result.needsShellEscape && settings?.serverOnShellEscape) {
      serverOnly = 'the document runs external programs (shell escape, e.g. minted), which local compiles can\'t'
      throw new Fallback(serverOnly)
    }
    if (result.missingPackages.length && settings?.serverOnMissingPackages) {
      serverOnly = `packages not available locally: ${result.missingPackages.join(', ')}`
      throw new Fallback(serverOnly)
    }
    const build = store.add(projectId, result)
    localWarm = true
    lastCompile = { status: result.status, passes: result.passes, errors: result.errors, main, ms: result.ms, log: new TextDecoder().decode(result.files['output.log'] ?? new Uint8Array()) }
    if (state.lost) {
      // the server's PDF is already shown; this build only warmed the engine up
      log(`local build of ${main} finished in the background: ${result.status}, ${result.passes.length} passes, ${Math.round(performance.now() - t0)} ms; compiles are local from now on`)
      if (!compiling || compiling === state) live('idle', 'fast local compiles ready (the first PDF came from the server)')
      return json(compileResponse(store, build, result))
    }
    live('idle', `last compile: ${result.status === 'success' ? 'done' : result.status}${result.errors ? `, ${result.errors} error${result.errors > 1 ? 's' : ''}` : ''}, ${(result.ms / 1000).toFixed(1)} s (local)`)
    const lead = earlyLead === null ? '' : result.cached ? `; started on the click, ${Math.round(earlyLead)} ms before Overleaf asked` : '; the early compile wasn\'t reusable (other text or options), compiled normally'
    log(`compiled ${main} locally: ${result.status}, ${result.passes.length} passes, engine ${Math.round(result.ms)} ms, total ${Math.round(performance.now() - t0)} ms${result.cached ? ' (unchanged)' : ''}${lead}`)
    ext({ type: 'status', state: 'local', detail: `last compile ${result.status} in ${(result.ms / 1000).toFixed(1)} s`, projectId, ms: performance.now() - t0, cached: result.cached }).catch(() => undefined)
    return json(compileResponse(store, build, result))
  }
}

class Fallback extends Error {}

/** A step of the local compile: shown in the chip and the popup, and logged. */
function phase(text: string) {
  updateStatus(text)
  live('compiling', text)
  log(text)
}

/** The original compile request to the server, with the popup's live status following it. */
async function serverCompile(input: RequestInfo | URL, init: RequestInit | undefined, why: string): Promise<Response> {
  const t = performance.now()
  live('server', `compiling on the server: ${why}`)
  try {
    return await originalFetch(input, init)
  } finally {
    live('idle', `last compile: on the server, ${((performance.now() - t) / 1000).toFixed(1)} s (${why})`)
  }
}

/** Output can differ slightly between TeX Live releases: say so once if the project's server image isn't ours. */
function noticeTexLiveYear(local: number) {
  const image = mirror?.project.imageName ?? ''
  const year = Number(image.match(/(?:19|20)\d\d/)?.[0])
  if (year && year !== local) {
    log(`project image ${image} vs local TeX Live ${local}`)
    showToast(`this project uses TeX Live ${year} on the server; local compiles use TeX Live ${local}, so the output can differ slightly.`, settings?.toastMs)
  }
}

/** `overrides` (doc id → text): an early compile of text the server hasn't confirmed. It isn't retried: if the
 *  engine restarted or another tab synced meanwhile, the real request's normal compile follows anyway. */
async function compileWithEngine(options: CompileOptions, overrides?: ReadonlyMap<string, string>): Promise<CompileResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (mirror!.broken) await restartMirror()
    const { sync, commit } = mirror!.takeSync(knownEpoch === null, overrides)
    if (!overrides) phase(sync.writes.length ? `sending ${sync.writes.length} file${sync.writes.length > 1 ? 's' : ''} to the TeX engine` : 'handing the compile to the TeX engine')
    let reply: CompileReply
    try {
      reply = await ext<CompileReply>({ type: 'compile', projectId, clientId, sync, options, expectEpoch: knownEpoch })
    } catch (e: any) {
      // The engine crashed (e.g. out of memory) and was restarted: try once more on the fresh engine.
      if (attempt === 0 && !overrides && /engine crashed and was restarted/.test(String(e?.message))) {
        log(String(e.message))
        knownEpoch = null
        continue
      }
      throw e
    }
    if (reply.kind === 'epochMismatch') {
      knownEpoch = null
      if (overrides) throw new Error('the engine changed hands meanwhile')
      continue
    }
    commit()
    knownEpoch = reply.epoch
    return reply.result
  }
  throw new Error('the engine restarted during the compile')
}

// ---- Early compile (settings.earlyCompile) ----
// Overleaf sends a compile request only after the server confirmed your latest edits (a round trip, and the edits
// themselves wait until the click). On the click or shortcut we compile the editor's text right away. When the
// request comes, the normal path syncs the server-confirmed text: the engine compares by content, so the same
// text gives this result at once and any difference compiles again. The early result itself is never shown.

/** The options of the last compile request: an early compile assumes the next one asks the same. */
let lastOptions: CompileOptions | null = null
let early: { started: number; done: Promise<void> } | null = null
/** When the last early compile started, until the next compile request takes it (for the log). */
let earlyStarted: number | null = null
/** How long the early compile ran before Overleaf's request came (for the log), or null if there was none. */
let earlyLead: number | null = null

function overleafStore(): { get(key: string): unknown } | null {
  let o: any = window
  for (const part of overleafPage.store.split('.')) o = o?.[part]
  return typeof o?.get === 'function' ? o : null
}

function compileIntent() {
  if (!settings?.earlyCompile || mode !== 'local' || !mirror || mirror.broken || !localWarm || serverOnly || compiling || early || !lastOptions) return
  const s = overleafStore()
  const docId = s?.get(overleafPage.openDocKey)
  const text = (s?.get(overleafPage.editorViewKey) as any)?.state?.doc?.toString?.()
  if (typeof docId !== 'string' || typeof text !== 'string' || !mirror.hasDoc(docId)) return
  // nothing the server doesn't have yet: Overleaf asks right away and the engine has the project already
  if (text === mirror.docText(docId)) return
  log('compile clicked: compiling the editor\'s text before the server confirmed it')
  live('compiling', 'compiling locally')
  const started = performance.now()
  const done = compileWithEngine({ ...lastOptions, early: true }, new Map([[docId, text]]))
    .then(r => log(`early compile: ${r.status}, engine ${Math.round(r.ms)} ms`), e => { knownEpoch = null; log('early compile failed (the normal compile follows):', e) })
    .finally(() => {
      if (early === run) early = null
      if (!compiling) live('idle', 'ready to compile')
    })
  const run = { started, done }
  early = run
  earlyStarted = started
}

const isCompileKey = (e: KeyboardEvent) => !e.shiftKey && !e.altKey && Object.entries(overleafPage.compileKeys).some(([mod, keys]) => (e as any)[mod] && (keys as string[]).includes(e.key))
document.addEventListener('keydown', e => { if (isCompileKey(e)) compileIntent() }, true)
document.addEventListener('click', e => { if ((e.target as Element | null)?.closest?.(overleafPage.compileButton)) compileIntent() }, true)
window.addEventListener(overleafPage.recompileEvent, compileIntent)

// ---- Quick auto compile (settings.autoCompileAfterMs) ----
// Overleaf's Auto compile waits until no edit came for 2.5 s, at most 5 s, because a server compile must not start
// before the edit reached the server. Compiling locally, we ask for the compile after a short pause instead, the way
// its own shortcuts do; with the early compile it starts on the editor's text at once. Overleaf's own auto compile
// still fires later and gets the cached result.
let autoTimer: ReturnType<typeof setTimeout> | undefined
function overleafAutoCompileOn(): boolean {
  try { return JSON.parse(localStorage.getItem(overleafPage.autoCompileKey + projectId) ?? 'false') === true } catch { return false }
}
window.addEventListener(overleafPage.docChangedEvent, () => {
  clearTimeout(autoTimer)
  const ms = settings?.autoCompileAfterMs ?? 0
  if (ms <= 0) return
  autoTimer = setTimeout(() => {
    if (mode !== 'local' || !mirror || mirror.broken || !localWarm || serverOnly || compiling || !overleafAutoCompileOn()) return
    window.dispatchEvent(new CustomEvent(overleafPage.recompileEvent))
  }, ms)
})

async function restartMirror() {
  log('mirror lost track of the project, reconnecting')
  mirror!.close()
  mirror = new ProjectMirror(projectId, getMeta('ol-wsUrl') ?? '', settings!, log, mirrorProgress)
  knownEpoch = null
  await mirror.ready
}

type TreeChange =
  | { kind: 'rename' | 'move'; id: string }
  | { kind: 'delete'; id: string }
  | { kind: 'newDoc' | 'newFolder' }
  | { kind: 'upload'; folderId: string | null }

/** Overleaf's file tree requests (services/web EditorRouter / UploadsRouter). */
function treeChange(url: URL, method: string): TreeChange | null {
  const p = url.pathname
  let m = p.match(/^\/project\/([^/]+)\/(?:doc|file|folder)\/([^/]+)\/(rename|move)$/)
  if (m && method === 'POST' && m[1] === projectId) return { kind: m[3] as 'rename' | 'move', id: m[2] }
  m = p.match(/^\/project\/([^/]+)\/(?:doc|file|folder)\/([^/]+)$/)
  if (m && method === 'DELETE' && m[1] === projectId) return { kind: 'delete', id: m[2] }
  m = p.match(/^\/project\/([^/]+)\/(doc|folder)$/)
  if (m && method === 'POST' && m[1] === projectId) return { kind: m[2] === 'doc' ? 'newDoc' : 'newFolder' }
  m = p.match(/^\/Project\/([^/]+)\/upload$/i)
  if (m && method === 'POST' && m[1] === projectId) return { kind: 'upload', folderId: url.searchParams.get('folder_id') }
  return null
}

/** File tree requests still in flight: Overleaf updates its tree before the server answers, so a compile can
 *  start before the change reached us. The barrier waits for these. */
const treeRequests = new Set<Promise<unknown>>()

/** Passes the request on and, once it succeeded, applies the change to the mirror right away. */
function trackTreeChange(change: TreeChange, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const p = applyTreeChange(change, input, init)
  const settled = p.catch(() => undefined).finally(() => treeRequests.delete(settled))
  treeRequests.add(settled)
  return p
}

async function applyTreeChange(change: TreeChange, input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const res = await originalFetch(input, init)
  if (!res.ok || !mirror) return res
  try {
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {}
    if (change.kind === 'rename' && body.name) mirror.rename(change.id, body.name)
    else if (change.kind === 'move' && body.folder_id) mirror.move(change.id, body.folder_id)
    else if (change.kind === 'delete') mirror.remove(change.id)
    else {
      const data = await res.clone().json()
      if (change.kind === 'newDoc' && data?._id) mirror.addDoc(body.parent_folder_id, data)
      else if (change.kind === 'newFolder' && data?._id) mirror.addFolder({ ...data, docs: [], fileRefs: [], folders: [] }, body.parent_folder_id)
      else if (change.kind === 'upload' && data?.entity_id) mirror.expect(data.entity_id)
    }
    log(`file tree: ${change.kind} applied`)
  } catch (e) {
    log('could not apply a file tree change to the mirror', e)
  }
  return res
}

/** Waits until the mirror has every doc version the editor knows the server has. */
async function barrier() {
  const deadline = performance.now() + (settings?.barrierTimeoutMs ?? 0)
  if (treeRequests.size) await Promise.race([Promise.all([...treeRequests]), new Promise(r => setTimeout(r, Math.max(0, deadline - performance.now())))])
  await mirror!.waitForTree(deadline)
  for (const [doc, v] of editorVersions) {
    while (mirror!.hasDoc(doc) && (mirror!.docVersion(doc) ?? v) < v) {
      if (performance.now() > deadline) {
        log(`mirror behind on ${doc}, fetching it again`)
        await mirror!.refreshDoc(doc)
        break
      }
      await new Promise(r => setTimeout(r, 5))
    }
  }
  // history-ot docs whose update arrived but whose new text isn't fetched yet
  await mirror!.settle()
}

function header(input: RequestInfo | URL, init: RequestInit | undefined, name: string): string | null {
  const h = init?.headers ?? (input instanceof Request ? input.headers : undefined)
  if (!h) return null
  if (h instanceof Headers) return h.get(name)
  if (Array.isArray(h)) return h.find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1] ?? null
  const key = Object.keys(h).find(k => k.toLowerCase() === name.toLowerCase())
  return key ? (h as Record<string, string>)[key] : null
}

function json(data: unknown): Response {
  return new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } })
}

// Links to output files ("Other logs and files") are navigations, which fetch() doesn't see.
document.addEventListener('click', event => {
  const a = (event.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null
  if (!a) return
  const u = new URL(a.href, location.href)
  if (u.origin !== location.origin || !u.pathname.startsWith(OUTPUT_PREFIX)) return
  const hit = store.lookup(u.pathname)
  if (!hit) return
  event.preventDefault()
  const link = document.createElement('a')
  link.href = store.blobUrl(hit.build, hit.name)
  link.download = hit.name
  link.click()
}, true)
