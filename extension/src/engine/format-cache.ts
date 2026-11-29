// Cached preamble formats ("fast preamble", pdfLaTeX only): building, verifying, using and keeping them.
// The TeX side and the pure helpers are in preamble.ts; design and evidence in docs/PREAMBLE.md.
//
// Life of a format:
// 1. After a successful, converged pdfLaTeX compile, and once the engine has been idle for preambleCacheIdleMs,
//    the preamble is dumped into a format (background, one TeX run).
// 2. Verification (background, one TeX run): one cached pass on the same state must reproduce the normal compile
//    exactly: PDF (minus dates and ID), log, every generated file, SyncTeX. Then the project folder is put back.
//    A format that fails is blacklisted for this preamble (with the reason) and never used.
// 3. Every later TeX pass of the project uses the format while nothing it stands for changed (key checks before
//    each pass). A cached pass that looks wrong is run again normally; the format is blamed only if the normal pass
//    doesn't show the same problem (then the document caused it).
// 4. Verified formats are kept in IndexedDB (preambleCacheProjects), so a new session starts fast too.
import type { EngineSettings } from './protocol'
import { applyDraft, dirname, extname, hashBytes, hashText, joinPath } from './latexmk'
import { SETUP_VERSION, comparableLog, comparablePdf, comparableSynctex, dumpSegment, hasBeginDocument, parseDump, pdfProblems, prefixKey, refuseDump, refuseSource, setupLine, spliceLog, suspectLog, type Segment } from './preamble'

/** What the format cache needs from the engine worker. */
export interface Engine {
  FS: any
  /** Runs a TeX Live program in cwd; logPath is the log the run writes (removed first). Restores the engine's memory
   *  and rethrows if the run crashes. */
  run(cmd: string[], logPath: string): void
  /** The base pdfLaTeX format (e.g. /texlive/…/pdflatex.fmt). */
  baseFormat: string
  /** busytex's own side files in the output folder (missfont.log): rewritten by every run, not compared. */
  sideFiles: string[]
  settings(): EngineSettings
  /** Starts recording the names TeX asks the package server for (files not found locally); stop returns them. */
  recordLookups(): () => Set<string>
  /** TeX Live packages and "ask anyway" names registered in this session (a new one can flip an \IfFileExists). */
  sessionFiles(): string[]
  /** Changes whenever the project's sources change or it compiles. */
  version(projectId: string): number
  /** No request is running and none ran for idleMs. */
  idle(idleMs: number): boolean
  listFiles(dir: string): string[]
  mkdirP(dir: string): void
  rmTree(dir: string): void
  idbGet(key: string): Promise<unknown>
  idbPut(key: string, value: unknown): Promise<void>
  idbDelete(key: string): Promise<void>
  print(text: string): void
}

/** One project's compile, as the cache sees it. */
export interface CompileContext {
  projectId: string
  root: string
  /** Main file, relative to root. */
  main: string
  outDir: string
  compiler: string
  draft: boolean
  /** The project's source files (relative to root): not generated, never restored or deleted by verification. */
  sources: Iterable<string>
  rawMain: Uint8Array
  /** The TeX command for a pass, with this format instead of the base one. */
  command(fmtPath?: string): string[]
}

interface Format {
  /** Preamble identity: driver, engine, main file, lines 1..N of the main file. */
  key: string
  main: string
  line: number
  prefix: string
  /** Project files the preamble read (relative to the output folder, as the .fls has them) → content hash. */
  deps: Record<string, string>
  /** Names the preamble looked for and didn't find: if one appears, the format is outdated. */
  missing: string[]
  /** The day it was built: \today and the like are baked in. */
  date: string
  session: string[]
  seg: Segment
  replay: [number, string][]
  ident: string | null
  /** Files the preamble wrote and closed (filecontents): written into the output folder before each cached pass. */
  closed: Record<string, Uint8Array>
  bytes: Uint8Array
  savedAt: number
}

interface Blame { reason: string; deps: Record<string, string>; projectId: string; at: number; pending?: boolean }

const FORMAT_ROOT = '/olr-fmt'
const BLAME_KEY = 'fmt:blacklist'
const INDEX_KEY = 'fmt:index'
const today = () => new Date().toLocaleDateString('sv') // YYYY-MM-DD, local

export class FormatCache {
  private formats = new Map<string, Format>()
  private restored = new Set<string>()
  private blame = new Map<string, Blame>()
  private blameLoaded: Promise<void> | null = null
  private baseHash: string | null = null
  private scheduled = new Map<string, { ctx: CompileContext; stopOnFirstError: boolean; timer: ReturnType<typeof setTimeout> }>()
  /** Why the last build of each project didn't give a format (shown in compile results). */
  private notes = new Map<string, string>()

  constructor(private e: Engine) {}

  private on() { return this.e.settings().preambleCache }
  private dir(projectId: string) { return joinPath(FORMAT_ROOT, hashText(projectId)) }
  private fmtPath(projectId: string) { return joinPath(this.dir(projectId), 'output.fmt') }
  private stateFile(projectId: string) { return joinPath(this.dir(projectId), 'state.tex') }

  private base(): string {
    this.baseHash ??= hashBytes(this.e.FS.readFile(this.e.baseFormat))
    return this.baseHash
  }

  /** Identity of the preamble before a dump: lines up to the first \begin{document} line. */
  private preambleId(ctx: CompileContext, mainBytes: Uint8Array): string {
    const text = latin1(mainBytes)
    const at = text.search(/^[^%\n]*\\begin[ \t]*\{document\}/m)
    const end = at < 0 ? text.length : (text.indexOf('\n', at) + 1 || text.length)
    return hashText([SETUP_VERSION, this.base(), ctx.main, hashText(text.slice(0, end))].join('|'))
  }

  private loadBlame(): Promise<void> {
    this.blameLoaded ??= (async () => {
      const saved = ((await this.e.idbGet(BLAME_KEY)) as Record<string, Blame> | null) ?? {}
      for (const [k, b] of Object.entries(saved)) {
        // a format whose verification never finished (the engine died during it): never again
        this.blame.set(k, b.pending ? { ...b, pending: false, reason: `the engine stopped while checking it (${b.reason})` } : b)
      }
    })().catch(() => undefined)
    return this.blameLoaded
  }

  private async saveBlame() {
    await this.e.idbPut(BLAME_KEY, Object.fromEntries(this.blame))
  }

  private hashDeps(outDir: string, names: string[]): Record<string, string> | null {
    const out: Record<string, string> = {}
    for (const n of names) {
      const p = joinPath(outDir, n)
      if (!this.e.FS.analyzePath(p).exists) return null
      out[n] = hashBytes(this.e.FS.readFile(p))
    }
    return out
  }

  private blamed(id: string, outDir: string): Blame | null {
    const b = this.blame.get(id)
    if (!b) return null
    // the files the preamble read changed (a fixed local package): try again
    const now = this.hashDeps(outDir, Object.keys(b.deps))
    return now && Object.entries(b.deps).every(([k, v]) => now[k] === v) ? b : null
  }

  private async setBlame(id: string, b: Blame) {
    this.blame.set(id, b)
    this.e.print(`fast preamble: not used for this preamble: ${b.reason}`)
    await this.saveBlame().catch(() => undefined)
  }

  // ---- using a format ----

  /** The format to use for the next TeX pass, or null (then the pass runs normally). */
  async usable(ctx: CompileContext): Promise<string | null> {
    if (!this.on() || ctx.compiler !== 'pdflatex') return null
    await this.loadBlame()
    let f = this.formats.get(ctx.projectId)
    if (!f && !this.restored.has(ctx.projectId)) {
      this.restored.add(ctx.projectId)
      f = (await this.restore(ctx.projectId)) ?? undefined
    }
    if (!f || f.main !== ctx.main) return null
    const FS = this.e.FS
    const mainBytes: Uint8Array = FS.readFile(joinPath(ctx.root, ctx.main))
    if (prefixKey(mainBytes, f.line) !== f.prefix) return null
    if (f.date !== today()) return null
    const deps = this.hashDeps(ctx.outDir, Object.keys(f.deps))
    if (!deps || Object.entries(f.deps).some(([k, v]) => deps[k] !== v)) return null
    if (f.missing.some(n => FS.analyzePath(joinPath(ctx.outDir, n)).exists || FS.analyzePath(joinPath(ctx.outDir, `${n}.tex`)).exists)) return null
    const have = new Set(f.session)
    if (this.e.sessionFiles().some(n => !have.has(n))) return null
    if (this.blamed(f.key, ctx.outDir)) return null
    // the folder may be gone (evicted project, new session): write it from memory
    this.writeFormatDir(ctx.projectId, f)
    for (const [name, bytes] of Object.entries(f.closed)) {
      const p = joinPath(ctx.outDir, name)
      if (!FS.analyzePath(p).exists || hashBytes(FS.readFile(p)) !== hashBytes(bytes)) FS.writeFile(p, bytes)
    }
    return this.fmtPath(ctx.projectId)
  }

  private writeFormatDir(projectId: string, f: Format) {
    const FS = this.e.FS
    if (FS.analyzePath(this.fmtPath(projectId)).exists) return
    this.e.mkdirP(this.dir(projectId))
    FS.writeFile(this.fmtPath(projectId), f.bytes)
    FS.writeFile(this.stateFile(projectId), stateText(f))
  }

  /** After a cached pass: its log with the preamble's part put back (write it to output.log), or why the pass can't
   *  be trusted (then run it again normally and call judge()). */
  async afterCachedPass(ctx: CompileContext, log: string, pdf: Uint8Array | null): Promise<{ log: string } | { suspect: string }> {
    const f = this.formats.get(ctx.projectId)
    if (!f) return { suspect: 'format gone' }
    const spliced = spliceLog(log, f.seg, baseName(ctx.main), f.replay, f.ident)
    if (spliced === null) return { suspect: 'log splice failed' }
    const bad = suspectLog(spliced, f.line)
    if (bad) return { suspect: bad }
    if (pdf) {
      const problems = await pdfProblems(pdf, inflate).catch(e => [`PDF not readable: ${e}`])
      if (problems.length) return { suspect: `PDF: ${problems[0]}` }
    }
    return { log: spliced }
  }

  /** A cached pass was suspect and the same pass ran normally: blame the format unless the normal pass shows the
   *  same kind of problem (then the document caused it). */
  async judge(ctx: CompileContext, suspect: string, normalLog: string, normalPdf: Uint8Array | null) {
    const f = this.formats.get(ctx.projectId)
    if (!f) return
    let normalBad = suspectLog(normalLog, f.line)
    if (!normalBad && normalPdf && suspect.startsWith('PDF')) normalBad = (await pdfProblems(normalPdf, inflate).catch(() => ['?']))[0] ?? null
    if (normalBad && !suspect.startsWith('log splice')) {
      this.e.print(`fast preamble: pass ran normally (${suspect}; the normal pass has it too: ${normalBad})`)
      return
    }
    await this.drop(ctx.projectId)
    await this.setBlame(f.key, { reason: suspect, deps: f.deps, projectId: ctx.projectId, at: Date.now() })
  }

  /** A cached pass threw (the engine's memory was restored): blame the format. */
  async crashed(ctx: CompileContext, error: unknown) {
    const f = this.formats.get(ctx.projectId)
    if (!f) return
    await this.drop(ctx.projectId)
    await this.setBlame(f.key, { reason: `crashed: ${String(error).split('\n')[0]}`, deps: f.deps, projectId: ctx.projectId, at: Date.now() })
  }

  // ---- building a format (background) ----

  /** After a compile: build a format later if this preamble has none that's usable. */
  afterCompile(ctx: CompileContext, outcome: { success: boolean; converged: boolean; stopOnFirstError: boolean; usedFormat: boolean }) {
    clearTimeout(this.scheduled.get(ctx.projectId)?.timer)
    this.scheduled.delete(ctx.projectId)
    if (!this.on() || ctx.compiler !== 'pdflatex' || outcome.usedFormat || !outcome.success || !outcome.converged) return
    const refused = refuseSource(applyDraft(ctx.rawMain, ctx.draft))
    if (refused) { this.notes.set(ctx.projectId, refused); return }
    this.schedule(ctx, outcome.stopOnFirstError, this.e.settings().preambleCacheIdleMs)
  }

  private schedule(ctx: CompileContext, stopOnFirstError: boolean, delay: number) {
    const timer = setTimeout(() => {
      const s = this.e.settings()
      if (!this.e.idle(s.preambleCacheIdleMs)) { this.schedule(ctx, stopOnFirstError, s.preambleCacheIdleMs); return }
      this.scheduled.delete(ctx.projectId)
      this.build(ctx, stopOnFirstError).catch(err => this.e.print(`fast preamble: building failed: ${err}`))
    }, delay)
    this.scheduled.set(ctx.projectId, { ctx, stopOnFirstError, timer })
  }

  /** Why this project has no format (for the compile result), if known. */
  note(projectId: string): string | undefined {
    return this.notes.get(projectId)
  }

  private async build(ctx: CompileContext, stopOnFirstError: boolean) {
    const e = this.e
    const FS = e.FS
    await this.loadBlame()
    const version = e.version(ctx.projectId)
    const stillValid = () => e.version(ctx.projectId) === version && e.idle(0)
    const mainBytes: Uint8Array = FS.readFile(joinPath(ctx.root, ctx.main))
    const id = this.preambleId(ctx, mainBytes)
    const blamed = this.blamed(id, ctx.outDir)
    if (blamed) { this.notes.set(ctx.projectId, blamed.reason); return }
    if (await this.usable(ctx)) return // already have one

    // 1. dump
    const t0 = performance.now()
    const dir = this.dir(ctx.projectId)
    e.rmTree(dir)
    e.mkdirP(dir)
    FS.chdir(ctx.outDir)
    const stopRecording = e.recordLookups()
    let lookups: Set<string>
    try {
      e.run(['pdflatex', '-ini', `-jobname=output`, `-output-directory=${dir}`, '-recorder', '-synctex=1', '--no-shell-escape', '--interaction=batchmode', '--output-format=pdf', `&${e.baseFormat.replace(/\.fmt$/, '')}`, `${setupLine(this.stateFile(ctx.projectId))} \\input ${baseName(ctx.main)}`], joinPath(dir, 'output.log'))
    } finally {
      lookups = stopRecording()
    }
    const dumpLog = readText(FS, joinPath(dir, 'output.log'))
    const fls = readText(FS, joinPath(dir, 'output.fls'))
    const info = parseDump(dumpLog, fls, dir)
    const refuse = async (reason: string, blame = true) => {
      e.rmTree(dir)
      this.notes.set(ctx.projectId, reason)
      if (blame) await this.setBlame(id, { reason, deps: this.hashDeps(ctx.outDir, projectInputs(info.inputs, ctx, dir)) ?? {}, projectId: ctx.projectId, at: Date.now() })
      else e.print(`fast preamble: no format (${reason})`)
    }
    const fmtExists = FS.analyzePath(this.fmtPath(ctx.projectId)).exists
    const refused = refuseDump(info, fmtExists)
    if (refused) return refuse(refused)
    const prefix = prefixKey(mainBytes, info.line)
    if (!prefix) return refuse(`line ${info.line} of the main file isn't \\begin{document}`)
    const depNames = projectInputs(info.inputs, ctx, dir)
    const deps = this.hashDeps(ctx.outDir, depNames)
    if (!deps) return refuse('a file the preamble read is gone')
    for (const n of depNames) if (extname(n) === 'tex' && hasBeginDocument(readText(FS, joinPath(ctx.outDir, n)))) return refuse(`${n} has a \\begin{document}`)
    for (const [n, f] of info.replay) {
      if (readText(FS, joinPath(dir, f)) !== `OLR-PROBE ${n}\n`) return refuse(`the preamble wrote into ${f}, which it keeps open`)
    }
    const bytes: Uint8Array = FS.readFile(this.fmtPath(ctx.projectId))
    if (bytes.length > e.settings().preambleCacheMaxMB * 1048576) return refuse(`format too big (${(bytes.length / 1048576).toFixed(1)} MB)`, false)
    const seg = dumpSegment(dumpLog, baseName(ctx.main))
    if (!seg) return refuse('dump log not readable')
    const closed: Record<string, Uint8Array> = {}
    for (const f of info.closed) closed[f] = FS.readFile(joinPath(dir, f))
    const format: Format = {
      key: id, main: ctx.main, line: info.line, prefix, deps, missing: [...lookups].filter(n => !n.includes('/')), date: today(),
      session: e.sessionFiles(), seg, replay: info.replay, ident: info.ident, closed, bytes, savedAt: Date.now(),
    }
    FS.writeFile(this.stateFile(ctx.projectId), stateText(format))
    const dumpMs = performance.now() - t0

    // 2. verify, after giving a waiting request its turn
    await new Promise(r => setTimeout(r))
    if (!stillValid()) { e.rmTree(dir); e.print('fast preamble: build postponed (the project changed or a request came)'); this.schedule(ctx, stopOnFirstError, e.settings().preambleCacheIdleMs); return }
    this.blame.set(id, { reason: 'verification', deps, projectId: ctx.projectId, at: Date.now(), pending: true })
    await this.saveBlame().catch(() => undefined)
    if (!stillValid()) { this.blame.delete(id); e.rmTree(dir); this.schedule(ctx, stopOnFirstError, e.settings().preambleCacheIdleMs); return }
    const t1 = performance.now()
    const differs = await this.verify(ctx, format, stopOnFirstError)
    this.blame.delete(id)
    if (differs) {
      await refuse(`check failed: ${differs}`)
      return
    }
    await this.saveBlame().catch(() => undefined)
    this.formats.set(ctx.projectId, format)
    this.restored.add(ctx.projectId)
    this.notes.delete(ctx.projectId)
    e.print(`fast preamble: format for ${ctx.main} ready (${(bytes.length / 1048576).toFixed(1)} MB; dump ${Math.round(dumpMs)} ms, check ${Math.round(performance.now() - t1)} ms)`)
    await this.persist(ctx.projectId, format).catch(err => e.print(`fast preamble: saving failed: ${err}`))
  }

  /** One cached pass on the converged project; compared with the normal compile's outputs. The project folder is put
   *  back afterwards. Returns what differs, or null. Synchronous from snapshot to restore (no request can interleave). */
  private async verify(ctx: CompileContext, f: Format, stopOnFirstError: boolean): Promise<string | null> {
    const e = this.e
    const FS = e.FS
    const sources = new Set(ctx.sources)
    const generated = () => e.listFiles(ctx.root).filter(p => !sources.has(p))
    const before = new Map<string, Uint8Array>(generated().map(p => [p, FS.readFile(joinPath(ctx.root, p))]))
    const rel = (name: string) => joinPath(dirname(ctx.main), name).replace(/^\//, '')
    let after = new Map<string, Uint8Array>()
    let crash: unknown = null
    try {
      this.writeFormatDir(ctx.projectId, f)
      for (const [name, bytes] of Object.entries(f.closed)) FS.writeFile(joinPath(ctx.outDir, name), bytes)
      for (const ext of ['pdf', 'synctex.gz', 'log']) if (FS.analyzePath(joinPath(ctx.outDir, `output.${ext}`)).exists) FS.unlink(joinPath(ctx.outDir, `output.${ext}`))
      FS.chdir(ctx.outDir)
      void stopOnFirstError
      e.run(ctx.command(this.fmtPath(ctx.projectId)), joinPath(ctx.outDir, 'output.log'))
      after = new Map(generated().map(p => [p, FS.readFile(joinPath(ctx.root, p))]))
    } catch (err) {
      crash = err
    } finally {
      // put the project folder back as the normal compile left it
      for (const p of generated()) if (!before.has(p)) FS.unlink(joinPath(ctx.root, p))
      for (const [p, bytes] of before) FS.writeFile(joinPath(ctx.root, p), bytes)
    }
    if (crash) return `crashed: ${String(crash).split('\n')[0]}`
    const log = rel('output.log'), pdf = rel('output.pdf'), sync = rel('output.synctex.gz')
    const cachedLog = after.get(log)
    const spliced = cachedLog ? spliceLog(latin1(cachedLog), f.seg, baseName(ctx.main), f.replay, f.ident) : null
    if (spliced === null) return 'log splice failed'
    if (comparableLog(spliced) !== comparableLog(latin1(before.get(log) ?? new Uint8Array()))) return 'log differs'
    const pa = before.get(pdf), pb = after.get(pdf)
    if (!pa || !pb || comparablePdf(pa) !== comparablePdf(pb)) return 'PDF differs'
    const problems = await pdfProblems(pb, inflate)
    if (problems.length) return `PDF: ${problems[0]}`
    const sa = before.get(sync), sb = after.get(sync)
    if (!!sa !== !!sb) return 'SyncTeX missing'
    if (sa && sb && comparableSynctex(latin1(await gunzip(sa))) !== comparableSynctex(latin1(await gunzip(sb)))) return 'SyncTeX differs'
    const names = new Set([...before.keys(), ...after.keys()])
    const side = new Set(e.sideFiles)
    for (const p of names) {
      if (p === log || p === pdf || p === sync || side.has(baseName(p))) continue
      const a = before.get(p), b = after.get(p)
      if (!a || !b || hashBytes(a) !== hashBytes(b) || a.length !== b.length) return `${p} differs`
    }
    return null
  }

  // ---- keeping formats ----

  private async persist(projectId: string, f: Format) {
    const keep = this.e.settings().preambleCacheProjects
    if (keep <= 0) return
    await this.e.idbPut(`fmt:${projectId}`, f)
    const index = ((await this.e.idbGet(INDEX_KEY)) as Record<string, number> | null) ?? {}
    index[projectId] = Date.now()
    const ordered = Object.entries(index).sort((a, b) => b[1] - a[1])
    for (const [old] of ordered.slice(keep)) {
      await this.e.idbDelete(`fmt:${old}`)
      delete index[old]
    }
    await this.e.idbPut(INDEX_KEY, index)
  }

  private async restore(projectId: string): Promise<Format | null> {
    if (this.e.settings().preambleCacheProjects <= 0) return null
    const f = (await this.e.idbGet(`fmt:${projectId}`).catch(() => null)) as Format | null
    if (!f || !f.bytes || !f.seg) return null
    this.formats.set(projectId, f)
    return f
  }

  /** Forget the project's format (in memory and in the folder; the saved copy stays). */
  private async drop(projectId: string) {
    this.formats.delete(projectId)
    this.e.rmTree(this.dir(projectId))
    await this.e.idbDelete(`fmt:${projectId}`).catch(() => undefined)
  }

  /** The project left the engine's memory (maxProjects): drop its folder; it comes back from IndexedDB. */
  evict(projectId: string) {
    clearTimeout(this.scheduled.get(projectId)?.timer)
    this.scheduled.delete(projectId)
    this.formats.delete(projectId)
    this.restored.delete(projectId)
    this.e.rmTree(this.dir(projectId))
  }

  /** "Clear cached files": the format, its saved copy and the project's blacklist entries go. */
  async clear(projectId: string) {
    this.evict(projectId)
    this.restored.add(projectId) // nothing to restore any more
    this.notes.delete(projectId)
    await this.e.idbDelete(`fmt:${projectId}`).catch(() => undefined)
    await this.loadBlame()
    let changed = false
    for (const [k, b] of this.blame) if (b.projectId === projectId) { this.blame.delete(k); changed = true }
    if (changed) await this.saveBlame().catch(() => undefined)
  }
}

/** The files the preamble read that belong to the project: relative paths (as the .fls has them, from the output
 *  folder), without the main file and the format's own folder. TeX Live files are covered by the engine version. */
function projectInputs(inputs: string[], ctx: CompileContext, fmtDir: string): string[] {
  const main = baseName(ctx.main)
  const out: string[] = []
  for (let p of inputs) {
    if (p.startsWith(fmtDir + '/')) continue
    if (p.startsWith(ctx.outDir + '/')) p = p.slice(ctx.outDir.length + 1)
    else if (p.startsWith('/')) continue
    p = p.replace(/^\.\//, '')
    if (p === main) continue
    out.push(p)
  }
  return [...new Set(out)]
}

function stateText(f: Format): string {
  return `${f.seg.col}\n${f.replay.map(([n, name]) => `\\immediate\\openout${n}=${name}\\relax`).join('')}\n`
}

const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1)

function readText(FS: any, path: string): string {
  return FS.analyzePath(path).exists ? latin1(FS.readFile(path)) : ''
}

function latin1(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return s
}

async function decompress(bytes: Uint8Array, format: CompressionFormat): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream(format))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}
const inflate = (b: Uint8Array) => decompress(b, 'deflate')
const gunzip = (b: Uint8Array) => decompress(b, 'gzip')
