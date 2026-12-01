// Messages between the offscreen document and the engine worker.

export type Compiler = 'pdflatex' | 'xelatex' | 'lualatex'

export interface EngineSettings {
  /** Upper bound on TeX passes per compile (latexmk's default is 5). */
  maxPasses: number
  /** File extensions whose change triggers another TeX pass. */
  rerunExtensions: string[]
  /** Extra biber arguments (e.g. --output-safechars). */
  biberArgs: string[]
  /** Generated files returned to the page besides output.pdf/log/synctex. */
  outputExtensions: string[]
  /** Projects kept in memory between compiles (LRU). */
  maxProjects: number
  /** Fetch fonts that fontspec asks for by name (see config/font-index.json). */
  fetchMissingFonts: boolean
  /** Fetch TeX Live packages from the CTAN mirror when the bundle and remoteEndpoint lack a file. */
  fetchFromCtan: boolean
  /** CTAN packages larger than this aren't downloaded (some are hundreds of MB); their files go to the server. */
  maxCtanPackageMB: number
  /** A CTAN package that unpacks to more than this isn't used. */
  maxCtanUnpackedMB: number
  /** Give up on a single download (package, font) after this long. */
  downloadTimeoutSeconds: number
  /** Keep converted fonts and package-server files across engine restarts, up to this size (0: off). */
  persistCacheMB: number
  /** Keep each project's build state (and last output) across engine restarts, up to this size (0: off). */
  persistBuildMB: number
  /** How many projects' build states are kept. */
  persistBuildProjects: number
  /** Remember the package server's "not found" answers across engine restarts for this many days (0: off). */
  rememberMissesDays: number
  /** Cache each pdfLaTeX project's preamble as a format, checked against a normal compile before use. */
  preambleCache: boolean
  /** Build formats only after the engine was idle this long. */
  preambleCacheIdleMs: number
  /** Formats larger than this aren't kept. */
  preambleCacheMaxMB: number
  /** How many projects' formats are kept across engine restarts (0: none). */
  preambleCacheProjects: number
  /** A preamble whose format failed is tried again after this many days. */
  preambleCacheRetryDays: number
}

export interface InitMessage {
  type: 'init'
  basePath: string
  bundles: string[]
  remoteEndpoint: string
  /** URL of config/font-index.json in the extension. */
  fontIndexUrl: string
  /** URL of config/texlive-files.json.gz (file → TeX Live package) in the extension. */
  texliveIndexUrl: string
  /** List of engine files shipped in parts, in basePath (config/engine.json assetParts); absent: none are. */
  partsFile?: string
  /** CTAN mirror root (…/systems/texlive/tlnet/archive/ is below it). */
  ctanMirror: string
  settings: EngineSettings
}

export interface FileWrite {
  path: string
  content: string | Uint8Array
}

export interface SyncMessage {
  type: 'sync'
  projectId: string
  writes: FileWrite[]
  deletes: string[]
  /** The writes are the complete source list: sources not in it are deleted (generated files stay). */
  reset: boolean
}

export interface CompileOptions {
  main: string
  compiler: Compiler
  draft: boolean
  stopOnFirstError: boolean
  /** The page's early compile (settings.earlyCompile): background follow-up work waits for the real request. */
  early?: boolean
}

export interface CompileMessage extends CompileOptions {
  type: 'compile'
  id: number
  projectId: string
}

export interface ClearMessage {
  type: 'clear'
  projectId: string
}

/** Test builds only: breaks the WASM module for good, like an out-of-memory abort would. */
export interface DebugAbortMessage { type: 'debugAbort' }

/** Test builds only: lists files changed since the engine started, outside project folders. */
export interface DebugChangedFilesMessage { type: 'debugChangedFiles' }

export type ToWorker = InitMessage | SyncMessage | CompileMessage | ClearMessage | DebugAbortMessage | DebugChangedFilesMessage

export type CompileStatus = 'success' | 'failure' | 'stopped-on-first-error' | 'error'

export interface CompileResult {
  status: CompileStatus
  /** Output files by name relative to the output dir (output.pdf, output.log, …). */
  files: Record<string, Uint8Array>
  passes: string[]
  errors: number
  ms: number
  /** True when nothing changed since the last compile and its result was reused. */
  cached: boolean
  /** Directory of the main file inside the project (synctex paths are relative to it). */
  outputDir: string
  /** Absolute path of the project in the engine's file system (synctex records absolute paths under it). */
  projectRoot: string
  /** Fonts fontspec asked for that couldn't be provided (the PDF would use the wrong font). */
  missingFonts: string[]
  /** TeX Live files the document needs that the engine couldn't get (the PDF would be incomplete). */
  missingPackages: string[]
  /** The document needs shell escape (e.g. minted), which the engine doesn't have. */
  needsShellEscape: boolean
  /** Fast preamble (pdfLaTeX): "used" when a pass loaded the cached preamble, else why there's none (if known). */
  preamble?: string
  message?: string
}

export type FromWorker =
  | { type: 'ready'; versions: Record<string, string> }
  | { type: 'synced'; projectId: string; needReset: boolean }
  | { type: 'compiled'; id: number; result: CompileResult }
  | { type: 'cleared'; projectId: string }
  | { type: 'print'; text: string }
  /** What the engine is doing right now (shown in the page while a compile runs). */
  | { type: 'progress'; text: string }
  | { type: 'error'; id?: number; message: string }
