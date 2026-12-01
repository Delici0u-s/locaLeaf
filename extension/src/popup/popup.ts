// Popup: switch LocaLeaf on/off for the current site, pick local/server compiling for the project,
// show compile statistics and engine state, and edit settings (grouped and labelled from
// config/settings.ui.json; anything not described there appears under "Advanced").
import { BUILTIN_SITES, hostPermissions } from '../shared/sites'
import { isSecureUrl } from '../shared/safe-path'
import { readParts } from '../engine/assets'
import engineConfig from '../../../config/engine.json'
import ui from '../../../config/settings.ui.json'
import { DEFAULT_SETTINGS, getStored, mergeSettings, type CompileStats, type ProjectMode } from '../shared/settings'
import { lastKey, liveKey, type LastCompile, type LiveStatus } from '../shared/messages'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const h = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { class?: string } = {}, ...children: (Node | string)[]) => {
  const el = document.createElement(tag)
  const { class: cls, ...rest } = props
  if (cls) el.className = cls
  Object.assign(el, rest)
  el.append(...children)
  return el
}

interface Field { label?: string; help?: string; unit?: string; options?: [string, string][]; url?: boolean }
const FIELDS = ui.fields as unknown as Record<string, Field>

async function main() {
  // ?tabId= lets tests (and debugging) open the popup in a tab for a given Overleaf tab.
  const forced = Number(new URLSearchParams(location.search).get('tabId'))
  const tab = forced ? await chrome.tabs.get(forced) : (await chrome.tabs.query({ active: true, currentWindow: true }))[0]
  const url = tab?.url ? new URL(tab.url) : null
  const origin = url && /^https?:$/.test(url.protocol) ? url.origin : null
  const projectId = url?.pathname.match(/^\/project\/([^/]+)/)?.[1] ?? null
  const origins = await getStored('origins')
  const builtIn = builtInSites()
  const enabled = !!origin && (origins.includes(origin) || builtIn.includes(origin))

  renderEngine()
  await renderSite(origin, enabled, builtIn.includes(origin ?? ''), origins, tab?.id)
  if (enabled && projectId) await renderProject(projectId, tab?.id)
  await renderStats(projectId, enabled && !!projectId ? tab?.id : undefined)
  await renderSettings()
}

/** True if the extension can access these origins; the browser asks only when it can't yet. Call it first thing in
 *  a click handler: Firefox refuses the request after an await (it must come from the user's input). */
async function ensureAccess(origins: string[]): Promise<boolean> {
  try {
    return await chrome.permissions.request({ origins })
  } catch {
    return false
  }
}

/** Sites granted in the manifest at build time (localeaf.local.json "sites"): always on, no prompt needed. */
const builtInSites = () => BUILTIN_SITES

function engineStatus(): Promise<{ state?: string; epoch?: number; error?: string } | undefined> {
  return chrome.runtime.sendMessage({ type: 'engineStatus' }).catch(() => undefined)
}

async function renderEngine() {
  const pill = $('engine')
  const r = await engineStatus()
  pill.className = `pill ${r?.state === 'ready' ? 'ready' : r?.state === 'error' ? 'error' : ''}`
  pill.textContent = r?.state === 'ready' ? 'engine ready' : r?.state === 'starting' ? 'engine starting' : r?.state === 'error' ? 'engine error' : 'engine idle'
  pill.title = r?.state === 'error' ? r.error ?? '' : r?.state === 'ready' ? 'The TeX engine is running.' : r?.state === 'starting' ? 'The TeX engine is starting.' : 'Starts when you open an enabled Overleaf project.'
  const restart = $<HTMLButtonElement>('restart')
  restart.hidden = !r?.state // only when there's an engine to restart
  restart.onclick = async () => {
    restart.disabled = true
    await chrome.runtime.sendMessage({ type: 'restartEngine' }).catch(() => undefined)
    restart.disabled = false
    renderEngine()
  }
  // while it starts, keep checking until it's ready (or failed)
  if (r?.state === 'starting' || (r && !r.state)) {
    const every = mergeSettings(await getStored('settings')).liveUpdateMs
    setTimeout(renderEngine, every)
  }
}

async function renderSite(origin: string | null, enabled: boolean, builtIn: boolean, origins: string[], tabId?: number) {
  const el = $('site')
  if (!origin) {
    el.replaceChildren(h('h2', {}, 'This site'), h('p', { class: 'muted' }, 'Open an Overleaf project to compile it locally.'))
    return
  }
  const host = new URL(origin).host
  const input = h('input', { type: 'checkbox', checked: enabled, disabled: builtIn })
  input.setAttribute('aria-label', `LocaLeaf on ${host}`)
  const note = h('p', { class: 'muted' }, builtIn ? 'Always on: built in via localeaf.local.json.' : enabled ? 'Compiles happen in this browser.' : 'Off: Overleaf compiles on its server as usual.')
  el.replaceChildren(
    h('h2', {}, 'This site'),
    h('div', { class: 'switch-row' }, h('div', { class: 'what' }, h('strong', {}, host), note), h('label', { class: 'switch' }, input, h('span'))),
  )
  const mirror = new URL(mergeSettings(await getStored('settings')).ctanMirror).origin
  const enable = async () => {
      // the site, the CTAN mirror, and where the Firefox build downloads TeX Live from (none in Chromium)
      if (!(await ensureAccess(hostPermissions([origin, mirror, ...__ASSET_HOSTS__])))) {
        input.checked = false
        el.append(h('p', { class: 'warn' }, `The browser didn't grant access to ${host}. Some browsers (Brave) never show the prompt: put "anySite": true or this site into localeaf.local.json, run npm run build and reload LocaLeaf.`))
        return
      }
      await chrome.storage.local.set({ origins: [...new Set([...origins, origin])] })
      if (tabId !== undefined) chrome.tabs.reload(tabId)
      window.close()
  }
  input.onchange = async () => {
    if (input.checked && !isSecureUrl(origin)) {
      // plain http: anyone on the network path could put a script into this site's pages, and such a script can
      // send compiles to LocaLeaf. Asked once more; the button's click is what the permission prompt needs.
      input.checked = false
      const go = h('button', { type: 'button' }, 'Turn on anyway')
      go.onclick = () => { input.checked = true; enable() }
      el.append(h('div', { class: 'warn' }, h('span', {}, `${host} uses plain http: anyone on the network between you and it could change its pages, and through them what LocaLeaf compiles. Use it only on a network you trust.`), h('br'), go))
      return
    }
    if (input.checked) return enable()
    await chrome.storage.local.set({ origins: origins.filter(o => o !== origin) })
    if (tabId !== undefined) chrome.tabs.reload(tabId)
    window.close()
  }
  if (enabled) await renderMirrorAccess(el)
}

/** Access the engine needs besides the site: the CTAN mirror (packages the bundle lacks; without it such projects
 *  compile on the server) and, in the Firefox build, where TeX Live is downloaded from on first use (without it
 *  nothing compiles locally). */
async function renderMirrorAccess(el: HTMLElement) {
  const mirror = new URL(mergeSettings(await getStored('settings')).ctanMirror).origin
  const needed = [mirror, ...__ASSET_HOSTS__]
  if (await chrome.permissions.contains({ origins: hostPermissions(needed) })) return
  const assets = __ASSET_HOSTS__.length > 0 && !(await chrome.permissions.contains({ origins: hostPermissions(__ASSET_HOSTS__) }))
  const parts = assets ? await readParts(chrome.runtime.getURL('busytex').replace(/\/$/, ''), engineConfig.assetParts) : {}
  const downloadMB = Object.values(parts).reduce((n, e) => n + (e.download ? e.size : 0), 0) / 1048576
  const button = h('button', { type: 'button' }, assets ? 'Allow the TeX Live download' : 'Allow access to the mirror')
  const text = h('span', {}, assets
    ? `LocaLeaf downloads TeX Live once from ${new URL(__ASSET_HOSTS__[0]).host} (${downloadMB.toFixed(0)} MB) and needs access to it; until then, projects compile on the server.`
    : `No access to the CTAN mirror ${new URL(mirror).host}: projects needing packages outside the built-in bundle compile on the server.`)
  const warn = h('div', { class: 'warn' }, text, h('br'), button)
  button.onclick = async () => {
    if (await ensureAccess(hostPermissions(needed))) warn.remove()
    else text.textContent = `The browser didn't grant access to ${needed.map(o => new URL(o).host).join(', ')} (see localeaf.local.json in the README).`
  }
  el.append(warn)
}

async function renderProject(projectId: string, tabId?: number) {
  const el = $('project')
  el.hidden = false
  const modes = await getStored('projectModes')
  const current: ProjectMode = modes[projectId] ?? 'local'
  const choice = (mode: ProjectMode, label: string) => {
    const b = h('button', { type: 'button' }, label)
    b.setAttribute('aria-pressed', String(mode === current))
    b.onclick = async () => {
      if (mode === current) return
      await chrome.storage.local.set({ projectModes: { ...modes, [projectId]: mode } })
      if (tabId !== undefined) chrome.tabs.reload(tabId)
      window.close()
    }
    return b
  }
  el.replaceChildren(
    h('h2', {}, 'This project compiles'),
    h('div', { class: 'segmented', role: 'group' }, choice('local', 'Locally'), choice('server', 'On the server')),
    h('p', { class: 'muted' }, 'Switching reloads the tab.'),
  )
}

const LIVE_LABEL: Record<LiveStatus['state'], string> = {
  loading: 'Loading', compiling: 'Compiling', server: 'On the server', idle: 'Idle', off: 'Off',
}

/** The tab's current activity, updated live while the popup is open. */
function nowTile(tabId: number): HTMLElement {
  const n = h('div', { class: 'n' }, '…')
  const l = h('div', { class: 'l' }, 'waiting for the page')
  const tile = h('div', { class: 'tile now' }, n, l)
  const show = (s?: LiveStatus) => {
    tile.dataset.state = s?.state ?? 'unknown'
    n.textContent = s ? LIVE_LABEL[s.state] : 'No status'
    l.textContent = s?.text ?? 'reload the Overleaf tab'
  }
  const key = liveKey(tabId)
  chrome.storage.session.get(key).then(r => show(r[key] as LiveStatus | undefined))
  chrome.storage.session.onChanged.addListener(changes => { if (key in changes) show(changes[key].newValue as LiveStatus | undefined) })
  return tile
}

async function renderStats(projectId: string | null, liveTabId?: number) {
  const stats = await getStored('stats')
  const s = projectId ? stats.projects[projectId] : undefined
  const total = stats.total
  const hasStats = !!total && total.local + total.server > 0
  if (!hasStats && liveTabId === undefined) return
  const sec = (ms: number) => `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 1)} s`
  const ago = (t: number) => {
    const m = Math.round((Date.now() - t) / 60_000)
    return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`
  }
  const tile = (n: string, l: string) => h('div', { class: 'tile' }, h('div', { class: 'n' }, n), h('div', { class: 'l' }, l))
  const tilesFor = (x: CompileStats | undefined) => {
    const tiles = h('div', { class: 'tiles' })
    if (liveTabId !== undefined) tiles.append(nowTile(liveTabId))
    if (x && x.local + x.server > 0) {
      tiles.append(
        tile(String(x.local), x.local ? `local · avg ${sec(x.localMs / x.local)}` : 'local'),
        tile(String(x.server), x.server ? `on the server · avg ${sec(x.serverMs / x.server)}` : 'on the server'),
        tile(sec(x.lastMs), `last (${x.lastWhere === 'local' ? 'local' : 'server'}, ${ago(x.lastAt)})`),
      )
    }
    return tiles
  }
  const el = $('stats')
  el.hidden = false
  const projectHas = !!s && s.local + s.server > 0
  const parts: Node[] = [h('h2', {}, liveTabId !== undefined || projectHas ? 'This project' : 'Compiles')]
  if (liveTabId !== undefined) {
    parts.push(tilesFor(s))
    const last = (await chrome.storage.session.get(lastKey(liveTabId)))[lastKey(liveTabId)] as LastCompile | null | undefined
    const lines = [
      last ? `Last compile ${last.where === 'local' ? 'locally' : 'on server'}.` : '',
      hasStats ? `All projects: ${total.local} local, ${total.server} on the server.` : '',
    ].filter(Boolean)
    if (lines.length) parts.push(h('p', { class: 'muted' }, ...lines.flatMap((l, i) => (i ? [h('br', {}), l] : [l]))))
  } else parts.push(tilesFor(total))
  el.replaceChildren(...parts)
}

/** All scalar/array settings as "a.b" paths. */
function settingPaths(obj: any, prefix = ''): string[] {
  return Object.entries(obj).flatMap(([k, v]) => (v && typeof v === 'object' && !Array.isArray(v) ? settingPaths(v, `${prefix}${k}.`) : [`${prefix}${k}`]))
}

async function renderSettings() {
  const stored = await getStored('settings')
  const effective = mergeSettings(stored) as any
  const get = (o: any, path: string) => path.split('.').reduce((x, k) => x?.[k], o)
  const all = settingPaths(DEFAULT_SETTINGS)
  const listed = new Set(ui.groups.flatMap(g => g.keys))
  const groups = [...ui.groups, { title: 'Advanced', keys: all.filter(p => !listed.has(p)) }]

  const save = async (path: string, value: unknown) => {
    const next: any = structuredClone(await getStored('settings'))
    const keys = path.split('.')
    let o = next
    for (const k of keys.slice(0, -1)) o = o[k] ??= {}
    o[keys[keys.length - 1]] = value
    await chrome.storage.local.set({ settings: next })
  }

  const field = (path: string) => {
    const meta = FIELDS[path] ?? {}
    const def = get(DEFAULT_SETTINGS, path)
    const value = get(effective, path)
    const id = `s-${path}`
    const label = h('label', { htmlFor: id }, meta.label ?? path)
    let control: HTMLElement
    let wide = false
    if (meta.options) {
      const select = h('select', { id })
      for (const [v, l] of meta.options) select.append(h('option', { value: v, selected: v === value }, l))
      select.onchange = () => save(path, select.value)
      control = select
      wide = true
    } else if (typeof def === 'boolean') {
      const input = h('input', { type: 'checkbox', id, checked: !!value })
      input.onchange = () => save(path, input.checked)
      control = h('label', { class: 'switch' }, input, h('span'))
    } else if (typeof def === 'number') {
      const input = h('input', { type: 'number', id, value: String(value) })
      input.onchange = () => save(path, Number(input.value))
      control = h('span', {}, input, ...(meta.unit ? [h('span', { class: 'unit' }, meta.unit)] : []))
    } else {
      const input = h('input', { type: 'text', id, value: Array.isArray(value) ? value.join(', ') : String(value ?? '') })
      const problem = h('p', { class: 'warn', hidden: true }, 'Only https addresses (or http on localhost): files from this server run in your compiles.')
      input.onchange = () => {
        // a server whose files run in compiles: plain http could be changed by anyone on the way ('' = the default)
        const bad = !!meta.url && input.value.trim() !== '' && !isSecureUrl(input.value.trim())
        problem.hidden = !bad
        if (!bad) save(path, Array.isArray(def) ? input.value.split(',').map(s => s.trim()).filter(Boolean) : input.value.trim())
      }
      control = h('span', {}, input, problem)
      wide = true
    }
    const row = h('div', { class: `field${wide ? ' wide' : ''}` }, label, control)
    if (meta.help) row.append(h('p', { class: 'help' }, meta.help))
    return row
  }

  $('groups').replaceChildren(...groups.filter(g => g.keys.length).map(g => h('details', {}, h('summary', {}, g.title), ...g.keys.map(field))))
  $('groups').append(h('p', { class: 'muted' }, 'Indicator settings apply right away; others when you reload the Overleaf tab (engine settings: when the engine restarts).'))
  $('reset').onclick = async () => {
    await chrome.storage.local.remove('settings')
    await renderSettings()
  }
}

main()
