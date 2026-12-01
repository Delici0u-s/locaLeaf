// Where the engine runs, Firefox (no offscreen documents): in this background page. The build picks this module or
// engine-offscreen.ts (Chromium) as "olr-engine-place".
import { listenForEngineRequests, shutdownEngineHost, startEngineHost, type EngineConfig } from '../offscreen/host'

// at startup: Firefox only wakes a suspended background page for listeners registered then
listenForEngineRequests()

/** Firefox suspends a background page after 30 s without events, also in the middle of a compile; an extension
 *  API call resets that timer. Kept up while the engine is needed (tabs connected, or the idle wait runs). */
const KEEP_ALIVE_MS = 10_000
let keepAlive: ReturnType<typeof setInterval> | undefined
function setNeeded(needed: boolean) {
  clearInterval(keepAlive)
  keepAlive = needed ? setInterval(() => chrome.runtime.getPlatformInfo(), KEEP_ALIVE_MS) : undefined
}

let running = false

export async function ensureEngine(config: () => Promise<EngineConfig>, _withTimeout: (p: Promise<void>) => Promise<void>): Promise<void> {
  if (running) return
  running = true
  startEngineHost({
    config: await config(),
    onIdle: () => { running = false; shutdownEngineHost() },
    onNeeded: setNeeded,
  })
}

/** Nothing to close here: the engine host shuts itself down when idle. */
export function closeEngine(): boolean {
  return false
}

export function engineReady() {}
