// Engine worker: TeX Live 2026 in WebAssembly (texlyre-busytex), driven by our own latexmk-like loop.
// Classic worker (busytex's scripts use importScripts). One instance serves all projects, but only the project being
// worked on has its files in the in-memory FS: TeX can read any absolute path, so the others (possibly of other sites)
// wait in memory (activate()). A project keeps its files between compiles, so recompiles only write what changed.
import type { CompileMessage, CompileResult, EngineSettings, FromWorker, SyncMessage, ToWorker } from './protocol'
import { kpseFormat, packageFiles } from './ctan'
import { FormatCache, type CompileContext } from './format-cache'
import { isSafeEngineProjectId, isSafePath } from '../shared/safe-path'
import { ASSET_CACHE, assetCacheKey, readParts } from './assets'
import { applyDraft, bibtexKey, countErrors, dirname, extname, fontKey, hashBytes, joinPath, missingFiles, missingFonts, missingPackages, needsShellEscape, packageServerKey, sameSnapshot, skipLookup } from './latexmk'

// Typed loosely: the project compiles with the DOM lib, not WebWorker.
declare const self: {
  BusytexPipeline: any
  importScripts(...urls: string[]): void
  postMessage(msg: unknown, transfer?: Transferable[]): void
  onmessage: ((e: MessageEvent<ToWorker>) => void) | null
  fetch: typeof fetch
  location: { href: string }
}

const PROJECTS_ROOT = '/home/web_user/olr'
const JOB = 'output'

interface ProjectState {
  /** path → hash of every source file the page sent. */
  sources: Map<string, string>
  /** Raw main-file bytes (draft mode rewrites the copy in the FS). */
  rawSources: Map<string, Uint8Array>
  dirty: boolean
  lastKey: string | null
  lastResult: CompileResult | null
  toolKeys: { biber?: string; bibtex?: string; makeindex?: string }
  lastUsed: number
  /** Bumped whenever the sources change or the project compiles (background work checks it). */
  version: number
  /** An early compile's background follow-up (fast preamble), started once a real request reuses its result. */
  afterEarly?: () => void
  /** The project's folder (relative path → bytes) while another project is active. */
  stash?: Map<string, Uint8Array>
}

let pipeline: any = null
let Module: any = null
let settings: EngineSettings
let remoteEndpoint = ''
let initTime = 0
let fontIndexUrl = ''
let fontIndex: Promise<{ names: Record<string, string[]> } | null> | null = null
let ctanMirror = ''
let texliveIndexUrl = ''
/** config/texlive-files.json: file → TeX Live package, the kpathsea formats whose files are all listed, and each
 *  package archive's sha512. */
interface TexliveIndex { files: Record<string, string>; formats: number[]; /** package → sha512 of its archive */ checksums?: Record<string, string> }
let texliveIndex: Promise<TexliveIndex | null> | null = null
/** Names whose package-server lookup was answered locally this compile (not in TeX Live's file list). */
const skipped = new Set<string>()
/** Names asked of the package server even though the file list lacks them (it can be older than the server). */
const askAnyway = new Set<string>()
/** "<format>/<name>" → when the package server last answered 404; kept across sessions (rememberMissesDays). */
const misses = new Map<string, number>()
let missesChanged = false
/** Per package server: another server has other files. */
const missesKey = () => `remote:misses:${remoteEndpoint}`
/** The engine's memory as it is between runs. Every run restores it, so it's taken once (64 MB, ~80 ms to copy). */
let memHeader: Uint8Array | null = null
/** TeX Live packages already fetched from CTAN and registered with kpathsea (per worker lifetime). */
const ctanPackages = new Map<string, Promise<TarEntryLike[]>>()
type TarEntryLike = { path: string; bytes: Uint8Array }
const projects = new Map<string, ProjectState>()
/** Requests being handled, and when the last one ended: background work (preamble formats) waits for idle time. */
let inFlight = 0
let lastRequestEnd = 0
/** Names asked of the package server while a preamble dump runs (files the preamble looked for and didn't find). */
let lookupRecord: Set<string> | null = null

const post = (msg: FromWorker, transfer: Transferable[] = []) => self.postMessage(msg, transfer)
const enc = new TextEncoder()
const dec = new TextDecoder()

self.onmessage = async ({ data }: MessageEvent<ToWorker>) => {
  inFlight++
  try {
    if (data.type === 'init') {
      fontIndexUrl = data.fontIndexUrl
      texliveIndexUrl = data.texliveIndexUrl
      ctanMirror = data.ctanMirror
      await init(data.basePath, data.bundles, data.remoteEndpoint, data.settings, data.partsFile)
    }
    else if (data.type === 'sync') await sync(data)
    else if (data.type === 'compile') {
      const result = await compile(data)
      post({ type: 'compiled', id: data.id, result }, Object.values(result.files).map(f => f.buffer as ArrayBuffer))
      persistCaches().catch(e => post({ type: 'print', text: `saving caches failed: ${e}` })) // after replying
      if (settings.rememberMissesDays > 0) saveMisses().catch(e => post({ type: 'print', text: `saving package-server misses failed: ${e}` }))
      if (pendingBuildSave) {
        const id = pendingBuildSave
        pendingBuildSave = null
        saveBuild(id).catch(e => post({ type: 'print', text: `saving the build failed: ${e}` }))
      }
    } else if (data.type === 'debugChangedFiles' && __TEST_HOOKS__) {
      const out: string[] = []
      const walk = (dir: string) => {
        for (const name of Module.FS.readdir(dir) as string[]) {
          if (name === '.' || name === '..') continue
          const full = joinPath(dir, name)
          if (full.startsWith(PROJECTS_ROOT) || full.startsWith('/dev') || full.startsWith('/proc')) continue
          const st = Module.FS.stat(full)
          if (Module.FS.isDir(st.mode)) walk(full)
          else if (st.mtime.getTime() > initTime) out.push(`${full} ${st.size}`)
        }
      }
      walk('/')
      post({ type: 'print', text: `CHANGED ${JSON.stringify(out)}` })
      post({ type: 'cleared', projectId: '' })
    } else if (data.type === 'debugAbort' && __TEST_HOOKS__) {
      // Wipe the module's memory: every later TeX run dies with a RuntimeError, as after an out-of-memory abort.
      Module.HEAPU8.fill(0)
      post({ type: 'cleared', projectId: '' })
    } else if (data.type === 'clear') {
      clear(data.projectId)
      post({ type: 'cleared', projectId: data.projectId })
    }
  } catch (err: any) {
    post({ type: 'error', id: (data as any).id, message: String(err?.stack ?? err) })
  } finally {
    inFlight--
    lastRequestEnd = performance.now()
  }
}

/** Runs one TeX Live program in the current directory. A crashed run leaves the WASM memory broken for every later
 *  run, so the memory is restored before the error goes on. */
function runProgram(cmd: string[], logPath: string) {
  memHeader ??= Module.HEAPU8.slice(0, pipeline.mem_header_size)
  const logs: any[] = []
  try {
    pipeline._run_cmd(Module, Module.FS, cmd, [], 'silent', logPath, `${JOB}.blg`, `${JOB}.aux`, `${JOB}.bbl`, memHeader, logs)
  } catch (err) {
    Module.HEAPU8.fill(0)
    Module.HEAPU8.set(memHeader)
    throw err
  }
  return logs[0]
}

const formats = new FormatCache({
  get FS() { return Module.FS },
  run: (cmd, logPath) => { runProgram(cmd, logPath) },
  get baseFormat() { return pipeline.fmt.pdftex as string },
  get sideFiles() { return [pipeline.missfontlog as string] },
  settings: () => settings,
  recordLookups: () => {
    // busytex answers names it already knows are missing without asking: forget them for the dump, so every
    // lookup the preamble makes is recorded, then put them back
    Module.kpse_remote_clear()
    const names = new Set<string>()
    lookupRecord = names
    return () => {
      lookupRecord = null
      if (misses.size) Module.kpse_remote_register_misses([...misses.keys()])
      return names
    }
  },
  sessionFiles: () => [...[...ctanPackages.keys()].map(p => `ctan:${p}`), ...[...askAnyway].map(n => `ask:${n}`)],
  version: id => projects.get(id)?.version ?? -1,
  idleFor: () => (inFlight > 0 ? -1 : performance.now() - lastRequestEnd),
  listFiles: dir => listFiles(dir),
  mkdirP: dir => mkdirP(dir),
  rmTree: dir => rmTree(dir),
  idbGet: key => idbGet(key),
  idbPut: (key, value) => idbPut(key, value),
  idbDelete: key => idbDelete(key),
  print: text => post({ type: 'print', text }),
})

/** Engine files shipped in parts (scripts/build.mjs, engine.json maxAssetMB) are joined again on the fly: a fetch of
 *  the file streams its parts one after the other, gunzipped when the build gzipped them. Files the build left out
 *  (downloaded by the engine host, see assets.ts) come from CacheStorage. Without a parts list (the engine tests use the vendor folder)
 *  nothing changes. */
async function joinSplitAssets(basePath: string, partsFile: string | undefined) {
  if (!partsFile) return
  const parts = await readParts(basePath, partsFile)
  if (!Object.keys(parts).length) return
  const plainFetch = self.fetch.bind(self)
  self.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), self.location.href)
    const name = decodeURIComponent(url.pathname.slice(url.pathname.lastIndexOf('/') + 1))
    const split = url.href.startsWith(new URL(basePath + '/', self.location.href).href) ? parts[name] : undefined
    if (!split) return plainFetch(input, init)
    if (split.download && split.sha256) {
      const key = assetCacheKey(name, split.sha256)
      return caches.open(ASSET_CACHE).then(c => c.match(key)).then(r => r ?? Promise.reject(new Error(`${name} hasn't been downloaded`)))
    }
    const count = split.count ?? 0
    let i = 0
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (i === count) { controller.close(); return }
        const part = await plainFetch(`${url.href}.part${i++}`, init)
        if (!part.ok) throw new Error(`${part.status}: ${part.url}`)
        const bytes = split.gzip ? new Response(part.body!.pipeThrough(new DecompressionStream('gzip'))) : part
        controller.enqueue(new Uint8Array(await bytes.arrayBuffer()))
      },
    })
    return Promise.resolve(new Response(body, { headers: { 'Content-Length': String(split.size) } }))
  }
}

async function init(basePath: string, bundles: string[], remoteEndpoint: string, s: EngineSettings, partsFile?: string) {
  settings = s
  const url = (name: string) => `${basePath}/${name}`
  skipLookupsOutsideTexlive()
  await joinSplitAssets(basePath, partsFile)
  const index = loadTexliveIndex() // in parallel with the engine start
  self.importScripts(url('busytex_biber.js'), url('busytex_pipeline.js'))
  const BusytexPipeline = self.BusytexPipeline
  const bundleJs = bundles.map(b => url(`${b}.js`))
  let versions: Record<string, string> = {}
  pipeline = new BusytexPipeline(
    url('busytex.js'), url('busytex.wasm'), bundleJs, bundleJs, [],
    (text: string) => {
      post({ type: 'print', text })
      // first start: busytex reports loading the TeX Live data ("Preparing... (3/7)")
      if (/^(Preparing|All downloads)/.test(text)) post({ type: 'progress', text: `starting the TeX engine: ${text}` })
    },
    (v: Record<string, string>) => { versions = v },
    true, BusytexPipeline.ScriptLoaderWorker,
    url('biber.js'), url('biber.wasm'), url('biber.data'),
  )
  await pipeline.on_initialized_promise
  Module = await pipeline.Module
  initTime = Date.now()
  Module.ENV.TEXLIVE_REMOTE_ENDPOINT = remoteEndpoint
  setRemote(remoteEndpoint)
  mkdirP(PROJECTS_ROOT)
  texliveIndexLoaded = await index // before the first TeX run: the package-server filter needs it
  await restorePersisted().catch(e => post({ type: 'print', text: `restoring caches failed: ${e}` }))
  if (settings.rememberMissesDays > 0) await restoreMisses().catch(e => post({ type: 'print', text: `restoring package-server misses failed: ${e}` }))
  post({ type: 'ready', versions: Object.fromEntries(Object.entries(versions).map(([k, v]) => [k, String(v).split('\n')[0]])) })
}

function state(projectId: string): ProjectState {
  let st = projects.get(projectId)
  if (!st) {
    st = { sources: new Map(), rawSources: new Map(), dirty: true, lastKey: null, lastResult: null, toolKeys: {}, lastUsed: 0, version: 0 }
    projects.set(projectId, st)
  }
  return st
}

const projectDir = (projectId: string) => joinPath(PROJECTS_ROOT, projectId)

/** Requests come from pages, which aren't trusted with names: one safe segment per project, safe relative paths. */
function checkProject(projectId: unknown): asserts projectId is string {
  if (!isSafeEngineProjectId(projectId)) throw new Error('refused: not a project key')
}
function checkPath(path: unknown): asserts path is string {
  if (!isSafePath(path)) throw new Error(`refused a file path: ${JSON.stringify(String(path).slice(0, 200))}`)
}

/** The project whose files are in the FS. */
let active: string | null = null

/** Puts the project's files into the FS and every other project's into memory, so a compile can't read (by absolute
 *  path, or by listing folders in Lua) another project, of this site or another. Background work of the project
 *  moved out stops at its next check (its version changes). */
function activate(projectId: string) {
  if (active === projectId) return
  const FS = Module.FS
  if (active !== null) {
    const was = projects.get(active)
    const dir = projectDir(active)
    if (was) {
      was.stash = new Map(listFiles(dir).map(p => [p, FS.readFile(joinPath(dir, p)) as Uint8Array]))
      was.version++
    }
    FS.chdir('/')
    rmTree(dir)
    formats.unload(active)
  }
  active = projectId
  const st = projects.get(projectId)
  if (st?.stash) {
    const dir = projectDir(projectId)
    for (const [p, bytes] of st.stash) {
      const full = joinPath(dir, p)
      mkdirP(dirname(full))
      FS.writeFile(full, bytes)
    }
    st.stash = undefined
  }
}

/** SHA-256 of a source file: a page decides what's written, so equal hashes must mean equal content. */
async function sourceHash(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))
  return [...d].map(b => b.toString(16).padStart(2, '0')).join('')
}

async function sync(msg: SyncMessage) {
  const FS = Module.FS
  checkProject(msg.projectId)
  for (const w of msg.writes) checkPath(w.path)
  for (const p of msg.deletes) checkPath(p)
  const root = projectDir(msg.projectId)
  if (!msg.reset && !projects.has(msg.projectId)) {
    // We don't have this project (evicted or never seen): a diff isn't enough.
    post({ type: 'synced', projectId: msg.projectId, needReset: true })
    return
  }
  const fresh = !projects.has(msg.projectId)
  const st = state(msg.projectId)
  activate(msg.projectId)
  const saved = fresh ? await restoreBuild(msg.projectId, st) : null
  st.lastUsed = performance.now()
  mkdirP(root)
  // A full snapshot replaces the source list. Unchanged files aren't rewritten and generated files
  // (.aux, .bbl, …) stay, so the next compile is still incremental.
  const deletes = msg.reset ? [...st.sources.keys()].filter(p => !msg.writes.some(w => w.path === p)) : msg.deletes
  for (const path of deletes) {
    const full = joinPath(root, path)
    if (FS.analyzePath(full).exists) FS.unlink(full)
    st.sources.delete(path)
    st.rawSources.delete(path)
    st.dirty = true
    st.version++
  }
  for (const { path, content } of msg.writes) {
    const bytes = typeof content === 'string' ? enc.encode(content) : content
    const hash = await sourceHash(bytes)
    if (st.sources.get(path) === hash) continue
    const full = joinPath(root, path)
    mkdirP(dirname(full))
    FS.writeFile(full, bytes)
    st.sources.set(path, hash)
    st.rawSources.set(path, bytes)
    st.dirty = true
    st.version++
  }
  // Same sources as when the saved build was made: its result is still valid (PDF right away, no TeX run).
  if (saved?.result && sameSources(st.sources, saved.sources)) {
    st.lastResult = saved.result
    st.lastKey = saved.lastKey
    st.dirty = false
  }
  evictIfNeeded(msg.projectId)
  post({ type: 'synced', projectId: msg.projectId, needReset: false })
}

/** Keeps at most settings.maxProjects projects in the FS, dropping the least recently used. */
function evictIfNeeded(keep: string) {
  const others = [...projects].filter(([id]) => id !== keep).sort((a, b) => a[1].lastUsed - b[1].lastUsed)
  while (others.length && projects.size > Math.max(1, settings.maxProjects)) {
    const [id] = others.shift()!
    if (id === active) { Module.FS.chdir('/'); rmTree(projectDir(id)); active = null }
    projects.delete(id)
    formats.evict(id)
  }
}

function rmTree(dir: string) {
  const FS = Module.FS
  if (!FS.analyzePath(dir).exists) return
  for (const name of FS.readdir(dir) as string[]) {
    if (name === '.' || name === '..') continue
    const full = joinPath(dir, name)
    if (FS.isDir(FS.stat(full).mode)) rmTree(full)
    else FS.unlink(full)
  }
  FS.rmdir(dir)
}

/** Deletes everything except the sources ("Clear cached files" in Overleaf). */
function clear(projectId: string) {
  checkProject(projectId)
  const st = projects.get(projectId)
  if (!st) return
  activate(projectId)
  const root = projectDir(projectId)
  for (const path of listFiles(root)) {
    if (!st.sources.has(path)) Module.FS.unlink(joinPath(root, path))
  }
  st.toolKeys = {}
  st.lastResult = null
  st.dirty = true
  st.version++
  formats.clear(projectId).catch(e => post({ type: 'print', text: `clearing the preamble format failed: ${e}` }))
}

async function compile(msg: CompileMessage): Promise<CompileResult> {
  const t0 = performance.now()
  const FS = Module.FS
  checkProject(msg.projectId)
  checkPath(msg.main)
  const st = state(msg.projectId)
  activate(msg.projectId)
  const root = projectDir(msg.projectId)
  const optionsKey = JSON.stringify([msg.main, msg.compiler, msg.draft, msg.stopOnFirstError])

  if (!st.sources.has(msg.main)) {
    return { status: 'failure', files: {}, passes: [], errors: 0, ms: 0, cached: false, outputDir: '', projectRoot: root, missingFonts: [], missingPackages: [], needsShellEscape: false, message: `main document ${msg.main} not found in project` }
  }
  if (!st.dirty && st.lastKey === optionsKey && st.lastResult) {
    if (!msg.early) {
      st.afterEarly?.()
      st.afterEarly = undefined
    }
    return { ...st.lastResult, files: { ...cloneFiles(st.lastResult.files) }, cached: true, ms: performance.now() - t0 }
  }

  // Main file: draft mode is applied to the copy in the FS only.
  const mainFull = joinPath(root, msg.main)
  FS.writeFile(mainFull, applyDraft(st.rawSources.get(msg.main)!, msg.draft))

  const outDirRel = dirname(msg.main)
  const outDir = joinPath(root, outDirRel)
  const out = (ext: string) => joinPath(outDir, `${JOB}.${ext}`)
  for (const ext of ['pdf', 'xdv', 'synctex.gz', 'log']) if (FS.analyzePath(out(ext)).exists) FS.unlink(out(ext))
  FS.chdir(outDir)

  skipped.clear()
  const passes: string[] = []
  const run = (cmd: string[]) => {
    passes.push(cmd[0])
    post({ type: 'progress', text: cmd[0].includes('latex') ? `TeX pass ${passes.filter(p => p.includes('latex')).length}` : `running ${cmd[0]}` })
    return runProgram(cmd, `${JOB}.log`)
  }

  const texCmd = buildTexCommand(msg)
  const ctx: CompileContext = {
    projectId: msg.projectId, root, main: msg.main, outDir, compiler: msg.compiler, draft: msg.draft, halting: msg.stopOnFirstError,
    sources: [...st.sources.keys()], rawMain: st.rawSources.get(msg.main)!, command: fmt => buildTexCommand(msg, fmt),
  }
  let usedFormat = false
  let converged = false
  const readBytes = (p: string): Uint8Array | null => (FS.analyzePath(p).exists ? FS.readFile(p) : null)
  /** One TeX pass: with the cached preamble when it's usable and the pass checks out, else the normal way. */
  const texPass = async () => {
    const fmt = await formats.usable(ctx)
    if (!fmt) { run(texCmd); return }
    let outcome: { log: string } | { suspect: string } | null = null
    try {
      run(ctx.command(fmt))
      outcome = await formats.afterCachedPass(ctx, readText(out('log')), readBytes(out('pdf')))
    } catch (err) {
      await formats.crashed(ctx, err)
    }
    if (outcome && 'log' in outcome) {
      FS.writeFile(out('log'), outcome.log) // the spliced log, as a normal pass writes it
      usedFormat = true
      return
    }
    passes.pop()
    run(texCmd)
    if (outcome) await formats.judge(ctx, outcome.suspect, readText(out('log')), readBytes(out('pdf')))
  }
  let halted = false
  let fonts: string[] = []
  const triedFonts = new Set<string>()
  const triedFiles = new Set<string>()
  let retriedCapacity = false
  for (let pass = 0; pass < settings.maxPasses; pass++) {
    const before = watchSnapshot(root)
    await texPass()
    let log = readText(out('log'))
    // Right after fetching fonts/packages, a LuaTeX pass occasionally dies with "TeX capacity exceeded" in this
    // WASM build (not reproducible natively). Running the pass again succeeds; a repeat is a real error.
    if (/^! TeX capacity exceeded/m.test(log) && !retriedCapacity) {
      retriedCapacity = true
      const lines = log.split('\n')
      const at = lines.findIndex(l => l.startsWith('! TeX capacity exceeded'))
      post({ type: 'print', text: `TeX capacity exceeded, running the pass again: ${lines.slice(Math.max(0, at - 3), at + 4).join(' | ')}` })
      run(texCmd)
      log = readText(out('log'))
    }
    fonts = missingFonts(log)
    const fetched = settings.fetchMissingFonts && msg.compiler !== 'pdflatex' ? await fetchFonts(fonts.filter(f => !triedFonts.has(f)), outDir) : 0
    fonts.forEach(f => triedFonts.add(f))
    if (fetched > 0) continue // the fonts are in place now: run again
    // A file TeX needed whose lookup was skipped: the file list is out of date, ask the server after all.
    const unskip = missingFiles(log).flatMap(f => [f, `${f}.tex`]).filter(n => skipped.has(n) && !askAnyway.has(n))
    if (unskip.length) {
      unskip.forEach(n => askAnyway.add(n))
      post({ type: 'print', text: `package server: asking for ${unskip.join(', ')} after all (not in the TeX Live file list)` })
      continue
    }
    const missing = missingPackages(missingFiles(log), st.sources.keys()).filter(f => !triedFiles.has(f))
    missing.forEach(f => triedFiles.add(f))
    if (settings.fetchFromCtan && (await provideFromCtan(missing)) > 0) continue
    if (msg.stopOnFirstError && countErrors(log) > 0) {
      halted = true
      break
    }
    const ranTool = await runToolsIfNeeded(st, root, outDir, run)
    if (!ranTool && sameSnapshot(before, watchSnapshot(root))) { converged = true; break }
  }
  if (msg.compiler === 'xelatex' && !halted && FS.analyzePath(out('xdv')).exists) {
    run(['xdvipdfmx', '-o', `${JOB}.pdf`, `${JOB}.xdv`])
  }

  const files: Record<string, Uint8Array> = {}
  for (const name of FS.readdir(outDir) as string[]) {
    if (!name.startsWith(`${JOB}.`)) continue
    const ext = name.slice(JOB.length + 1)
    if (['pdf', 'log', 'synctex.gz', ...settings.outputExtensions].includes(ext)) {
      files[name] = FS.readFile(joinPath(outDir, name))
    }
  }
  if (skipped.size) post({ type: 'print', text: `package server: ${skipped.size} files TeX Live doesn't have not asked for: ${[...skipped].join(", ")}` })
  const finalLog = files[`${JOB}.log`] ? dec.decode(files[`${JOB}.log`]) : ''
  const errors = countErrors(finalLog)
  const packages = missingPackages(missingFiles(finalLog), st.sources.keys())
  const status = halted ? 'stopped-on-first-error' : files[`${JOB}.pdf`] ? 'success' : 'failure'
  const preamble = msg.compiler !== 'pdflatex' || !settings.preambleCache ? undefined : usedFormat ? 'used' : formats.note(msg.projectId)
  const result: CompileResult = { status, files, passes, errors, ms: performance.now() - t0, cached: false, outputDir: outDirRel, projectRoot: root, missingFonts: fonts, missingPackages: packages, needsShellEscape: needsShellEscape(finalLog), ...(preamble ? { preamble } : {}) }
  st.version++
  // An early compile (the page compiles the editor's text before Overleaf asks) mustn't start background work that
  // the real request would then wait for: it starts when the real request reuses this result.
  const after = () => formats.afterCompile(ctx, { success: status === 'success', converged, usedFormat })
  st.afterEarly = msg.early ? after : undefined
  if (!msg.early) after()
  st.dirty = false
  st.lastKey = optionsKey
  st.lastResult = { ...result, files: cloneFiles(files) }
  if (status === 'success') pendingBuildSave = msg.projectId // saved after the reply (see onmessage)
  return result
}

const mb = (bytes: number) => `${(bytes / 1048576).toFixed(1)} MB`

function setRemote(endpoint: string) {
  remoteEndpoint = endpoint.replace(/\/$/, '')
}

/** Downloads every file of the families fontspec asked for into the compile dir, where luaotfload's
 *  rescan ("local entries") and XeTeX find them. Returns how many files were added. */
async function fetchFonts(names: string[], outDir: string): Promise<number> {
  if (!names.length || !remoteEndpoint) return 0
  fontIndex ??= fetch(fontIndexUrl).then(r => (r.ok ? r.json() : null), () => null)
  const index = await fontIndex
  if (!index) return 0
  const files = new Set<string>()
  for (const name of names) for (const f of index.names[fontKey(name)] ?? []) files.add(f)
  let added = 0
  await Promise.all([...files].map(async f => {
    const target = joinPath(outDir, f)
    if (Module.FS.analyzePath(target).exists) return
    const bytes = await fontBytes(f)
    if (!bytes) return
    Module.FS.writeFile(target, bytes)
    added++
  }))
  post({ type: 'progress', text: `fonts: fetched ${added} of ${files.size} files for ${names.join(', ')}` })
  return added
}

/** A font file from the package server, else from its TeX Live package on CTAN; cached across sessions. */
async function fontBytes(file: string): Promise<Uint8Array | null> {
  const format = /\.otf$/i.test(file) ? 47 : 36 // kpathsea: opentype / truetype
  const buf = await cached(`font:${remoteEndpoint}/${file}`, async () => {
    try {
      const res = await fetch(`${remoteEndpoint}/${format}/${encodeURIComponent(file)}`, { signal: AbortSignal.timeout(settings.downloadTimeoutSeconds * 1000) })
      return res.ok ? res.arrayBuffer() : null
    } catch {
      return null
    }
  })
  if (buf) return new Uint8Array(buf)
  if (!settings.fetchFromCtan) return null
  const pkg = (await loadTexliveIndex())?.files[file]
  const entry = pkg ? (await ctanPackage(pkg)).find(e => e.path.endsWith(`/${file}`)) : undefined
  return entry?.bytes ?? null
}

function loadTexliveIndex(): Promise<TexliveIndex | null> {
  texliveIndex ??= (async () => {
    const r = await fetch(texliveIndexUrl)
    if (!r.ok) return null
    const j = await r.json()
    // the file map: "file<TAB>package" lines next to the index (texlive-files.tsv)
    const t = j?.filesTsv ? await fetch(new URL(j.filesTsv, new URL(texliveIndexUrl, self.location.href))) : null
    if (!t?.ok) return null
    const files: Record<string, string> = {}
    for (const line of (await t.text()).split('\n')) {
      const tab = line.indexOf('\t')
      if (tab > 0) files[line.slice(0, tab)] = line.slice(tab + 1)
    }
    return { files, formats: j.formats ?? [], checksums: j.checksums ?? {} }
  })().catch(() => null)
  return texliveIndex
}

let texliveIndexLoaded: TexliveIndex | null = null

/** busytex asks the package server (synchronous XHR: the TeX run waits) for every file kpathsea doesn't find
 *  locally, also ones that can't be there (output.aux, geometry.cfg, …), and forgets the answers when the engine
 *  restarts. At ~40 ms per request that's seconds per first compile. So:
 *  - a file of a fully listed format that TeX Live's file list lacks isn't asked for (answered with status 0, which
 *    busytex doesn't remember as a miss, so asking later still works: see askAnyway);
 *  - the server's real 404s are remembered across sessions for settings.rememberMissesDays. */
function skipLookupsOutsideTexlive() {
  const Base = (self as any).XMLHttpRequest as typeof XMLHttpRequest
  if (!Base) return
  class Filtered extends Base {
    #skip = false
    #key: string | null = null
    open(method: string, url: string | URL, ...rest: any[]) {
      const u = String(url)
      this.#key = remoteEndpoint && u.startsWith(remoteEndpoint + '/') ? packageServerKey(u.slice(remoteEndpoint.length + 1)) : null
      this.#skip = !!this.#key && notInTexlive(this.#key)
      ;(super.open as any)(method, url, ...rest)
    }
    send(body?: any) {
      if (this.#key && lookupRecord) lookupRecord.add(this.#key.slice(this.#key.indexOf('/') + 1))
      if (this.#skip) { skipped.add(this.#key!.slice(this.#key!.indexOf('/') + 1)); return }
      super.send(body)
      if (this.#key && super.status === 404) { misses.set(this.#key, Date.now()); missesChanged = true }
    }
    get status() { return this.#skip ? 0 : super.status }
    get response() { return this.#skip ? null : super.response }
  }
  ;(self as any).XMLHttpRequest = Filtered
}

/** A lookup the package server can't answer: TeX Live's file list says so (see skipLookup). */
function notInTexlive(key: string): boolean {
  return !!texliveIndexLoaded && skipLookup(key, texliveIndexLoaded, askAnyway)
}

async function restoreMisses() {
  const saved = (await idbGet(missesKey())) as Record<string, number> | null
  const keep = Date.now() - settings.rememberMissesDays * 86_400_000
  for (const [key, at] of Object.entries(saved ?? {})) if (at >= keep) misses.set(key, at)
  if (misses.size) Module.kpse_remote_register_misses([...misses.keys()])
}

async function saveMisses() {
  if (!missesChanged) return
  missesChanged = false
  await idbPut(missesKey(), Object.fromEntries(misses))
}

function ctanPackage(pkg: string): Promise<TarEntryLike[]> {
  let p = ctanPackages.get(pkg)
  if (!p) {
    post({ type: 'progress', text: `downloading TeX Live package "${pkg}" from CTAN` })
    p = (async () => packageFiles(ctanMirror, pkg, cached, {
      maxBytes: settings.maxCtanPackageMB * 1024 * 1024,
      maxUnpackedBytes: settings.maxCtanUnpackedMB * 1024 * 1024,
      sha512: (await loadTexliveIndex())?.checksums?.[pkg],
      onRejected: why => post({ type: 'progress', text: `not using TeX Live package "${pkg}" from CTAN: ${why}` }),
      timeoutMs: settings.downloadTimeoutSeconds * 1000,
      onTooLarge: bytes => post({ type: 'progress', text: `skipping TeX Live package "${pkg}": ${(bytes / 1048576).toFixed(0)} MB is over the ${settings.maxCtanPackageMB} MB limit` }),
      onProgress: (loaded, total) => post({ type: 'progress', text: `downloading TeX Live package "${pkg}" from CTAN: ${mb(loaded)}${total ? ` of ${mb(total)} (${Math.round((100 * loaded) / total)}%)` : ''}` }),
    }))().then(entries => {
      for (const e of entries) {
        const name = e.path.slice(e.path.lastIndexOf('/') + 1)
        Module.kpse_remote_register(name, kpseFormat(name), e.bytes)
      }
      post({ type: 'progress', text: `TeX Live package "${pkg}": ${entries.length} files` })
      return entries
    }, () => [])
    ctanPackages.set(pkg, p)
  }
  return p
}

/** Fetches the TeX Live packages that contain these files. Returns how many packages were added. */
async function provideFromCtan(files: string[]): Promise<number> {
  if (!files.length || !ctanMirror) return 0
  const index = (await loadTexliveIndex())?.files
  if (!index) return 0
  const pkgs = new Set(files.map(f => index[f] ?? index[`${f}.tex`]).filter((p): p is string => !!p && !ctanPackages.has(p)))
  const results = await Promise.all([...pkgs].map(p => ctanPackage(p)))
  return results.filter(r => r.length > 0).length
}

// ---- per-project build state that survives engine restarts ----
// The generated files (.aux, .toc, .bbl, fetched fonts …) and tool state of a project's last successful compile,
// so the first compile of a new session runs like a recompile (1-2 passes instead of 3-5). If it fits
// settings.persistBuildMB the output is kept too: reopening an unchanged project gives its PDF without a TeX run.

interface SavedBuild {
  sources: Record<string, string>
  generated: Record<string, Uint8Array>
  toolKeys: ProjectState['toolKeys']
  lastKey: string | null
  result: CompileResult | null
  savedAt: number
}
const BUILD_INDEX = 'build:index'
let pendingBuildSave: string | null = null

function sameSources(a: Map<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(b)
  return keys.length === a.size && keys.every(k => a.get(k) === b[k])
}

async function saveBuild(projectId: string) {
  const st = projects.get(projectId)
  if (!st?.lastResult || !settings.persistBuildMB) return
  const root = projectDir(projectId)
  const budget = settings.persistBuildMB * 1024 * 1024
  const generated: Record<string, Uint8Array> = {}
  let size = 0
  for (const path of listFiles(root)) {
    if (st.sources.has(path) || path.endsWith('.pdf') || path.endsWith('.synctex.gz') || path.endsWith('.xdv')) continue
    const bytes: Uint8Array = Module.FS.readFile(joinPath(root, path))
    size += bytes.length
    generated[path] = bytes
  }
  if (size > budget) return // too big to be worth keeping
  const resultSize = Object.values(st.lastResult.files).reduce((n, f) => n + f.length, 0)
  const saved: SavedBuild = {
    sources: Object.fromEntries(st.sources),
    generated,
    toolKeys: st.toolKeys,
    lastKey: st.lastKey,
    result: size + resultSize <= budget ? st.lastResult : null,
    savedAt: Date.now(),
  }
  await idbPut(`build:${projectId}`, saved)
  // keep only the most recently used projects
  const index: Record<string, number> = ((await idbGet(BUILD_INDEX)) as Record<string, number> | null) ?? {}
  index[projectId] = saved.savedAt
  const ordered = Object.entries(index).sort((a, b) => b[1] - a[1])
  for (const [old] of ordered.slice(settings.persistBuildProjects)) {
    await idbDelete(`build:${old}`)
    delete index[old]
  }
  await idbPut(BUILD_INDEX, index)
  post({ type: 'print', text: `build saved: ${projectId} (${(size / 1048576).toFixed(1)} MB generated${saved.result ? ' + output' : ''})` })
}

async function restoreBuild(projectId: string, st: ProjectState): Promise<SavedBuild | null> {
  if (!settings.persistBuildMB) return null
  const saved = (await idbGet(`build:${projectId}`)) as SavedBuild | null
  if (!saved) return null
  const root = projectDir(projectId)
  for (const [path, bytes] of Object.entries(saved.generated)) {
    const full = joinPath(root, path)
    mkdirP(dirname(full))
    Module.FS.writeFile(full, bytes)
  }
  st.toolKeys = saved.toolKeys ?? {}
  post({ type: 'progress', text: `restored the last build of this project (${Object.keys(saved.generated).length} files)` })
  return saved
}

// ---- caches that survive engine restarts ----
// luaotfload's converted fonts (expensive in WASM: the first LuaLaTeX compile of a new session drops from ~19 s
// to ~3 s with them) and every file the package server delivered. Saved to IndexedDB after compiles, restored
// when the engine starts. (XeTeX's fontconfig keeps its scan in memory only; nothing to keep there.)

const REMOTE_DIR = '/tmp/texlive_remote'
// luaotfload's font name database lives in the read-only bundle (it can't be written back), so only the fonts
const persistDirs = () => [joinPath(pipeline.dir_texmfvar, 'luatex-cache/generic/fonts'), REMOTE_DIR]

const PERSIST_INDEX = 'persist:index'
/** path → "size:mtime" of what IndexedDB has. */
let persisted = new Map<string, string>()

async function persistCaches() {
  if (!settings.persistCacheMB) { post({ type: 'print', text: 'persist: off' }); return }
  const FS = Module.FS
  const budget = settings.persistCacheMB * 1024 * 1024
  let total = 0
  const current: [string, string, number][] = []
  for (const dir of persistDirs()) {
    for (const rel of listFiles(dir)) {
      const path = joinPath(dir, rel)
      const st = FS.stat(path)
      current.push([path, `${st.size}:${st.mtime.getTime()}`, st.size])
    }
  }
  let changed = false
  for (const [path, stamp, size] of current) {
    if (total + size > budget) continue
    total += size
    if (persisted.get(path) === stamp) continue
    const bytes: Uint8Array = FS.readFile(path)
    await cachePut(`persist:${path}`, bytes.slice().buffer)
    persisted.set(path, stamp)
    changed = true
  }
  if (changed) {
    await cachePut(PERSIST_SERVER, new TextEncoder().encode(remoteEndpoint).buffer)
    await cachePut(PERSIST_INDEX, new TextEncoder().encode(JSON.stringify([...persisted])).buffer)
  }
  post({ type: 'print', text: `persist: ${current.length} cache files, ${persisted.size} saved (${(total / 1048576).toFixed(1)} MB)` })
}

/** Which package server the persisted files came from: files of another server (an earlier setting) are never used. */
const PERSIST_SERVER = 'persist:server'

async function restorePersisted() {
  const index = await cacheGet(PERSIST_INDEX)
  if (!index) return
  const server = await cacheGet(PERSIST_SERVER)
  if (!server || new TextDecoder().decode(server) !== remoteEndpoint) {
    post({ type: 'print', text: 'persist: saved caches are from another package server, not used' })
    // their files go too (they'd otherwise keep up to persistCacheMB of storage)
    for (const [path] of JSON.parse(new TextDecoder().decode(index)) as [string, string][]) await idbDelete(`persist:${path}`).catch(() => undefined)
    persisted = new Map()
    await cachePut(PERSIST_INDEX, new TextEncoder().encode('[]').buffer)
    await cachePut(PERSIST_SERVER, new TextEncoder().encode(remoteEndpoint).buffer)
    return
  }
  persisted = new Map(JSON.parse(new TextDecoder().decode(index)))
  let restored = 0
  const failures: Record<string, number> = {}
  let firstFailure = ''
  const entries = [...persisted]
  const bufs = await cacheGetMany(entries.map(([path]) => `persist:${path}`))
  for (const [i, [path, stamp]] of entries.entries()) {
    const buf = bufs[i]
    if (!buf) { persisted.delete(path); continue }
    const bytes = new Uint8Array(buf)
    let step = 'write'
    try {
      if (path.startsWith(REMOTE_DIR + '/')) {
        // KPSE_REMOTE saves "<format>_<name>"; registering puts the file back where TeX looks for it.
        const m = path.slice(REMOTE_DIR.length + 1).match(/^(\d+)_([A-Za-z0-9._-]+)$/)
        if (!m) continue
        step = 'register'
        Module.kpse_remote_register(m[2], Number(m[1]), bytes)
      } else {
        step = 'mkdir'
        mkdirP(dirname(path))
        step = 'write'
        Module.FS.writeFile(path, bytes)
      }
      // luaotfload checks its font caches against the fonts' timestamps: restore the original ones
      step = 'utime'
      const mtime = Number(stamp.split(':')[1])
      Module.FS.utime(path, mtime, mtime)
      restored++
    } catch (e) {
      failures[step] = (failures[step] ?? 0) + 1
      if (!firstFailure) firstFailure = `${step} ${path}: ${e}`
    }
  }
  if (firstFailure) post({ type: 'print', text: `restore failures ${JSON.stringify(failures)}; first: ${firstFailure}` })
  post({ type: 'print', text: `restored ${restored} cached files` })
}

let cacheDb: Promise<IDBDatabase | null> | null = null
function openCacheDb(): Promise<IDBDatabase | null> {
  cacheDb ??= new Promise(resolve => {
    const req = indexedDB.open('olr-engine-cache', 1)
    req.onupgradeneeded = () => req.result.createObjectStore('files')
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => resolve(null)
  })
  return cacheDb
}

async function cacheGet(key: string): Promise<ArrayBuffer | null> {
  const db = await openCacheDb()
  return new Promise(resolve => {
    if (!db) return resolve(null)
    const req = db.transaction('files').objectStore('files').get(key)
    req.onsuccess = () => resolve(req.result ?? null)
    req.onerror = () => resolve(null)
  })
}

/** Several values in one transaction (the engine start restores hundreds of cached files). */
async function cacheGetMany(keys: string[]): Promise<(ArrayBuffer | null)[]> {
  const db = await openCacheDb()
  if (!db || !keys.length) return keys.map(() => null)
  const store = db.transaction('files').objectStore('files')
  return Promise.all(keys.map(key => new Promise<ArrayBuffer | null>(resolve => {
    const req = store.get(key)
    req.onsuccess = () => resolve(req.result ?? null)
    req.onerror = () => resolve(null)
  })))
}

/** Any structured-cloneable value (objects with Uint8Arrays …). */
async function idbGet(key: string): Promise<unknown> {
  return cacheGet(key)
}

async function idbPut(key: string, value: unknown): Promise<void> {
  return cachePut(key, value as ArrayBuffer)
}

async function idbDelete(key: string): Promise<void> {
  const db = await openCacheDb()
  if (!db) return
  return new Promise(resolve => {
    const tx = db.transaction('files', 'readwrite')
    tx.objectStore('files').delete(key)
    tx.oncomplete = () => resolve()
    tx.onerror = () => resolve()
  })
}

async function cachePut(key: string, value: ArrayBuffer): Promise<void> {
  const db = await openCacheDb()
  if (!db) return
  return new Promise(resolve => {
    const tx = db.transaction('files', 'readwrite')
    tx.objectStore('files').put(value, key)
    tx.oncomplete = () => resolve()
    tx.onerror = () => resolve()
  })
}

/** IndexedDB-backed cache in the extension origin (fonts, CTAN archives). */
async function cached(key: string, load: () => Promise<ArrayBuffer | null>): Promise<ArrayBuffer | null> {
  const hit = await cacheGet(key)
  if (hit) return hit
  const value = await load()
  if (value) await cachePut(key, value)
  return value
}

/** The TeX command for a compile pass; fmtPath: a cached preamble format instead of the base one (pdfLaTeX). */
function buildTexCommand(msg: CompileMessage, fmtPath?: string): string[] {
  const fmt = pipeline.fmt
  const common = ['-synctex=1', '--no-shell-escape', '--interaction=batchmode', `-jobname=${JOB}`]
  if (msg.stopOnFirstError) common.push('--halt-on-error')
  const main = msg.main.slice(msg.main.lastIndexOf('/') + 1)
  switch (msg.compiler) {
    case 'pdflatex': return ['pdflatex', ...common, '--output-format=pdf', '--fmt', fmtPath ?? fmt.pdftex, main]
    case 'xelatex': return ['xelatex', ...common, '--no-pdf', '--fmt', fmt.xetex, main]
    case 'lualatex': return ['luahblatex', ...common, '--output-format=pdf', '--fmt', fmt.luahbtex, '--nosocket', main]
  }
}

/** Runs biber / bibtex / makeindex when their inputs changed since they last ran. Returns whether any ran. */
async function runToolsIfNeeded(st: ProjectState, root: string, outDir: string, run: (cmd: string[]) => unknown): Promise<boolean> {
  const FS = Module.FS
  const exists = (p: string) => FS.analyzePath(joinPath(outDir, p)).exists
  const bibHashes = [...st.sources].filter(([p]) => extname(p) === 'bib' || extname(p) === 'bst').map(([p, h]) => `${p}:${h}`).join(',')
  let ran = false

  if (exists(`${JOB}.bcf`)) {
    const key = hashBytes(FS.readFile(joinPath(outDir, `${JOB}.bcf`))) + bibHashes
    if (key !== st.toolKeys.biber || !exists(`${JOB}.bbl`)) {
      await runBiber(st, root, outDir)
      st.toolKeys.biber = key
      ran = true
    }
  } else {
    const auxTexts = listFiles(outDir).filter(p => extname(p) === 'aux').map(p => readText(joinPath(outDir, p)))
    const bk = bibtexKey(auxTexts)
    if (bk !== null) {
      const key = bk + bibHashes
      if (key !== st.toolKeys.bibtex || !exists(`${JOB}.bbl`)) {
        run(['bibtex8', '--8bit', `${JOB}.aux`])
        st.toolKeys.bibtex = key
        ran = true
      }
    }
  }
  if (exists(`${JOB}.idx`)) {
    const key = hashBytes(FS.readFile(joinPath(outDir, `${JOB}.idx`)))
    if (key !== st.toolKeys.makeindex) {
      run(['makeindex', `${JOB}.idx`])
      st.toolKeys.makeindex = key
      ran = true
    }
  }
  return ran
}

/** biber runs in its own WASM module. Unlike busytex's wrapper we keep the project's folder layout,
 *  so \addbibresource{refs/x.bib} resolves, and pass settings.biberArgs. */
async function runBiber(st: ProjectState, root: string, outDir: string) {
  const biber = pipeline.biber
  if (!biber) throw new Error('biber is not available in this engine build')
  const B = await biber.instantiate()
  const work = biber.work_dir as string
  const mk = (dir: string) => { let cur = ''; for (const part of dir.split('/').filter(Boolean)) { cur += '/' + part; if (!B.FS.analyzePath(cur).exists) B.FS.mkdir(cur) } }
  mk(work)
  // Paths relative to the output dir, as biber sees them from the .bcf.
  const rel = (p: string) => outDirRelative(joinPath(root, p), outDir)
  for (const [path] of st.sources) {
    if (extname(path) !== 'bib') continue
    const target = joinPath(work, rel(path))
    if (target.includes('..')) continue
    mk(dirname(target))
    B.FS.writeFile(target, Module.FS.readFile(joinPath(root, path)))
  }
  B.FS.writeFile(joinPath(work, `${JOB}.bcf`), Module.FS.readFile(joinPath(outDir, `${JOB}.bcf`)))
  B.FS.chdir(work)
  biber.last_output = ''
  let code = 0
  try {
    code = B.callMain([biber.bin_biber, '--output-format=bbl', `--outfile=${JOB}.bbl`, ...settings.biberArgs, `${JOB}.bcf`])
  } catch (e: any) {
    code = typeof e?.status === 'number' ? e.status : 1
  }
  const bbl = joinPath(work, `${JOB}.bbl`)
  if (B.FS.analyzePath(bbl).exists) Module.FS.writeFile(joinPath(outDir, `${JOB}.bbl`), B.FS.readFile(bbl))
  const blgPath = joinPath(work, `${JOB}.blg`)
  const blg = B.FS.analyzePath(blgPath).exists ? B.FS.readFile(blgPath) : enc.encode(biber.last_output)
  Module.FS.writeFile(joinPath(outDir, `${JOB}.blg`), blg)
  if (code !== 0) post({ type: 'print', text: `biber exited with ${code}` })
}

function outDirRelative(full: string, outDir: string): string {
  return full.startsWith(outDir + '/') ? full.slice(outDir.length + 1) : full.slice(1)
}

/** Hashes of the files whose change means "run TeX again" (aux, toc, bbl, …), anywhere in the project. */
function watchSnapshot(root: string): Map<string, string> {
  const snap = new Map<string, string>()
  for (const path of listFiles(root)) {
    if (settings.rerunExtensions.includes(extname(path))) snap.set(path, hashBytes(Module.FS.readFile(joinPath(root, path))))
  }
  return snap
}

function listFiles(dir: string, prefix = ''): string[] {
  const FS = Module.FS
  if (!FS.analyzePath(dir).exists) return []
  const out: string[] = []
  for (const name of FS.readdir(dir) as string[]) {
    if (name === '.' || name === '..') continue
    const full = joinPath(dir, name)
    if (FS.isDir(FS.stat(full).mode)) out.push(...listFiles(full, joinPath(prefix, name)))
    else out.push(joinPath(prefix, name))
  }
  return out
}

function mkdirP(dir: string) {
  let cur = ''
  for (const part of dir.split('/').filter(Boolean)) {
    cur += '/' + part
    if (!Module.FS.analyzePath(cur).exists) Module.FS.mkdir(cur)
  }
}

function readText(path: string): string {
  return Module.FS.analyzePath(path).exists ? dec.decode(Module.FS.readFile(path)) : ''
}

function cloneFiles(files: Record<string, Uint8Array>): Record<string, Uint8Array> {
  return Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v.slice()]))
}
