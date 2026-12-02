// End-to-end test of the Firefox build (dist-firefox-test) in Firefox, driven by Puppeteer over WebDriver BiDi
// (Playwright can't load Firefox add-ons). Login and uploads run in Chromium with the shared helpers; the session
// cookie is handed to Firefox. Firefox's background idle limit is shortened (config/test.json
// firefoxBackgroundIdleMs), so every compile longer than that also checks that the background page, which runs
// the engine in Firefox, is kept alive.
// The Firefox build leaves the TeX Live bundle out (config/firefox.json downloadAssets) and downloads it on first
// use, in pieces, without host permission (GitHub Pages allows cross-origin downloads); here from a local server
// with the same pieces instead of GitHub Pages, through the same download and SHA-256 check.
// Prereqs: Overleaf CE (dev/overleaf-ce) running; Firefox ≥ 140 (OLR_TEST_FIREFOX=/path, default: firefox on PATH).
// Usage: node test/e2e/firefox.mjs
import { execFileSync } from 'node:child_process'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import puppeteer from 'puppeteer-core'
import { ROOT, readJson } from '../../scripts/lib.mjs'
import { findBrowser } from '../lib/browser.mjs'
import { serve } from '../lib/server.mjs'
import { harness, preflight } from '../lib/harness.mjs'
import { OVERLEAF_URL, ensureAdmin, login, uploadProject } from './overleaf.mjs'

const h = harness('e2e-firefox')
await preflight(OVERLEAF_URL)
const { firefoxBackgroundIdleMs, spinCount, pdfTextMs } = readJson('config/test.json')
const TIMEOUT = h.stepMs
const EXTENSION_DIR = join(ROOT, 'dist-firefox-test')
// the add-on's moz-extension:// host, fixed so the test can open its pages
const EXTENSION_UUID = '6f1e3c2a-5b7d-4e8f-9a0b-1c2d3e4f5a6b'
const firefoxPath = process.env.OLR_TEST_FIREFOX ?? execFileSync('which', ['firefox'], { encoding: 'utf8' }).trim()

const engineCfg = readJson('config/engine.json')
// the pieces as on GitHub Pages (engine.json assetDownloadPartMB): byte ranges of the unmodified files
const pieces = join(ROOT, 'test/.cache/engine-pieces')
mkdirSync(pieces, { recursive: true })
for (const name of readJson('config/firefox.json').downloadAssets) {
  const bytes = readFileSync(join(ROOT, engineCfg.vendorDir, name))
  const step = engineCfg.assetDownloadPartMB * 1024 * 1024
  for (let i = 0; i * step < bytes.length; i++) writeFileSync(join(pieces, `${name}.part${i}`), bytes.subarray(i * step, (i + 1) * step))
}
const assets = await serve({ '/busytex/': pieces })
h.onCleanup(() => assets.close?.())
h.step('building the Firefox test build')
execFileSync(process.execPath, [join(ROOT, 'scripts/build.mjs')], { stdio: 'ignore', env: { ...process.env, LOCALEAF_BROWSER: 'firefox', OLR_DIST_DIR: 'dist-firefox-test', LOCALEAF_SITES: OVERLEAF_URL, LOCALEAF_ANY_SITE: '0', OLR_TEST_HOOKS: '1', LOCALEAF_ASSET_URL: `${assets.origin}/busytex/{name}` } })
const leftOut = readJson('config/firefox.json').downloadAssets
const shipped = readdirSync(join(EXTENSION_DIR, 'busytex'))

const results = []
let failures = 0
const check = async (name, ok, detail = '') => {
  results.push({ check: name, result: ok ? 'ok' : 'FAIL', detail: String(detail).slice(0, 200) })
  h.step(`${ok ? 'ok  ' : 'FAIL'} ${name}`)
  if (!ok) { failures++; await h.saveArtifacts(`check failed: ${name}`) }
}

await check('the package leaves the TeX Live bundle out', leftOut.every(n => !shipped.some(f => f.startsWith(n))), shipped.join(' '))

// ---- setup in Chromium: account, projects, session cookie ----
const work = mkdtempSync(join(tmpdir(), 'olr-ff-projects-'))
const slowDir = join(work, 'slow')
cpSync(join(ROOT, 'test/e2e/projects/slow'), slowDir, { recursive: true })
writeFileSync(join(slowDir, 'main.tex'), readFileSync(join(slowDir, 'main.tex'), 'utf8').replace('SPINCOUNT', String(spinCount)))
const setupBrowser = await chromium.launch({ executablePath: findBrowser(), headless: true })
let basicId, slowId, cookies
try {
  const setup = await (await setupBrowser.newContext()).newPage()
  setup.setDefaultTimeout(TIMEOUT)
  await ensureAdmin(setup)
  await login(setup)
  basicId = await uploadProject(setup, join(ROOT, 'test/e2e/projects/basic'), `ff-e2e-${Date.now()}`)
  slowId = await uploadProject(setup, slowDir, `ff-e2e-slow-${Date.now()}`)
  cookies = await setup.context().cookies(OVERLEAF_URL)
} finally {
  await setupBrowser.close()
  rmSync(work, { recursive: true, force: true })
}

// ---- Firefox with the add-on ----
const browser = await puppeteer.launch({ browser: 'firefox', executablePath: firefoxPath, headless: !process.env.OLR_TEST_HEADED, dumpio: !!process.env.OLR_FF_DUMPIO, extraPrefsFirefox: { ...(process.env.OLR_FF_DUMPIO ? { 'devtools.console.stdout.chrome': true, 'devtools.console.stdout.content': true } : {}), 'extensions.background.idle.timeout': firefoxBackgroundIdleMs, 'extensions.originControls.grantByDefault': true, 'extensions.webextensions.uuids': JSON.stringify({ [readJson('config/firefox.json').geckoId]: EXTENSION_UUID }) } })
h.onCleanup(() => browser.close())
const serverCompiles = []

function watchConsole(page, tag) {
  h.track(tag, page)
  const lines = []
  page.on('console', async m => { if (m.text().includes('[localeaf]')) lines.push((await Promise.all(m.args().map(a => a.jsonValue().then(v => (typeof v === 'string' ? v : JSON.stringify(v)), () => a.toString())))).join(' ')) })
  page.on('request', r => { if (/\/project\/[^/]+\/compile(\?|$)/.test(r.url())) serverCompiles.push(r.url()) })
  return {
    lines,
    async waitFor(re, from = 0) {
      const t0 = Date.now()
      for (;;) {
        const hit = lines.slice(from).find(l => re.test(l))
        if (hit) return hit
        if (Date.now() - t0 > TIMEOUT) throw new Error(`${tag}: timed out waiting for ${re}; saw:\n${lines.join('\n')}`)
        await new Promise(r => setTimeout(r, 100))
      }
    },
  }
}
const pdfText = page => page.evaluate(() => [...document.querySelectorAll('.pdfViewer .textLayer')].map(e => e.textContent).join(' '))
async function waitForPdfText(page, needle) {
  const t0 = Date.now()
  while (!(await pdfText(page)).includes(needle)) {
    if (Date.now() - t0 > pdfTextMs) return false
    await new Promise(r => setTimeout(r, 200))
  }
  return true
}
async function typeAtEndOfLine(page, lineText, text) {
  const line = await page.waitForSelector(`.cm-content .cm-line ::-p-text(${lineText})`)
  await line.click()
  await page.keyboard.press('End')
  await page.keyboard.type(text)
}
async function recompile(page) {
  await page.keyboard.down('Control')
  await page.keyboard.press('Enter')
  await page.keyboard.up('Control')
}
const DONE = /compiled .* locally|local compile failed|on the server/

try {
  const id = await browser.installExtension(EXTENSION_DIR)
  h.step(`installed ${id}`)
  await browser.setCookie(...cookies.map(c => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, ...(c.expires > 0 ? { expires: Math.floor(c.expires) } : {}), httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite })))

  // The background registers the page scripts right after the install; until then a page opens without them
  // (like a tab opened before enabling a site, which the popup reloads). Reload until LocaLeaf is in the page.
  const page = await browser.newPage()
  page.setDefaultTimeout(TIMEOUT)
  const con = watchConsole(page, 'basic')
  await h.waitFor('the page scripts to be registered', async () => {
    await page.goto(`${OVERLEAF_URL}/project/${basicId}`)
    return page.evaluate(() => !!window.__localeaf)
  }, TIMEOUT, 500)
  const t0 = Date.now()

  // 1. Opening a project compiles it locally; the PDF shows in Overleaf's viewer.
  const first = await con.waitFor(DONE)
  await check('compile on load is local', /compiled main\.tex locally: success/.test(first), first)
  await check('PDF from the local build is shown', await waitForPdfText(page, 'MARKER-SECOND-ORIGINAL'), `${Date.now() - t0} ms from navigation`)

  // 2. Edit + recompile, after waiting longer than Firefox's idle limit: the engine is still there (same epoch,
  //    no new engine start), so the background page wasn't suspended between compiles.
  await new Promise(r => setTimeout(r, firefoxBackgroundIdleMs * 2))
  const n2 = con.lines.length
  await typeAtEndOfLine(page, 'This paragraph comes from the main file.', ' EDITEDINFIREFOX.')
  await recompile(page)
  const second = await con.waitFor(DONE, n2)
  await check('edit + recompile is local', /locally: success/.test(second), second)
  await check('edit appears in the PDF', await waitForPdfText(page, 'EDITEDINFIREFOX'))
  await check('the engine stayed up between compiles', !con.lines.slice(n2).some(l => /starting the TeX engine/.test(l)), con.lines.slice(n2).filter(l => /engine/.test(l)).join(' | '))

  // 3. A compile far longer than Firefox's idle limit finishes locally (the background page is kept alive).
  const slow = await browser.newPage()
  slow.setDefaultTimeout(TIMEOUT)
  const conSlow = watchConsole(slow, 'slow')
  const ts = Date.now()
  await slow.goto(`${OVERLEAF_URL}/project/${slowId}`)
  const slowDone = await conSlow.waitFor(DONE)
  const slowMs = Date.now() - ts
  await check('a long compile finishes locally', /locally: success/.test(slowDone) && slowMs > firefoxBackgroundIdleMs, `${slowMs} ms · ${slowDone}`)
  await check('its PDF is shown', await waitForPdfText(slow, 'SLOWDONE'))

  // 4. Nothing was compiled on the server.
  await check('no compile request reached the server', serverCompiles.length === 0, serverCompiles.join(', '))
} catch (e) {
  await check('test ran to the end', false, String(e?.stack ?? e).slice(0, 2000))
} finally {
  await browser.close()
  h.done()
}
console.table(results)
process.exit(failures ? 1 : 0)
