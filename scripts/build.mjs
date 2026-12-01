// Builds the extension into dist/ (load it unpacked from there).
// Sites built in: the Overleaf addresses in localeaf.local.json ({"sites": ["https://overleaf.example.com"]},
// git-ignored) or LOCALEAF_SITES="https://a,https://b" are granted and injected statically, so no permission
// prompt is needed (some browsers never show it; the e2e tests can't click it). The CTAN mirror is added too.
import { cpSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, copyFileSync, openSync, readSync, closeSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { build } from 'esbuild'
import { ROOT, readJson } from './lib.mjs'
import { hostPattern } from '../extension/src/shared/patterns.mjs'

// LOCALEAF_BROWSER=firefox: a Firefox build (manifest from config/firefox.json; default folder dist-firefox/).
const BROWSER = process.env.LOCALEAF_BROWSER ?? 'chromium'
if (!['chromium', 'firefox'].includes(BROWSER)) throw new Error(`LOCALEAF_BROWSER must be chromium or firefox, not ${BROWSER}`)
const firefox = BROWSER === 'firefox' ? readJson('config/firefox.json') : null
// OLR_DIST_DIR: where to build (the tests use dist-test/, so the dist/ you load in the browser stays untouched)
const DIST = join(ROOT, process.env.OLR_DIST_DIR ?? (firefox ? 'dist-firefox' : 'dist'))
const SRC = join(ROOT, 'extension/src')
const engine = readJson('config/engine.json')
const pkg = readJson('package.json')
const LOCAL_CONFIG = join(ROOT, 'localeaf.local.json')
const localConfig = existsSync(LOCAL_CONFIG) ? JSON.parse(readFileSync(LOCAL_CONFIG, 'utf8')) : {}
const builtInSites = (process.env.LOCALEAF_SITES !== undefined ? process.env.LOCALEAF_SITES.split(',') : localConfig.sites ?? [])
  .map(s => s.trim()).filter(Boolean).map(s => new URL(s).origin)
// "anySite": true grants access to all sites up front, so turning on a site in the popup never needs a
// permission prompt. LocaLeaf still only runs on the sites you enable.
const anySite = process.env.LOCALEAF_ANY_SITE !== undefined ? process.env.LOCALEAF_ANY_SITE === '1' : localConfig.anySite === true

// Engine files the Firefox build leaves out and downloads on first use, unmodified, checked against their SHA-256
// (addons.mozilla.org: 250 MiB limit, and third-party files must stay byte-for-byte as released). LOCALEAF_ASSET_URL
// overrides where from (the tests serve vendor/busytex themselves).
const downloads = firefox?.downloadAssets ?? []
const assetUrl = (process.env.LOCALEAF_ASSET_URL ?? engine.assetDownloadUrl).replace('{version}', engine.busytexVersion)
const assetHosts = downloads.length ? [...new Set([new URL(assetUrl).origin, ...(process.env.LOCALEAF_ASSET_URL ? [] : engine.assetRedirectHosts)])] : []

const vendor = join(ROOT, engine.vendorDir)
if (!existsSync(join(vendor, '.version'))) {
  console.error(`engine assets missing in ${engine.vendorDir}: run "npm run assets" first`)
  process.exit(1)
}

rmSync(DIST, { recursive: true, force: true })
mkdirSync(DIST, { recursive: true })

// Test-only hooks (simulating an engine crash) exist only in test builds: OLR_TEST_HOOKS=1.
const TEST_HOOKS = process.env.OLR_TEST_HOOKS === '1'
// Test builds also change some setting defaults (config/test.json "extensionDefaults"), e.g. so tests that
// check local-only compiling aren't raced by the server; a test that needs the real default sets it.
const settingsOverrides = TEST_HOOKS ? readJson('config/test.json').extensionDefaults ?? {} : {}
// where the background runs the engine: Chromium's offscreen document, or (Firefox) the background page itself.
// Only the browser's own path is in the bundle (Firefox has no chrome.offscreen; tsconfig.json maps the Chromium one).
const enginePlace = `./extension/src/background/${firefox ? 'engine-here' : 'engine-offscreen'}.ts`
// charset utf8: text like … stays as written instead of \u2026 escapes (easier to read for add-on reviewers)
const common = { absWorkingDir: ROOT, alias: { 'olr-engine-place': enginePlace }, charset: 'utf8', bundle: true, target: firefox?.esbuildTarget ?? 'chrome120', sourcemap: 'linked', logLevel: 'warning', legalComments: 'eof', define: { __TEST_HOOKS__: String(TEST_HOOKS), __SETTINGS_OVERRIDES__: JSON.stringify(settingsOverrides), __BUILTIN_SITES__: JSON.stringify(builtInSites), __ASSET_HOSTS__: JSON.stringify(assetHosts) } }
await Promise.all([
  build({ ...common, entryPoints: [join(SRC, 'background/background.ts')], outfile: join(DIST, 'background.js'), format: 'esm' }),
  build({ ...common, entryPoints: [join(SRC, 'content/content.ts')], outfile: join(DIST, 'content.js'), format: 'iife' }),
  build({ ...common, entryPoints: [join(SRC, 'page/main.ts')], outfile: join(DIST, 'page.js'), format: 'iife' }),
  build({ ...common, entryPoints: [join(SRC, 'offscreen/offscreen.ts')], outfile: join(DIST, 'offscreen.js'), format: 'iife' }),
  build({ ...common, entryPoints: [join(SRC, 'engine/worker.ts')], outfile: join(DIST, 'engine-worker.js'), format: 'iife' }),
  build({ ...common, entryPoints: [join(SRC, 'popup/popup.ts')], outfile: join(DIST, 'popup.js'), format: 'iife' }),
])
cpSync(join(ROOT, 'extension/static'), DIST, { recursive: true })
cpSync(join(ROOT, 'config/font-index.json'), join(DIST, 'font-index.json'))
cpSync(join(ROOT, 'config/texlive-files.json'), join(DIST, 'texlive-files.json'))
cpSync(join(ROOT, 'config/texlive-files.tsv'), join(DIST, 'texlive-files.tsv'))

// Engine assets: only what config/engine.json lists (hard links when possible; they're large).
const assets = join(DIST, 'busytex')
mkdirSync(assets)
const names = [...engine.engineFiles, ...engine.bundles.flatMap(b => [`${b}.js`, `${b}.data`])]
const partBytes = engine.maxAssetMB * 1024 * 1024
const parts = {}
for (const name of names) {
  const size = statSync(join(vendor, name)).size
  if (downloads.includes(name)) {
    const sha256 = createHash('sha256').update(readFileSync(join(vendor, name))).digest('hex')
    parts[name] = { download: assetUrl.replace('{name}', encodeURIComponent(name)), sha256, size }
    continue
  }
  if (size > partBytes) {
    // too big for one file (addons.mozilla.org): name.part0, name.part1, …, each gzipped (the bundle's own LZ4
    // leaves a third to gain, and addons.mozilla.org limits the unpacked size); the engine worker joins them
    const count = Math.ceil(size / partBytes)
    const fd = openSync(join(vendor, name), 'r')
    const buf = Buffer.alloc(partBytes)
    for (let i = 0; i < count; i++) {
      const n = readSync(fd, buf, 0, partBytes, i * partBytes)
      writeFileSync(join(assets, `${name}.part${i}`), gzipSync(buf.subarray(0, n), { level: engine.assetGzipLevel }))
    }
    closeSync(fd)
    parts[name] = { count, size, gzip: true }
    continue
  }
  try { linkSync(join(vendor, name), join(assets, name)) } catch { copyFileSync(join(vendor, name), join(assets, name)) }
}
writeFileSync(join(assets, engine.assetParts), JSON.stringify(parts))

const manifest = JSON.parse(readFileSync(join(ROOT, 'extension/manifest.json'), 'utf8'))

// Icons: the manifest lists the PNG sizes; each is rendered from the one SVG (square, centred, transparent).
// Icons: rendered once from localeaf.svg and committed (extension/icons/localeaf-<size>.png), so the build needs no
// image tools and is byte-for-byte reproducible.
mkdirSync(join(DIST, 'icons'), { recursive: true })
for (const rel of new Set([...Object.values(manifest.icons ?? {}), 'icons/localeaf.svg'])) copyFileSync(join(ROOT, 'extension', rel), join(DIST, rel))
// package.json "0.2.1-mozilla.3" (a resubmission of 0.2.1) → manifest "0.2.1.3": browsers take up to four numbers
manifest.version = (pkg.version ?? manifest.version).replace(/^(\d+\.\d+\.\d+)-[a-z]+\.(\d+)$/, '$1.$2')
if (!/^\d+(\.\d+){0,3}$/.test(manifest.version)) throw new Error(`version ${pkg.version} doesn't map to a browser version`)
if (builtInSites.length) {
  const mirror = new URL(readJson('config/settings.defaults.json').ctanMirror).origin
  // access granted up front; the background registers the page scripts for them (like for sites enabled in the popup)
  manifest.host_permissions = [...new Set([...(manifest.host_permissions ?? []), ...builtInSites.map(hostPattern), hostPattern(mirror), ...assetHosts.map(hostPattern)])]
  console.log(`built-in sites: ${builtInSites.join(', ')}`)
}
if (anySite) {
  manifest.host_permissions = [...new Set([...(manifest.host_permissions ?? []), 'https://*/*', 'http://*/*'])]
  // optional permissions already granted up front are redundant (the browser warns and drops them)
  const granted = new Set(manifest.host_permissions)
  manifest.optional_host_permissions = (manifest.optional_host_permissions ?? []).filter(p => !granted.has(p))
  if (!manifest.optional_host_permissions.length) delete manifest.optional_host_permissions
  console.log('anySite: access to all sites granted up front (LocaLeaf only runs where you enable it)')
}
if (firefox) {
  // Firefox: no offscreen documents (the background page runs the engine), a background page instead of a
  // service worker, and the add-on ID. AMO requires the data collection declaration: LocaLeaf collects nothing.
  manifest.background = { scripts: [manifest.background.service_worker], type: manifest.background.type }
  manifest.permissions = manifest.permissions.filter(p => p !== 'offscreen')
  delete manifest.minimum_chrome_version
  manifest.browser_specific_settings = { gecko: { id: firefox.geckoId, strict_min_version: firefox.strictMinVersion, data_collection_permissions: { required: ['none'] } } }
  rmSync(join(DIST, 'offscreen.html'), { force: true })
  rmSync(join(DIST, 'offscreen.js'), { force: true })
  rmSync(join(DIST, 'offscreen.js.map'), { force: true })
  console.log('Firefox build')
}
writeFileSync(join(DIST, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
console.log(`built ${DIST}`)
