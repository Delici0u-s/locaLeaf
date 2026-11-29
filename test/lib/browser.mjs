// Launches the test browser (Brave by default, the browser this is built for) with a throwaway profile.
// env: OLR_TEST_BROWSER=/path/to/browser, OLR_TEST_HEADED=1,
//      OLR_TEST_ENGINE=firefox (Playwright's Firefox; pages only: Playwright can't load Firefox add-ons)
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, firefox } from 'playwright-core'
import { ROOT } from '../../scripts/lib.mjs'

/** The extension build the tests load (npm run build:test). */
export const EXTENSION_DIR = process.env.OLR_TEST_EXTENSION_DIR ?? join(ROOT, 'dist-test')

const CANDIDATES = ['brave-browser', 'brave', 'chromium', 'chromium-browser', 'google-chrome']

export function findBrowser() {
  if (process.env.OLR_TEST_BROWSER) return process.env.OLR_TEST_BROWSER
  for (const name of CANDIDATES) {
    try { return execFileSync('which', [name], { encoding: 'utf8' }).trim() } catch {}
  }
  return undefined
}

const ENGINE = process.env.OLR_TEST_ENGINE ?? 'chromium'

export async function launch({ extensionDir } = {}) {
  const profile = mkdtempSync(join(tmpdir(), 'olr-test-profile-'))
  if (ENGINE === 'firefox') {
    if (extensionDir) throw new Error('OLR_TEST_ENGINE=firefox runs pages only (Playwright cannot load Firefox add-ons)')
    const context = await firefox.launchPersistentContext(profile, { executablePath: process.env.OLR_TEST_BROWSER, headless: !process.env.OLR_TEST_HEADED })
    const close = async () => { await context.close(); rmSync(profile, { recursive: true, force: true }) }
    return { context, close }
  }
  const args = extensionDir ? [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`] : []
  const context = await chromium.launchPersistentContext(profile, {
    executablePath: findBrowser(),
    headless: !process.env.OLR_TEST_HEADED,
    args,
  })
  const close = async () => { await context.close(); rmSync(profile, { recursive: true, force: true }) }
  return { context, close }
}
