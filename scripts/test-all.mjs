// Runs the test suites listed in config/test.json "suites".
//   node scripts/test-all.mjs         (npm run test:all)   "prepare" in order, then the "lanes" side by side
//   node scripts/test-all.mjs quick   (npm run test:quick) "quick" in order
// A lane stops at its first failing suite (like &&); the other lanes go on. Output is passed through line by line
// (each suite prefixes its own lines). Ends with how long each suite took and exits non-zero if any failed.
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { ROOT, readJson } from './lib.mjs'

const suites = readJson('config/test.json').suites
const mode = process.argv[2] ?? 'all'
if (!['all', 'quick'].includes(mode)) { console.error('usage: node scripts/test-all.mjs [quick]'); process.exit(2) }

const times = []
function run(script) {
  const t0 = Date.now()
  return new Promise(resolve => {
    const child = spawn('npm', ['run', '-s', script], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on('line', line => process.stdout.write(line + '\n'))
    }
    child.on('close', code => {
      times.push({ suite: script, result: code === 0 ? 'ok' : `FAIL (${code})`, seconds: Math.round((Date.now() - t0) / 1000) })
      resolve(code === 0)
    })
  })
}

/** Runs the scripts in order; stops at the first failure. */
async function inOrder(scripts) {
  for (const s of scripts) if (!(await run(s))) return false
  return true
}

const t0 = Date.now()
let ok
if (mode === 'quick') ok = await inOrder(suites.quick)
else ok = (await inOrder(suites.prepare)) && (await Promise.all(suites.lanes.map(inOrder))).every(Boolean)

console.log()
console.table(times)
console.log(`${ok ? 'all passed' : 'FAILED'} in ${((Date.now() - t0) / 60000).toFixed(1)} min`)
process.exit(ok ? 0 : 1)
