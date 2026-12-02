// Builds clean releases (no localeaf.local.json sites, no dev origins) and zips them, with LICENSE and
// THIRD_PARTY.md: release/localeaf-<version>.zip (Chromium: unzip, then "Load unpacked" on the folder) and
// release/localeaf-firefox-<version>.zip (Firefox: signed by addons.mozilla.org before it installs permanently).
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT, readJson } from './lib.mjs'

const version = readJson('package.json').version
// a release of an existing version isn't silently replaced (bump the version, or pass --force)
const force = process.argv.includes('--force')
const TARGETS = [
  // unpacked: the newest Chromium release, unzipped for "Load unpacked" (same folder every time, so the browser
  // keeps the extension and its settings: reload it after packaging)
  { browser: 'chromium', dir: 'dist-release', zip: `localeaf-${version}.zip`, unpacked: 'chrome-unpacked' },
  { browser: 'firefox', dir: 'dist-release-firefox', zip: `localeaf-firefox-${version}.zip` },
]
mkdirSync(join(ROOT, 'release'), { recursive: true })
const existing = TARGETS.map(t => join(ROOT, 'release', t.zip)).filter(existsSync)
if (existing.length && !force) {
  console.error(`release ${version} exists already (${existing.join(', ')}): bump the version in package.json, or pass --force to replace it`)
  process.exit(1)
}
// The source for add-on reviewers: what the build needs, plus the build instructions, licenses and README. Not the
// tests, benchmarks or dev tools (not needed, and test payloads out of context look like what reviewers reject).
const SOURCE_PATHS = ['LICENSE', 'README.md', 'docs/BUILDING.md', 'docs/THIRD_PARTY.md', 'package.json', 'package-lock.json', 'tsconfig.json', 'scripts', 'config', 'extension', ':!scripts/test-all.mjs']

for (const t of TARGETS) {
  execFileSync(process.execPath, [join(ROOT, 'scripts/build.mjs')], {
    stdio: 'inherit',
    // a release must not carry anyone's server address: ignore localeaf.local.json
    // nor test hooks, even when packaged from a shell that has OLR_TEST_HOOKS set
    env: { ...process.env, LOCALEAF_BROWSER: t.browser, OLR_DIST_DIR: t.dir, LOCALEAF_SITES: '', LOCALEAF_ANY_SITE: '0', OLR_TEST_HOOKS: '0' },
  })
  const worker = readFileSync(join(ROOT, t.dir, 'engine-worker.js'), 'utf8')
  if (!worker.includes('"debugAbort" && false')) throw new Error(`${t.dir}: the engine worker looks like a test build (test hooks on); not packaged`)
  // the license and third-party notices travel with the program (AGPL-3.0)
  copyFileSync(join(ROOT, 'LICENSE'), join(ROOT, t.dir, 'LICENSE'))
  copyFileSync(join(ROOT, 'docs/THIRD_PARTY.md'), join(ROOT, t.dir, 'THIRD_PARTY.md'))
  const zip = join(ROOT, 'release', t.zip)
  rmSync(zip, { force: true })
  execFileSync('zip', ['-q', '-r', '-X', zip, '.', '-x', '*.map'], { cwd: join(ROOT, t.dir) })
  console.log(`release (${t.browser}): ${zip} (${(statSync(zip).size / 1048576).toFixed(0)} MB)`)
  if (t.unpacked) {
    const dir = join(ROOT, 'release', t.unpacked)
    // only ever holds an unzipped release: refuse to clear a folder that looks like something else
    if (existsSync(dir) && !existsSync(join(dir, 'manifest.json')) && readdirSync(dir).length) throw new Error(`${dir} isn't an unpacked release; not replacing it`)
    rmSync(dir, { recursive: true, force: true })
    execFileSync('unzip', ['-q', zip, '-d', dir])
    console.log(`unpacked (${t.browser}): ${dir} (load it with "Load unpacked", then reload after each npm run package)`)
  }
}

// From the last commit, so it matches the packages only if those paths have no uncommitted changes.
const sourceZip = join(ROOT, 'release', `localeaf-${version}-src.zip`)
let dirty = ''
try {
  dirty = execFileSync('git', ['status', '--porcelain', '--', ...SOURCE_PATHS], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
} catch {
  dirty = null // not a git checkout (e.g. built from the source package itself): nothing to archive
}
if (dirty === null) {
  console.log('source: skipped (not a git checkout)')
} else if (dirty) {
  console.log(`source: not written, uncommitted changes in it (commit first, then package again):\n${dirty}`)
} else {
  rmSync(sourceZip, { force: true })
  execFileSync('git', ['archive', '--format=zip', '-o', sourceZip, 'HEAD', '--', ...SOURCE_PATHS], { cwd: ROOT })
  console.log(`source: ${sourceZip} (${(statSync(sourceZip).size / 1048576).toFixed(1)} MB, from commit ${execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()})`)
}
