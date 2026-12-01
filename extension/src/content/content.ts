// Content script (isolated world): bridges the page shim and the extension.
// Page ⇄ here: window.postMessage (structured clone). Here ⇄ offscreen engine: runtime port (JSON, base64).
import { fromBase64, toWire, wireSize } from '../shared/bytes'
import { ENGINE_PORT, EXT_CHANNEL, OFF_HERE, PAGE_CHANNEL, type CompileReply, type EngineReply, type EngineRequest, type HelloReply, type PageRequest, type SyncPayload, type WireSync } from '../shared/messages'
import { getStored, mergeSettings, type Settings } from '../shared/settings'
import { isEnabled } from '../shared/sites'
import { engineProjectId, isSafePath, isSafeProjectId } from '../shared/safe-path'
import engineConfig from '../../../config/engine.json'

let port: chrome.runtime.Port | null = null
/** Set by a stop request: the running compile (sync steps, then compile) must not send its next step. */
let stopRequested = false
let nextId = 0
const waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()

async function enginePort(): Promise<chrome.runtime.Port> {
  if (port) return port
  window.postMessage({ channel: EXT_CHANNEL, progress: 'starting the TeX engine' }, window.location.origin)
  const r = await chrome.runtime.sendMessage({ type: 'ensureEngine' })
  if (!r?.ok) throw new Error(`engine unavailable: ${r?.error ?? 'no response'}`)
  const p = chrome.runtime.connect({ name: ENGINE_PORT })
  p.onMessage.addListener(({ id, ok, value, error, progress }) => {
    if (progress !== undefined) {
      window.postMessage({ channel: EXT_CHANNEL, progress }, window.location.origin)
      return
    }
    const w = waiting.get(id)
    waiting.delete(id)
    if (ok) w?.resolve(value)
    else w?.reject(new Error(error))
  })
  p.onDisconnect.addListener(() => {
    port = null
    for (const w of waiting.values()) w.reject(new Error('engine disconnected'))
    waiting.clear()
  })
  port = p
  return p
}

async function engine(req: EngineRequest): Promise<EngineReply> {
  const p = await enginePort()
  const id = ++nextId
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject })
    p.postMessage({ id, req })
  })
}

/** Splits a sync into messages below the size limit; only the first may reset. */
function chunkSync(sync: SyncPayload, maxBytes: number): WireSync[] {
  const chunks: WireSync[] = [{ reset: sync.reset, writes: [], deletes: sync.deletes }]
  let size = 0
  for (const w of sync.writes) {
    const content = toWire(w.content)
    const n = wireSize(content)
    if (size + n > maxBytes && chunks[chunks.length - 1].writes.length) {
      chunks.push({ reset: false, writes: [], deletes: [] })
      size = 0
    }
    chunks[chunks.length - 1].writes.push({ path: w.path, content })
    size += n
  }
  return chunks
}

async function settings() {
  return mergeSettings(await getStored('settings'))
}

// Everything the page asks is untrusted: any script in the page can post these messages (an XSS on the site, another
// extension, a self-hosted site that isn't what it claims). So every request checks that LocaLeaf is on for this
// exact origin, a tab works on the one project it said hello for (under a key that includes the site), and the page
// may change only where its progress chip sits.

/** The project this tab said hello for, and the engine's key for it (site + project). */
let project: { id: string; engineId: string } | null = null

/** Settings the page itself may change (dragging the progress chip); everything else only in the popup. */
function pagePatch(patch: unknown): Partial<Settings> {
  const p = (patch ?? {}) as Record<string, unknown>
  const fraction = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1
  if (Object.keys(p).some(k => !['statusPosition', 'statusX', 'statusY'].includes(k)) || p.statusPosition !== 'custom' || !fraction(p.statusX) || !fraction(p.statusY)) {
    throw new Error('the page may only move the progress chip')
  }
  return { statusPosition: 'custom', statusX: p.statusX as number, statusY: p.statusY as number }
}

function checkSync(sync: SyncPayload) {
  const bad = [...sync.writes.map(w => w.path), ...sync.deletes].find(p => !isSafePath(p))
  if (bad !== undefined) throw new Error(`refused a file path: ${JSON.stringify(String(bad).slice(0, 200))}`)
}

function ownProject(projectId?: string): { id: string; engineId: string } {
  if (!project || (projectId !== undefined && projectId !== project.id)) throw new Error('this tab works on another project')
  return project
}

async function handle(req: PageRequest): Promise<unknown> {
  // match patterns can't name a port (Firefox), so this may run on another port of an enabled host
  if (!isEnabled(location.origin, await getStored('origins'))) throw new Error(OFF_HERE)
  switch (req.type) {
    case 'hello': {
      if (!isSafeProjectId(req.projectId)) throw new Error('not a project id')
      if (project && project.id !== req.projectId) throw new Error('this tab works on another project')
      project = { id: req.projectId, engineId: engineProjectId(location.origin, req.projectId) }
      const modes = await getStored('projectModes')
      enginePort().catch(() => undefined) // start the engine early: it takes a few seconds
      return { settings: await settings(), mode: modes[req.projectId] ?? 'local', texliveYear: engineConfig.texliveYear } satisfies HelloReply
    }
    case 'compile': {
      const { engineId } = ownProject(req.projectId)
      checkSync(req.sync)
      stopRequested = false
      const s = await settings()
      for (const chunk of chunkSync(req.sync, s.maxSyncChunkBytes)) {
        const r = await engine({ type: 'sync', projectId: engineId, clientId: req.clientId, sync: chunk, expectEpoch: req.expectEpoch })
        if (r.kind === 'epochMismatch') return { kind: 'epochMismatch', epoch: r.epoch } satisfies CompileReply
      }
      if (stopRequested) throw new Error('compile stopped')
      const r = await engine({ type: 'compile', projectId: engineId, options: req.options })
      if (r.kind !== 'compiled') throw new Error(`unexpected engine reply ${r.kind}`)
      const files = Object.fromEntries(Object.entries(r.result.files).map(([k, v]) => [k, fromBase64(v)]))
      return { kind: 'done', epoch: r.epoch, result: { ...r.result, files } } satisfies CompileReply
    }
    case 'live':
      return chrome.runtime.sendMessage({ type: 'live', state: req.state, text: req.text, newPage: req.newPage })
    case 'updateSettings': {
      const patch = pagePatch(req.patch)
      const current = await getStored('settings')
      await chrome.storage.local.set({ settings: { ...current, ...patch } })
      return null
    }
    case 'stop':
      ownProject()
      stopRequested = true
      return engine({ type: 'stop' })
    case 'clear':
      return engine({ type: 'clear', projectId: ownProject(req.projectId).engineId })
    case 'debugAbort':
      return engine({ type: 'debugAbort' })
    case 'status':
      return chrome.runtime.sendMessage({ type: 'status', state: req.state, detail: typeof req.detail === 'string' ? req.detail.slice(0, 500) : undefined, projectId: ownProject(req.projectId).id, ms: req.ms, cached: req.cached })
  }
}

// Settings changed in the popup: hand them to the page right away (no reload needed).
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !('settings' in changes)) return
  window.postMessage({ channel: EXT_CHANNEL, settings: mergeSettings(changes.settings.newValue as Partial<Settings> | undefined) }, window.location.origin)
})

window.addEventListener('message', event => {
  if (event.source !== window || event.data?.channel !== PAGE_CHANNEL) return
  const { id, req } = event.data as { id: number; req: PageRequest }
  const reply = (msg: object) => window.postMessage({ channel: EXT_CHANNEL, id, ...msg }, window.location.origin)
  handle(req).then(value => reply({ ok: true, value }), err => reply({ ok: false, error: String(err?.message ?? err) }))
})
