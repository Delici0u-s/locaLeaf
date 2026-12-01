// Cached preamble formats ("fast preamble", pdfLaTeX only): building, verifying, using and keeping them.
// The TeX side and the pure helpers are in preamble.ts; design and evidence in docs/PREAMBLE.md.
//
// Life of a format:
// 1. After a successful, converged pdfLaTeX compile, and once the engine has been idle for preambleCacheIdleMs,
//    the preamble is dumped into a format (background, one TeX run).
// 2. Verification (background, one TeX run): one cached pass on the same state must reproduce the normal compile
//    exactly: PDF (minus dates and ID), log, every generated file, SyncTeX. Then the project folder is put back.
//    A format that fails is blamed for this project's preamble (with the reason) and not used.
// 3. Every later TeX pass of the project uses the format while nothing it stands for changed (key checks before
//    each pass). A cached pass that looks wrong is run again normally; the format is blamed only if the normal pass
//    doesn't show the same problem (then the document caused it).
// 4. Verified formats are kept in IndexedDB (preambleCacheProjects), so a new session starts fast too.
//
// Background work and requests interleave at every await: a build checks before each step that the project is
// unchanged (version), wasn't cleared or evicted (generation) and that no request runs; otherwise it stops, and the
// next compile schedules a new one.
import type { EngineSettings } from './protocol'
import { applyDraft, dirname, extname, joinPath } from './latexmk'
import { SETUP_VERSION, comparableLog, comparablePdf, comparableSynctex, dumpSegment, hasBeginDocument, parseDump, pdfProblems, prefixEnd, refuseDump, refuseSource, setupLine, spliceLog, suspectLog, type Segment } from './preamble'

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
  /** Milliseconds since the last request ended, or -1 while one runs. */
  idleFor(): number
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
  /** Stop on the first error (--halt-on-error): a fatal stop is then expected. */
  halting: boolean
  /** The project's source files (relative to root): not generated, never restored or deleted by verification. */
  sources: string[]
  rawMain: Uint8Array
  /** The TeX command for a pass, with this format instead of the base one. */
  command(fmtPath?: string): string[]
}

interface Format {
  /** Preamble identity: driver, engine, main file, the main file up to \begin{document}. */
  key: string
  main: string
  line: number
  prefix: string
  /** The project's file list: an added file can shadow a file the preamble read, or flip an \IfFileExists. */
  sources: string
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

interface Blame {
  reason: string
  /** The files the preamble read, as they were: if they change (a fixed local package), it's tried again. */
  deps: Record<string, string>
  projectId: string
  at: number
  /** \begin{document}'s line (when the dump got that far) and a hash of the main file up to it: a blame holds only
   *  while that text is unchanged (the key alone ends at the first \begin{document} anywhere, e.g. in a \def). */
  line?: number
  text?: string
  /** A check ran when this was saved; if the engine never came back from it, it counts as an interrupted check. */
  pending?: boolean
  /** Checks interrupted so far (closing the browser or stopping a compile can do that): blamed from the second on. */
  interrupted?: number
}

const FORMAT_ROOT = '/olr-fmt'
const BLAME_KEY = 'fmt:blacklist'
const INDEX_KEY = 'fmt:index'
/** Interrupted checks after which a preamble is blamed (one can be bad luck: Stop, closing the browser). */
const MAX_INTERRUPTED = 2
const DAY_MS = 86_400_000
const today = () => new Date().toLocaleDateString('sv') // YYYY-MM-DD, local

class Stale extends Error {}

export class FormatCache {
  private formats = new Map<string, Format>()
  private restored = new Set<string>()
  /** Which format's bytes are in each project's format folder (key|savedAt). */
  private written = new Map<string, string>()
  private blame = new Map<string, Blame>()
  private blameLoaded: Promise<void> | null = null
  private baseHash: string | null = null
  private timers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Bumped by clear and evict: a build in progress for the project stops. */
  private generation = new Map<string, number>()
  /** Why the last build of each project didn't give a format (shown in compile results). */
  private notes = new Map<string, string>()

  constructor(private e: Engine) {}

  private on() { return this.e.settings().preambleCache }
  /** The project's format folder: its ID hex-encoded (unique, and safe in a TeX file name). */
  private dir(projectId: string) { return joinPath(FORMAT_ROOT, [...new TextEncoder().encode(projectId)].map(b => b.toString(16).padStart(2, '0')).join('')) }
  private fmtPath(projectId: string) { return joinPath(this.dir(projectId), 'output.fmt') }
  private stateFile(projectId: string) { return joinPath(this.dir(projectId), 'state.tex') }
  private gen(projectId: string) { return this.generation.get(projectId) ?? 0 }

  private async base(): Promise<string> {
    this.baseHash ??= await sha(this.e.FS.readFile(this.e.baseFormat))
    return this.baseHash
  }

  /** Identity of the preamble: driver, engine, main file and its text up to the first \begin{document} line. */
  private async preambleId(main: string, mainBytes: Uint8Array): Promise<string> {
    const text = latin1(mainBytes)
    const at = text.search(/^[^%\n]*\\begin[ \t]*\{document\}/m)
    const end = at < 0 ? mainBytes.length : (text.indexOf('\n', at) + 1 || mainBytes.length)
    return sha(new TextEncoder().encode([SETUP_VERSION, await this.base(), main, await sha(mainBytes.subarray(0, end))].join('|')))
  }

  private blameKey(projectId: string, id: string) { return `${projectId}|${id}` }

  private loadBlame(): Promise<void> {
    this.blameLoaded ??= (async () => {
      const saved = ((await this.e.idbGet(BLAME_KEY)) as Record<string, Blame> | null) ?? {}
      for (const [k, b] of Object.entries(saved)) {
        // a check that never finished (the engine stopped during it): counts as interrupted
        this.blame.set(k, b.pending ? { ...b, pending: false, interrupted: (b.interrupted ?? 0) + 1 } : b)
      }
    })().catch(() => undefined)
    return this.blameLoaded
  }

  private async saveBlame() {
    const keep = Date.now() - this.e.settings().preambleCacheRetryDays * DAY_MS
    for (const [k, b] of this.blame) if (b.at < keep) this.blame.delete(k)
    await this.e.idbPut(BLAME_KEY, Object.fromEntries(this.blame))
  }

  private async hashDeps(outDir: string, names: string[]): Promise<Record<string, string> | null> {
    const out: Record<string, string> = {}
    for (const n of names) {
      const p = joinPath(outDir, n)
      if (!this.e.FS.analyzePath(p).exists) return null
      out[n] = await sha(this.e.FS.readFile(p))
    }
    return out
  }

  /** The blame that keeps this preamble from being cached, if any. */
  private async blamed(projectId: string, id: string, outDir: string, mainBytes: Uint8Array): Promise<Blame | null> {
    const b = this.blame.get(this.blameKey(projectId, id))
    if (!b || b.pending) return null
    if (b.line && b.text) {
      const end = prefixEnd(mainBytes, b.line)
      if (end === null || (await sha(mainBytes.subarray(0, end))) !== b.text) return null
    }
    if ((b.interrupted ?? 0) > 0 && (b.interrupted ?? 0) < MAX_INTERRUPTED && b.reason === 'interrupted') return null
    if (b.at < Date.now() - this.e.settings().preambleCacheRetryDays * DAY_MS) return null
    // the files the preamble read changed (a fixed local package): try again
    const now = await this.hashDeps(outDir, Object.keys(b.deps))
    return now && Object.entries(b.deps).every(([k, v]) => now[k] === v) ? b : null
  }

  private async setBlame(projectId: string, id: string, reason: string, deps: Record<string, string>, at?: { line: number; main: Uint8Array }) {
    const end = at && at.line > 0 ? prefixEnd(at.main, at.line) : null
    const text = at && end !== null ? await sha(at.main.subarray(0, end)) : undefined
    this.blame.set(this.blameKey(projectId, id), { reason, deps, projectId, at: Date.now(), ...(text ? { line: at!.line, text } : {}) })
    this.notes.set(projectId, reason)
    this.e.print(`fast preamble: not used for this preamble: ${reason}`)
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
    // engine, driver and main file: a format saved by another engine version is never used
    if (f.key !== (await this.preambleId(ctx.main, mainBytes))) return null
    const end = prefixEnd(mainBytes, f.line)
    if (end === null || (await sha(mainBytes.subarray(0, end))) !== f.prefix) return null
    if (f.date !== today()) return null
    if (f.sources !== (await sourceList(ctx.sources))) return null
    const deps = await this.hashDeps(ctx.outDir, Object.keys(f.deps))
    if (!deps || Object.entries(f.deps).some(([k, v]) => deps[k] !== v)) return null
    if (f.missing.some(n => FS.analyzePath(joinPath(ctx.outDir, n)).exists || FS.analyzePath(joinPath(ctx.outDir, `${n}.tex`)).exists)) return null
    const have = new Set(f.session)
    if (this.e.sessionFiles().some(n => !have.has(n))) return null
    if (await this.blamed(ctx.projectId, f.key, ctx.outDir, mainBytes)) return null
    // the folder may hold nothing (evicted project, new session) or another build's files: write this format
    this.writeFormatDir(ctx.projectId, f)
    for (const [name, bytes] of Object.entries(f.closed)) {
      const p = joinPath(ctx.outDir, name)
      if (!FS.analyzePath(p).exists || !sameBytes(FS.readFile(p), bytes)) FS.writeFile(p, bytes)
    }
    return this.fmtPath(ctx.projectId)
  }

  private writeFormatDir(projectId: string, f: Format) {
    const tag = `${f.key}|${f.savedAt}`
    if (this.written.get(projectId) === tag && this.e.FS.analyzePath(this.fmtPath(projectId)).exists) return
    this.e.rmTree(this.dir(projectId))
    this.e.mkdirP(this.dir(projectId))
    this.e.FS.writeFile(this.fmtPath(projectId), f.bytes)
    this.e.FS.writeFile(this.stateFile(projectId), stateText(f))
    this.written.set(projectId, tag)
  }

  /** After a cached pass: its log with the preamble's part put back (write it to output.log), or why the pass can't
   *  be trusted (then run it again normally and call judge()). */
  async afterCachedPass(ctx: CompileContext, log: string, pdf: Uint8Array | null): Promise<{ log: string } | { suspect: string }> {
    const f = this.formats.get(ctx.projectId)
    if (!f) return { suspect: 'format gone' }
    const spliced = spliceLog(log, f.seg, baseName(ctx.main), f.replay, f.ident)
    if (spliced === null) return { suspect: 'log splice failed' }
    const bad = suspectLog(spliced, f.line, latin1(ctx.rawMain), ctx.halting)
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
    let normalBad = suspectLog(normalLog, f.line, latin1(ctx.rawMain), ctx.halting)
    if (!normalBad && normalPdf && suspect.startsWith('PDF')) normalBad = (await pdfProblems(normalPdf, inflate).catch(() => ['?']))[0] ?? null
    if (normalBad && !suspect.startsWith('log splice')) {
      this.e.print(`fast preamble: pass ran normally (${suspect}; the normal pass has it too: ${normalBad})`)
      return
    }
    this.drop(ctx.projectId)
    await this.setBlame(ctx.projectId, f.key, suspect, f.deps, { line: f.line, main: this.e.FS.readFile(joinPath(ctx.root, ctx.main)) })
  }

  /** A cached pass threw (the engine's memory was restored): blame the format. */
  async crashed(ctx: CompileContext, error: unknown) {
    const f = this.formats.get(ctx.projectId)
    if (!f) return
    this.drop(ctx.projectId)
    await this.setBlame(ctx.projectId, f.key, `crashed: ${String(error).split('\n')[0]}`, f.deps, { line: f.line, main: this.e.FS.readFile(joinPath(ctx.root, ctx.main)) })
  }

  // ---- building a format (background) ----

  /** After a compile: build a format later if this preamble has none that's usable. */
  afterCompile(ctx: CompileContext, outcome: { success: boolean; converged: boolean; usedFormat: boolean }) {
    clearTimeout(this.timers.get(ctx.projectId))
    this.timers.delete(ctx.projectId)
    // also after a compile that used the format: a later pass may have found it outdated (build() keeps a usable one)
    if (!this.on() || ctx.compiler !== 'pdflatex' || !outcome.success || !outcome.converged) return
    const refused = refuseSource(applyDraft(ctx.rawMain, ctx.draft), baseName(ctx.main))
    if (refused) { this.notes.set(ctx.projectId, refused); return }
    const version = this.e.version(ctx.projectId)
    const gen = this.gen(ctx.projectId)
    const wait = (ms: number) => this.timers.set(ctx.projectId, setTimeout(() => {
      this.timers.delete(ctx.projectId)
      if (this.e.version(ctx.projectId) !== version || this.gen(ctx.projectId) !== gen) return // the next compile schedules
      const idle = this.e.idleFor()
      const need = this.e.settings().preambleCacheIdleMs
      if (idle < need) { wait(idle < 0 ? need : need - idle); return }
      this.build(ctx, version, gen).catch(err => {
        if (err instanceof Stale) this.e.print('fast preamble: build stopped (the project changed or a request came)')
        else this.e.print(`fast preamble: building failed: ${err}`)
      })
    }, ms))
    wait(this.e.settings().preambleCacheIdleMs)
  }

  /** Why this project has no format (for the compile result), if known. */
  note(projectId: string): string | undefined {
    return this.notes.get(projectId)
  }

  private async build(ctx: CompileContext, version: number, gen: number) {
    const e = this.e
    const FS = e.FS
    const check = () => {
      if (e.version(ctx.projectId) !== version || this.gen(ctx.projectId) !== gen || e.idleFor() < 0) throw new Stale()
    }
    await this.loadBlame()
    check()
    const mainBytes: Uint8Array = FS.readFile(joinPath(ctx.root, ctx.main))
    const id = await this.preambleId(ctx.main, mainBytes)
    const blamed = await this.blamed(ctx.projectId, id, ctx.outDir, mainBytes)
    if (blamed) { this.notes.set(ctx.projectId, blamed.reason); return }
    if (await this.usable(ctx)) return // already have one
    check()

    // 1. dump (the old format goes first: its folder is reused)
    this.drop(ctx.projectId)
    const date = today()
    const dir = this.dir(ctx.projectId)
    e.mkdirP(dir)
    FS.chdir(ctx.outDir)
    const t0 = performance.now()
    const stopRecording = e.recordLookups()
    let lookups = new Set<string>()
    let dumpError: unknown = null
    try {
      e.run(['pdflatex', '-ini', `-jobname=output`, `-output-directory=${dir}`, '-recorder', '-synctex=1', '--no-shell-escape', '--interaction=batchmode', '--output-format=pdf', `&${e.baseFormat.replace(/\.fmt$/, '')}`, `${setupLine(this.stateFile(ctx.projectId))} \\input ${baseName(ctx.main)}`], joinPath(dir, 'output.log'))
    } catch (err) {
      dumpError = err
    } finally {
      lookups = stopRecording()
    }
    const dumpLog = readText(FS, joinPath(dir, 'output.log'))
    const fls = readText(FS, joinPath(dir, 'output.fls'))
    const info = parseDump(dumpLog, fls, dir)
    const depNames = projectInputs(info.inputs, ctx, dir)
    const refuse = async (reason: string) => {
      e.rmTree(dir)
      this.written.delete(ctx.projectId)
      await this.setBlame(ctx.projectId, id, reason, (await this.hashDeps(ctx.outDir, depNames)) ?? {}, { line: info.line, main: mainBytes })
    }
    if (dumpError) return refuse(`dump crashed: ${String(dumpError).split('\n')[0]}`)
    if (today() !== date) { e.rmTree(dir); return } // built across midnight: \today may be either day
    const refused = refuseDump(info, FS.analyzePath(this.fmtPath(ctx.projectId)).exists)
    if (refused) return refuse(refused)
    const end = prefixEnd(mainBytes, info.line)
    if (end === null) return refuse(`line ${info.line} of the main file isn't \\begin{document}`)
    const prefix = await sha(mainBytes.subarray(0, end))
    const deps = await this.hashDeps(ctx.outDir, depNames)
    if (!deps) return refuse('a file the preamble read is gone')
    for (const n of depNames) if (extname(n) === 'tex' && hasBeginDocument(readText(FS, joinPath(ctx.outDir, n)))) return refuse(`${n} has a \\begin{document}`)
    for (const [n, f] of info.replay) {
      if (readText(FS, joinPath(dir, f)) !== `OLR-PROBE ${n}\n`) return refuse(`the preamble wrote into ${f}, which it keeps open`)
    }
    const bytes: Uint8Array = FS.readFile(this.fmtPath(ctx.projectId))
    if (bytes.length > e.settings().preambleCacheMaxMB * 1048576) return refuse(`format too big (${(bytes.length / 1048576).toFixed(1)} MB)`)
    const seg = dumpSegment(dumpLog, baseName(ctx.main))
    if (!seg) return refuse('dump log not readable')
    // TeX breaks the line before a \message that would reach the right margin: the fill can't be 78 long
    if (seg.col >= 78) return refuse(`preamble output ends at column ${seg.col}`)
    const closed: Record<string, Uint8Array> = {}
    for (const f of info.closed) closed[f] = FS.readFile(joinPath(dir, f))
    const format: Format = {
      key: id, main: ctx.main, line: info.line, prefix, sources: await sourceList(ctx.sources), deps,
      missing: [...lookups].filter(n => !n.includes('/')), date, session: e.sessionFiles(), seg, replay: info.replay,
      ident: info.ident, closed, bytes, savedAt: Date.now(),
    }
    FS.writeFile(this.stateFile(ctx.projectId), stateText(format))
    this.written.set(ctx.projectId, `${format.key}|${format.savedAt}`)
    const dumpMs = performance.now() - t0

    // 2. verify, after giving a waiting request its turn
    const stop = (err: unknown) => {
      e.rmTree(dir)
      this.written.delete(ctx.projectId)
      throw err
    }
    await new Promise(r => setTimeout(r))
    try { check() } catch (err) { stop(err) }
    const bk = this.blameKey(ctx.projectId, id)
    const before = this.blame.get(bk)
    this.blame.set(bk, { reason: 'interrupted', deps, projectId: ctx.projectId, at: Date.now(), pending: true, interrupted: before?.interrupted ?? 0 })
    await this.saveBlame().catch(() => undefined)
    let differs: string | null
    const t1 = performance.now()
    try {
      check()
      differs = await this.verify(ctx, format)
    } catch (err) {
      differs = err instanceof Stale ? null : `check failed: ${String(err).split('\n')[0]}`
      if (err instanceof Stale) { this.blame.delete(bk); await this.saveBlame().catch(() => undefined); stop(err) }
    } finally {
      if (this.blame.get(bk)?.pending) this.blame.delete(bk)
    }
    if (differs) return refuse(differs.startsWith('check failed') ? differs : `check failed: ${differs}`)
    await this.saveBlame().catch(() => undefined)
    try { check() } catch (err) { stop(err) } // cleared, evicted or edited meanwhile: don't bring it back
    this.formats.set(ctx.projectId, format)
    this.restored.add(ctx.projectId)
    this.notes.delete(ctx.projectId)
    e.print(`fast preamble: format for ${ctx.main} ready (${(bytes.length / 1048576).toFixed(1)} MB; dump ${Math.round(dumpMs)} ms, check ${Math.round(performance.now() - t1)} ms)`)
    await this.persist(ctx.projectId, format, gen).catch(err => e.print(`fast preamble: saving failed: ${err}`))
  }

  /** One cached pass on the converged project; compared with the normal compile's outputs. The project folder is put
   *  back afterwards (synchronously from snapshot to restore, so no request sees the cached pass's files). Returns
   *  what differs, or null. */
  private async verify(ctx: CompileContext, f: Format): Promise<string | null> {
    const e = this.e
    const FS = e.FS
    const sources = new Set(ctx.sources)
    const generated = () => e.listFiles(ctx.root).filter(p => !sources.has(p))
    const before = new Map<string, Uint8Array>(generated().map(p => [p, FS.readFile(joinPath(ctx.root, p))]))
    const rel = (name: string) => joinPath(dirname(ctx.main), name).replace(/^\//, '')
    let after = new Map<string, Uint8Array>()
    try {
      for (const [name, bytes] of Object.entries(f.closed)) FS.writeFile(joinPath(ctx.outDir, name), bytes)
      for (const ext of ['pdf', 'synctex.gz', 'log']) if (FS.analyzePath(joinPath(ctx.outDir, `output.${ext}`)).exists) FS.unlink(joinPath(ctx.outDir, `output.${ext}`))
      FS.chdir(ctx.outDir)
      e.run(ctx.command(this.fmtPath(ctx.projectId)), joinPath(ctx.outDir, 'output.log'))
      after = new Map(generated().map(p => [p, FS.readFile(joinPath(ctx.root, p))]))
    } finally {
      // put the project folder back as the normal compile left it
      for (const p of generated()) if (!before.has(p)) FS.unlink(joinPath(ctx.root, p))
      for (const [p, bytes] of before) FS.writeFile(joinPath(ctx.root, p), bytes)
    }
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
    const side = new Set(e.sideFiles)
    for (const p of new Set([...before.keys(), ...after.keys()])) {
      if (p === log || p === pdf || p === sync || side.has(baseName(p))) continue
      const a = before.get(p), b = after.get(p)
      if (!a || !b || !sameBytes(a, b)) return `${p} differs`
    }
    return null
  }

  // ---- keeping formats ----

  private async persist(projectId: string, f: Format, gen: number) {
    const keep = this.e.settings().preambleCacheProjects
    if (keep <= 0) return
    await this.e.idbPut(`fmt:${projectId}`, f)
    // cleared while saving: take it back out
    if (this.gen(projectId) !== gen) { await this.unindex(projectId); return }
    const index = ((await this.e.idbGet(INDEX_KEY)) as Record<string, number> | null) ?? {}
    index[projectId] = Date.now()
    const ordered = Object.entries(index).sort((a, b) => b[1] - a[1])
    for (const [old] of ordered.slice(keep)) {
      await this.e.idbDelete(`fmt:${old}`)
      delete index[old]
    }
    await this.e.idbPut(INDEX_KEY, index)
  }

  private async unindex(projectId: string) {
    await this.e.idbDelete(`fmt:${projectId}`)
    const index = ((await this.e.idbGet(INDEX_KEY)) as Record<string, number> | null) ?? {}
    if (projectId in index) {
      delete index[projectId]
      await this.e.idbPut(INDEX_KEY, index)
    }
  }

  private async restore(projectId: string): Promise<Format | null> {
    if (this.e.settings().preambleCacheProjects <= 0) return null
    const gen = this.gen(projectId)
    const f = (await this.e.idbGet(`fmt:${projectId}`).catch(() => null)) as Format | null
    if (!f || !f.bytes || !f.seg || !f.sources || this.gen(projectId) !== gen) return null
    this.formats.set(projectId, f)
    return f
  }

  /** Forget the project's format now (memory and folder) and its saved copy (in the background). */
  private drop(projectId: string) {
    this.formats.delete(projectId)
    this.written.delete(projectId)
    this.e.rmTree(this.dir(projectId))
    this.unindex(projectId).catch(() => undefined)
  }

  /** The project left the engine's memory (maxProjects): drop its folder; it comes back from IndexedDB. */
  /** The project's files left the FS (another project is active): its format folder goes too (a compile could read
   *  it by absolute path); the format stays in memory and is written back when used. */
  unload(projectId: string) {
    this.written.delete(projectId)
    this.e.rmTree(this.dir(projectId))
  }

  evict(projectId: string) {
    this.generation.set(projectId, this.gen(projectId) + 1)
    clearTimeout(this.timers.get(projectId))
    this.timers.delete(projectId)
    this.formats.delete(projectId)
    this.written.delete(projectId)
    this.restored.delete(projectId)
    this.e.rmTree(this.dir(projectId))
  }

  /** "Clear cached files": the format, its saved copy and the project's blame entries go. */
  async clear(projectId: string) {
    this.evict(projectId)
    this.restored.add(projectId) // nothing to restore any more
    this.notes.delete(projectId)
    await this.unindex(projectId).catch(() => undefined)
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
    else if (p.startsWith(ctx.root + '/')) p = relativeTo(ctx.outDir, p)
    else if (p.startsWith('/')) continue
    p = p.replace(/^\.\//, '')
    if (p === main) continue
    out.push(p)
  }
  return [...new Set(out)]
}

/** path relative to dir (both absolute). */
function relativeTo(dir: string, path: string): string {
  const a = dir.split('/').filter(Boolean), b = path.split('/').filter(Boolean)
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  return [...a.slice(i).map(() => '..'), ...b.slice(i)].join('/')
}

const sourceList = (sources: string[]) => sha(new TextEncoder().encode([...sources].sort().join('\n')))

/** SHA-256 (hex): keys and file hashes must not collide (a collision would use a wrong format). */
async function sha(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))
  return [...digest].map(b => b.toString(16).padStart(2, '0')).join('')
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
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
