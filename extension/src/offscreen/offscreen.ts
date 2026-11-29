// Offscreen document (Chromium): hosts the engine (host.ts). The background service worker opens it on demand
// and closes it when the engine is idle.
import { listenForEngineRequests, startEngineHost } from './host'

listenForEngineRequests()
;(async () => {
  const config = await chrome.runtime.sendMessage({ type: 'getEngineConfig' })
  startEngineHost({ config, onIdle: () => chrome.runtime.sendMessage({ type: 'closeEngine' }) })
  await chrome.runtime.sendMessage({ type: 'offscreenReady' })
})()
