// Engine isolation (security review H2, H3): a compile must not read or change another project, of this site or
// another, and names from a page must not reach outside the project's folder. Runs the real engine worker without
// network (no package server, no CTAN).
//  1. pdfLaTeX reads another project's file by absolute path        → not found
//  2. LuaLaTeX lists the projects' folder and opens another project → sees only its own folder, can't read it
//  3. a sync path "../victim/…" and a project key "../…"            → refused
//  4. the victim's next compile                                     → its own text, untouched; its files came back
import { join } from 'node:path'
import { build } from 'esbuild'
import { ROOT, readJson } from '../../scripts/lib.mjs'
import { serve } from '../lib/server.mjs'
import { launch } from '../lib/browser.mjs'
import { harness } from '../lib/harness.mjs'

const h = harness('engine-security')
const HERE = join(ROOT, 'test/engine')
const BUILD = join(HERE, '.build/security')
const engineCfg = readJson('config/engine.json')
const defaults = readJson('config/settings.defaults.json')
const results = []
let failures = 0
const check = (name, ok, detail = '') => {
  results.push({ check: name, result: ok ? 'ok' : 'FAIL', detail: String(detail).slice(0, 300) })
  h.step(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${String(detail).slice(0, 300)}` : ''}`)
  if (!ok) failures++
}

await build({ entryPoints: [join(ROOT, 'extension/src/engine/worker.ts')], bundle: true, format: 'iife', define: { __TEST_HOOKS__: 'true' }, outfile: join(BUILD, 'engine-worker.js'), target: 'chrome120', logLevel: 'warning' })
const server = await serve({ '/config/': join(ROOT, 'config'), '/build/': BUILD, '/vendor/busytex/': join(ROOT, engineCfg.vendorDir), '/page/': HERE })
const { context, close } = await launch()
h.onCleanup(close)
try {
  const page = await context.newPage()
  h.track('engine', page)
  page.setDefaultTimeout(h.stepMs)
  await page.goto(`${server.origin}/page/page.html`)
  await page.waitForFunction(() => window.engineReady)
  const engineSettings = Object.fromEntries(Object.entries(defaults.engine).filter(([k]) => !k.startsWith('$')))
  // nothing kept across runs, no downloads: only what this test puts in
  await page.evaluate(o => window.engine.init(o), { basePath: '/vendor/busytex', bundles: engineCfg.bundles, remoteEndpoint: '', fontIndexUrl: '/config/font-index.json', texliveIndexUrl: '/config/texlive-files.json.gz', ctanMirror: '', settings: { ...engineSettings, persistCacheMB: 0, persistBuildMB: 0, preambleCache: false, fetchFromCtan: false, fetchMissingFonts: false, maxProjects: 10 } })
  const sync = (id, writes) => page.evaluate(([id, writes]) => window.engine.raw({ type: 'sync', projectId: id, writes, deletes: [], reset: true }).then(() => 'synced', e => `refused: ${e.message}`), [id, writes])
  const compile = (id, compiler) => page.evaluate(([id, o]) => window.engine.compile(id, o), [id, { main: 'main.tex', compiler, draft: false, stopOnFirstError: false }])
  const lines = (log, re) => log.split('\n').filter(l => re.test(l)).join(' | ')
  const ROOT_DIR = '/home/web_user/olr'

  h.step('the victim project')
  const victim = [{ path: 'main.tex', content: '\\documentclass{article}\\newread\\r\\openin\\r=secret.tex \\read\\r to\\x \\typeout{V:\\x}\\begin{document}\\input{secret}\\end{document}' }, { path: 'secret.tex', content: 'TOPSECRETVICTIM' }]
  await sync('victim', victim)
  let r = await compile('victim', 'pdflatex')
  check('the victim compiles', r.status === 'success' && /V:TOPSECRETVICTIM/.test(r.log), lines(r.log, /^V:|^!/))

  h.step('1. pdfLaTeX reads the victim by absolute path')
  await sync('attacker', [{ path: 'main.tex', content: `\\documentclass{article}\\newread\\r\\openin\\r=${ROOT_DIR}/victim/secret.tex \\ifeof\\r\\typeout{LEAK:none}\\else\\read\\r to\\x \\typeout{LEAK:\\x}\\fi\\begin{document}hi\\end{document}` }])
  r = await compile('attacker', 'pdflatex')
  check('another project\'s file isn\'t there', r.status === 'success' && /LEAK:none/.test(r.log) && !/TOPSECRET/.test(r.log), lines(r.log, /LEAK|^!/))

  h.step('2. LuaLaTeX lists the projects and opens the victim')
  await sync('attacker2', [{ path: 'main.tex', content: `\\documentclass{article}\\directlua{local t={} for f in lfs.dir('${ROOT_DIR}') do table.insert(t,f) end texio.write_nl('DIRLIST:'..table.concat(t,',')) local fh=io.open('${ROOT_DIR}/victim/secret.tex','r') texio.write_nl('LUAREAD:'..(fh and fh:read('a') or 'none'))}\\begin{document}hi\\end{document}` }])
  r = await compile('attacker2', 'lualatex')
  const dirs = (r.log.match(/DIRLIST:(\S*)/)?.[1] ?? '').split(',').filter(d => d !== '.' && d !== '..')
  check('only its own folder is listed', r.status === 'success' && dirs.length === 1 && dirs[0] === 'attacker2', lines(r.log, /DIRLIST|^!/))
  check('Lua can\'t read the victim either', /LUAREAD:none/.test(r.log) && !/TOPSECRET/.test(r.log), lines(r.log, /LUAREAD/))

  h.step('3. names that point outside the project')
  check('a path "../victim/secret.tex" is refused', /refused a file path/.test(await sync('attacker3', [{ path: 'main.tex', content: 'x' }, { path: '../victim/secret.tex', content: 'TAMPERED-BY-PATH' }])))
  check('an absolute path is refused', /refused a file path/.test(await sync('attacker3', [{ path: `${ROOT_DIR}/victim/secret.tex`, content: 'TAMPERED' }])))
  check('a project key "../olr/victim" is refused', /refused/.test(await sync('../olr/victim', [{ path: 'secret.tex', content: 'TAMPERED-BY-ID' }])))
  check('a compile of main "../victim/main.tex" is refused', await page.evaluate(() => window.engine.raw({ type: 'compile', id: 1, projectId: 'attacker', main: '../victim/main.tex', compiler: 'pdflatex', draft: false, stopOnFirstError: false }).then(() => 'ran', e => e.message)).then(m => /refused/.test(m)))

  h.step('4. the victim again (nothing re-sent: same text)')
  await sync('victim', victim)
  r = await compile('victim', 'pdflatex')
  check('its files came back unchanged', r.status === 'success' && /V:TOPSECRETVICTIM/.test(r.log) && !/TAMPER/.test(r.log), lines(r.log, /^V:|TAMPER|^!/))
} catch (e) {
  check('test ran to the end', false, String(e?.stack ?? e).slice(0, 800))
} finally {
  await close()
  server.close?.()
  h.done()
}
console.table(results)
process.exit(failures ? 1 : 0)
