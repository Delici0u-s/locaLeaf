// The checks that keep names, servers and downloads from pages or other sites from reaching what they shouldn't
// (docs: the security review findings H1, H3, M1, L2, L4).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { engineProjectId, isSafeEngineProjectId, isSafeName, isSafePath, isSafeProjectId, isSecureUrl } from '../../extension/src/shared/safe-path'
import { packageFiles } from '../../extension/src/engine/ctan'
import { DEFAULT_SETTINGS, mergeSettings } from '../../extension/src/shared/settings'

test('project-relative paths: plain names only', () => {
  for (const ok of ['main.tex', 'chapters/intro.tex', 'kapitel-ä/einführung.tex', 'a b/c.tex', '.latexmkrc']) assert.ok(isSafePath(ok), ok)
  for (const bad of ['../victim/secret.tex', 'a/../../b', '/etc/passwd', 'a//b', 'a/', '', '.', 'a/./b', 'a\\b', 'a\u0000b', 'x\ny', 42, null]) assert.ok(!isSafePath(bad), JSON.stringify(bad))
  assert.ok(!isSafeName('..') && !isSafeName('a/b') && isSafeName('..a'))
})

test('project ids and engine keys are one plain segment', () => {
  assert.ok(isSafeProjectId('5f0c1a2b3c4d5e6f7a8b9c0d'))
  for (const bad of ['..', '../olr/victim', 'a/b', '', 'x'.repeat(65), 'a.b']) assert.ok(!isSafeProjectId(bad), bad)
  assert.ok(!isSafeEngineProjectId('../x'))
})

test('the engine key separates sites', async () => {
  const a = await engineProjectId('https://www.overleaf.com', 'p1')
  const b = await engineProjectId('https://overleaf.example.org', 'p1')
  assert.notEqual(a, b)
  assert.ok(isSafeEngineProjectId(a) && isSafeEngineProjectId(b))
  assert.equal(a, await engineProjectId('https://www.overleaf.com', 'p1'))
})

test('servers: https, or http on this computer only', () => {
  for (const ok of ['https://texlive2026.texlyre.org', 'http://localhost:8090', 'http://127.0.0.1/x', 'http://[::1]:1']) assert.ok(isSecureUrl(ok), ok)
  for (const bad of ['http://evil.example', 'http://192.168.1.5', 'ftp://x', 'javascript:alert(1)', '', 'not a url']) assert.ok(!isSecureUrl(bad), bad)
})

test('stored settings never use a plain-http package server or mirror', () => {
  const s = mergeSettings({ remoteEndpoint: 'http://evil.example', ctanMirror: 'http://evil.example/ctan' })
  assert.equal(s.remoteEndpoint, DEFAULT_SETTINGS.remoteEndpoint)
  assert.equal(s.ctanMirror, DEFAULT_SETTINGS.ctanMirror)
  assert.equal(mergeSettings({ remoteEndpoint: '' }).remoteEndpoint, '')
  assert.equal(mergeSettings({ remoteEndpoint: 'https://mine.example' }).remoteEndpoint, 'https://mine.example')
})

// a .tar.xz with one file, made with the xz tool
function archive(content: string): Uint8Array {
  const enc = new TextEncoder()
  const h = new Uint8Array(512)
  h.set(enc.encode('tex/latex/demo/demo.sty'), 0)
  const data = enc.encode(content)
  h.set(enc.encode(data.length.toString(8).padStart(11, '0') + '\0'), 124)
  h[156] = '0'.charCodeAt(0)
  h.set(enc.encode('ustar\0'), 257)
  const tar = new Uint8Array(512 + Math.ceil(data.length / 512) * 512 + 1024)
  tar.set(h)
  tar.set(data, 512)
  return new Uint8Array(execFileSync('xz', ['-c', '--format=xz', '--check=crc32'], { input: tar }))
}
const sha512 = (b: Uint8Array) => createHash('sha512').update(b).digest('hex')

async function fetchPackage(xz: Uint8Array, sum: string | undefined, maxUnpackedBytes = 1 << 20) {
  const rejected: string[] = []
  const entries = await packageFiles('https://mirror.example', 'demo', async () => xz.slice().buffer, {
    maxBytes: 1 << 20, maxUnpackedBytes, sha512: sum, timeoutMs: 1000,
    onTooLarge: () => rejected.push('too large'), onRejected: why => rejected.push(why), onProgress: () => undefined,
  })
  return { entries, rejected }
}

test('a CTAN archive is used only with the checksum from TeX Live\'s package list', async () => {
  const xz = archive('\\ProvidesPackage{demo}')
  const good = await fetchPackage(xz, sha512(xz))
  assert.deepEqual(good.entries.map(e => e.path), ['tex/latex/demo/demo.sty'])
  const tampered = await fetchPackage(archive('\\ProvidesPackage{demo}\\typeout{evil}'), sha512(xz))
  assert.deepEqual(tampered.entries, [])
  assert.match(tampered.rejected.join(), /differs/)
  const unknown = await fetchPackage(xz, undefined)
  assert.deepEqual(unknown.entries, [])
  assert.match(unknown.rejected.join(), /no checksum/)
})

test('a CTAN archive that unpacks past the limit is not used', async () => {
  const xz = archive('x'.repeat(200_000)) // compresses to almost nothing
  const r = await fetchPackage(xz, sha512(xz), 100_000)
  assert.deepEqual(r.entries, [])
  assert.match(r.rejected.join(), /unpacks to more than/)
})

test('the shipped TeX Live index has a checksum for every package it names', async () => {
  const { readFileSync } = await import('node:fs')
  const index = JSON.parse(readFileSync(new URL('../../../config/texlive-files.json', import.meta.url), 'utf8'))
  const tsv = readFileSync(new URL(`../../../config/${index.filesTsv}`, import.meta.url), 'utf8')
  const packages = new Set(tsv.split('\n').filter(Boolean).map(l => l.split('\t')[1]))
  assert.ok(packages.size > 1000, `${packages.size} packages in the file map`)
  const missing = [...packages].filter(p => !/^[0-9a-f]{128}$/.test(index.checksums?.[p] ?? ''))
  assert.deepEqual(missing.slice(0, 10), [], `${missing.length} packages without a sha512`)
})
