// Messages between the page shim (MAIN world), the content script, the background and the offscreen engine.
import type { CompileOptions, CompileResult } from '../engine/protocol'
import type { WireContent } from './bytes'
import type { ProjectMode, Settings } from './settings'

/** Files to bring the engine's copy of a project up to date. */
export interface SyncPayload {
  reset: boolean
  writes: { path: string; content: string | Uint8Array }[]
  deletes: string[]
}

// ---- page ⇄ content script (window.postMessage, structured clone) ----
export const PAGE_CHANNEL = 'olr-page-to-ext'
export const EXT_CHANNEL = 'olr-ext-to-page'

export type PageRequest =
  | { type: 'hello'; projectId: string }
  | { type: 'compile'; projectId: string; clientId: string; sync: SyncPayload; options: CompileOptions; expectEpoch: number | null }
  | { type: 'stop' }
  | { type: 'clear'; projectId: string }
  | { type: 'debugAbort' }
  /** What the tab is doing right now (shown live in the popup). */
  | { type: 'live'; state: LiveState; text: string; newPage?: boolean }
  /** Merges into the stored settings (e.g. where the progress chip was dragged). */
  | { type: 'updateSettings'; patch: Partial<Settings> }
  | { type: 'status'; state: 'local' | 'fallback' | 'idle'; detail?: string; projectId?: string; ms?: number; cached?: boolean }

export type LiveState = 'loading' | 'compiling' | 'server' | 'idle' | 'off'
export interface LiveStatus { state: LiveState; text: string; at: number }
export const liveKey = (tabId: number) => `live:${tabId}`
/** Where a tab's last compile ran and why (chrome.storage.session, written by the background). */
export interface LastCompile { where: 'local' | 'server'; detail: string }
export const lastKey = (tabId: number) => `last:${tabId}`

/** The hello request's error when LocaLeaf isn't enabled for the page's exact origin. */
export const OFF_HERE = 'LocaLeaf is off for this site'

export interface HelloReply {
  settings: Settings
  mode: ProjectMode
  /** TeX Live release of the local engine. */
  texliveYear: number
}

export type CompileReply =
  | { kind: 'done'; epoch: number; result: CompileResult }
  | { kind: 'epochMismatch'; epoch: number }

// ---- content script ⇄ offscreen (runtime port, JSON) ----
export const ENGINE_PORT = 'olr-engine'

export type WireSync = { reset: boolean; writes: { path: string; content: WireContent }[]; deletes: string[] }

export type EngineRequest =
  | { type: 'sync'; projectId: string; clientId: string; sync: WireSync; expectEpoch: number | null }
  | { type: 'compile'; projectId: string; options: CompileOptions }
  | { type: 'stop' }
  | { type: 'clear'; projectId: string }
  | { type: 'debugAbort' }

export type WireCompileResult = Omit<CompileResult, 'files'> & { files: Record<string, string> }

export type EngineReply =
  | { kind: 'synced'; epoch: number }
  | { kind: 'epochMismatch'; epoch: number }
  | { kind: 'compiled'; epoch: number; result: WireCompileResult }
  | { kind: 'ok' }

// ---- runtime messages to the background ----
export type BackgroundRequest =
  | { type: 'ensureEngine' }
  /** From the popup: turn LocaLeaf on for origin now, or (whenGranted) once the browser grants its permission. */
  | { type: 'enableSite'; origin: string; tabId?: number; whenGranted: boolean }
  | { type: 'offscreenReady' }
  | { type: 'closeEngine' }
  | { type: 'getEngineConfig' }
  | { type: 'status'; state: 'local' | 'fallback' | 'idle'; detail?: string; projectId?: string; ms?: number; cached?: boolean }
  | { type: 'engineStatus' }
  | { type: 'restartEngine' }
  | { type: 'live'; state: LiveState; text: string; newPage?: boolean }
