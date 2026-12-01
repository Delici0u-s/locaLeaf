// Where the engine runs, Chromium: in the offscreen document (offscreen.html), which the background service worker
// opens and closes. The build picks this module or engine-here.ts (Firefox) as "olr-engine-place".
import type { EngineConfig } from '../offscreen/host'

const OFFSCREEN_URL = 'offscreen.html'

let offscreenReady: Promise<void> | null = null
let resolveOffscreenReady: (() => void) | null = null

async function hasOffscreen(): Promise<boolean> {
  const contexts = await chrome.runtime.getContexts({ contextTypes: [chrome.runtime.ContextType.OFFSCREEN_DOCUMENT] })
  return contexts.length > 0
}

/** Starts the engine if needed; resolves once it takes requests (withTimeout bounds the wait). */
export async function ensureEngine(_config: () => Promise<EngineConfig>, withTimeout: (p: Promise<void>) => Promise<void>): Promise<void> {
  if (await hasOffscreen()) {
    // Chrome stops this service worker when idle while the engine document keeps running; a restarted worker
    // must not wait for a "ready" message that was sent long ago. Ask the engine directly instead.
    const alive = await chrome.runtime.sendMessage({ type: 'engineStatus' }).catch(() => undefined)
    if (alive?.state) return
    if (offscreenReady) return withTimeout(offscreenReady)
  }
  offscreenReady = new Promise(r => (resolveOffscreenReady = r))
  if (!(await hasOffscreen())) {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: [chrome.offscreen.Reason.WORKERS],
      justification: 'Runs the TeX engine (WebAssembly) that compiles Overleaf projects locally.',
    })
  }
  return withTimeout(offscreenReady)
}

/** The engine went idle: close its document. True if there was one to close. */
export function closeEngine(): boolean {
  offscreenReady = null
  chrome.offscreen.closeDocument().catch(() => undefined)
  return true
}

/** The offscreen document reports that the engine is ready. */
export function engineReady() {
  resolveOffscreenReady?.()
}
