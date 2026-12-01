// The .xz decoder (extension/src/engine/xz.ts) against the xz tool: whatever xz compresses, with any settings TeX
// Live or xz could use, must come back byte for byte; so must the real CTAN archives in the test cache.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { XzError, unxzSync } from '../../extension/src/engine/xz'

const xz = (data: Uint8Array, args: string[]) => new Uint8Array(execFileSync('xz', ['-c', '--format=xz', ...args], { input: data, maxBuffer: 1 << 30 }))
const same = (a: Uint8Array | null, b: Uint8Array) => assert.ok(a && a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0, `got ${a?.length} bytes, want ${b.length}`)

/** Deterministic test data: text-like, repetitive, random and mixed. */
function data(kind: string, size: number): Uint8Array {
  let seed = 12345
  const rnd = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32
  const out = new Uint8Array(size)
  const words = ['\\begin{document}', '\\section{', 'the ', 'heat ', 'equation ', '\\end{', '}\n', '$x^2$ ', 'Überblick ', '∑ ']
  const enc = new TextEncoder()
  let i = 0
  while (i < size) {
    if (kind === 'random' || (kind === 'mixed' && rnd() < 0.3)) out[i++] = Math.floor(rnd() * 256)
    else if (kind === 'zeros') out[i++] = 0
    else for (const b of enc.encode(words[Math.floor(rnd() * words.length)])) { if (i < size) out[i++] = b }
  }
  return out
}

test('round trip through xz with presets, checks and block sizes', () => {
  const cases: [string, number, string[]][] = [
    ['text', 0, []], ['text', 1, []], ['text', 200_000, ['-0']], ['text', 200_000, ['-6']], ['text', 300_000, ['-9e']],
    ['random', 100_000, []], ['zeros', 500_000, []], ['mixed', 400_000, ['-3']],
    ['text', 300_000, ['--check=none']], ['text', 300_000, ['--check=crc32']], ['text', 300_000, ['--check=sha256']],
    ['mixed', 600_000, ['--block-size=100000']], // several blocks
    ['text', 3_000_000, ['-6']], // several LZMA2 chunks (2 MiB of output each at most)
    ['mixed', 200_000, ['--lzma2=preset=6,lc=0,lp=0,pb=0']], ['mixed', 200_000, ['--lzma2=preset=6,lc=4,lp=0,pb=4']],
    ['mixed', 200_000, ['--lzma2=preset=6,lc=1,lp=3,pb=2']], ['text', 200_000, ['--lzma2=preset=1,nice=273,mf=bt4']],
  ]
  for (const [kind, size, args] of cases) {
    const raw = data(kind, size)
    same(unxzSync(xz(raw, args)), raw)
  }
})

test('stops at the size limit', () => {
  const raw = data('zeros', 1_000_000)
  assert.equal(unxzSync(xz(raw, []), 999_999), null)
  same(unxzSync(xz(raw, []), 1_000_000), raw)
})

test('refuses what it can\'t read', () => {
  assert.throws(() => unxzSync(new TextEncoder().encode('not xz at all')), XzError)
  const packed = xz(data('text', 50_000), [])
  assert.throws(() => unxzSync(packed.subarray(0, packed.length / 2)), XzError)
  assert.throws(() => unxzSync(xz(data('text', 10_000), ['--x86', '--lzma2'])), XzError) // BCJ filter: not used by TeX Live
})

test('the CTAN archives in the test cache unpack like xz does', () => {
  const dir = join(process.cwd(), 'test/.cache/ctan')
  const files = existsSync(dir) ? readdirSync(dir) : []
  let n = 0
  for (const f of files) {
    const bytes = new Uint8Array(readFileSync(join(dir, f)))
    if (bytes[0] !== 0xfd || bytes[1] !== 0x37) continue // not an .xz archive
    same(unxzSync(bytes), new Uint8Array(execFileSync('xz', ['-dc'], { input: bytes, maxBuffer: 1 << 30 })))
    n++
  }
  if (!n) console.log('no CTAN archives in test/.cache/ctan (run the engine tests once to fill it)')
})
