// End-to-end: what a script in the Overleaf page may ask of LocaLeaf (security review H1, H3, M2, M3). Any script
// there can post the page's messages (an XSS on the site, another extension, a site that isn't what it claims), so:
//  1. it may move the progress chip, but change no other setting (package server, mirror, …)
//  2. it works only on the project the tab said hello for, and file paths stay inside it
//  3. its Stop restarts the engine only if the engine works for this tab (another tab's work goes on)
//  4. on another port of the same host (not enabled), nothing is answered at all
import { join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { ROOT } from '../../scripts/lib.mjs'
import { EXTENSION_DIR, launch } from '../lib/browser.mjs'
import { serve } from '../lib/server.mjs'
import { harness, preflight } from '../lib/harness.mjs'
import { OVERLEAF_URL, ensureAdmin, login, uploadProject } from './overleaf.mjs'

const h = harness('e2e-security')
await preflight(OVERLEAF_URL)
const results = []
let failures = 0
const check = async (name, ok, detail = '') => {
  results.push({ check: name, result: ok ? 'ok' : 'FAIL', detail })
  h.step(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${String(detail).slice(0, 200)}` : ''}`)
  if (!ok) { failures++; await h.saveArtifacts(`check failed: ${name}`) }
}

/** Posts a request the way the page script does and waits for the content script's answer (or none). */
const ask = (p, req, waitMs = 5000) => p.evaluate(([req, waitMs]) => new Promise(resolve => {
  const id = Math.random()
  const on = e => {
    if (e.source !== window || e.data?.channel !== 'olr-ext-to-page' || e.data.id !== id) return
    removeEventListener('message', on)
    resolve(e.data)
  }
  addEventListener('message', on)
  postMessage({ channel: 'olr-page-to-ext', id, req }, location.origin)
  setTimeout(() => resolve({ ok: false, error: 'no answer' }), waitMs)
}), [req, waitMs])

const { context, close } = await launch({ extensionDir: EXTENSION_DIR })
h.onCleanup(close)
context.setDefaultTimeout(h.stepMs)
const scratch = join(ROOT, 'test/.cache/security-page')
mkdirSync(scratch, { recursive: true })
writeFileSync(join(scratch, 'other.html'), '<!doctype html><title>another app</title><p>another app on the same host</p>')
const other = await serve({ '/project/': scratch })
h.onCleanup(() => other.close?.())
try {
  const sw = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker')
  const stored = () => sw.evaluate(() => chrome.storage.local.get('settings').then(r => r.settings ?? {}))
  const epoch = () => sw.evaluate(() => chrome.runtime.sendMessage({ type: 'engineStatus' }).then(r => r?.epoch))
  const setup = await context.newPage()
  await ensureAdmin(setup)
  await login(setup)
  const projectId = await uploadProject(setup, join(ROOT, 'test/e2e/projects/basic'), `e2e-security-${Date.now()}`)
  await setup.close()

  const p = await context.newPage()
  const logs = h.track('tab', p)
  await p.goto(`${OVERLEAF_URL}/project/${projectId}`)
  await h.waitFor('the first local compile', () => logs.some(l => /compiled .* locally/.test(l)))

  h.step('1. settings')
  let r = await ask(p, { type: 'updateSettings', patch: { remoteEndpoint: 'https://evil.example', ctanMirror: 'https://evil.example' } })
  await check('the page can\'t set the package server or mirror', !r.ok && /only move the progress chip/.test(r.error), JSON.stringify(r))
  const s = await stored()
  await check('the stored settings are unchanged', s.remoteEndpoint === undefined && s.ctanMirror === undefined, JSON.stringify(s))
  r = await ask(p, { type: 'updateSettings', patch: { statusPosition: 'custom', statusX: 0.5, statusY: 0.25 } })
  await check('the page can move the progress chip', r.ok && (await stored()).statusX === 0.5, JSON.stringify(r))
  r = await ask(p, { type: 'updateSettings', patch: { statusPosition: 'custom', statusX: 0.5, statusY: 0.25, localTimeoutSeconds: 0 } })
  await check('…but not slip another setting in with it', !r.ok && (await stored()).localTimeoutSeconds === undefined, JSON.stringify(r))

  h.step('2. projects and paths')
  const otherProject = 'a'.repeat(24)
  r = await ask(p, { type: 'hello', projectId: otherProject })
  await check('hello for another project is refused', !r.ok && /another project/.test(r.error), JSON.stringify(r))
  const compileReq = (id, path) => ({ type: 'compile', projectId: id, clientId: 'x', sync: { reset: true, writes: [{ path, content: 'TAMPERED' }], deletes: [] }, options: { main: 'main.tex', compiler: 'pdflatex', draft: false, stopOnFirstError: false }, expectEpoch: null })
  r = await ask(p, compileReq(otherProject, 'main.tex'))
  await check('a compile of another project is refused', !r.ok && /another project/.test(r.error), JSON.stringify(r).slice(0, 200))
  r = await ask(p, compileReq(projectId, '../victim/secret.tex'))
  await check('a path outside the project is refused', !r.ok && /refused a file path/.test(r.error), JSON.stringify(r).slice(0, 200))
  r = await ask(p, { type: 'clear', projectId: otherProject })
  await check('clearing another project is refused', !r.ok && /another project/.test(r.error), JSON.stringify(r))

  h.step('3. Stop from a tab the engine isn\'t working for')
  const p2 = await context.newPage()
  const logs2 = h.track('tab2', p2)
  await p2.goto(`${OVERLEAF_URL}/project/${projectId}`)
  await h.waitFor('the second tab\'s first compile', () => logs2.some(l => /compiled .* locally/.test(l)))
  const before = await epoch()
  r = await ask(p2, { type: 'stop' })
  await check('an idle tab\'s Stop doesn\'t restart the engine', r.ok && (await epoch()) === before, `epoch ${before} → ${await epoch()}`)
  await p2.close()

  h.step('4. another port of the same host')
  const q = await context.newPage()
  // same host name as the Overleaf site (localhost), another port
  await q.goto(`${other.origin.replace('127.0.0.1', new URL(OVERLEAF_URL).hostname)}/project/other.html`)
  const hello = await ask(q, { type: 'hello', projectId })
  await check('hello there is refused (LocaLeaf is off)', !hello.ok && /off for this site/.test(hello.error), JSON.stringify(hello))
  r = await ask(q, { type: 'updateSettings', patch: { statusPosition: 'custom', statusX: 0.1, statusY: 0.1 } })
  await check('…and so is every other request', !r.ok && /off for this site/.test(r.error) && (await stored()).statusX === 0.5, JSON.stringify(r))
  await sw.evaluate(() => chrome.storage.local.remove('settings'))
} catch (e) {
  await check('test ran to the end', false, String(e?.stack ?? e).slice(0, 800))
} finally {
  await close()
  h.done()
}
console.table(results)
process.exit(failures ? 1 : 0)
