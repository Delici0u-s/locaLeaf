// TeX Live packages straight from a CTAN mirror (tlnet/archive/<pkg>.tar.xz), for files the bundle and the
// package server don't have. Archives are cached in the extension's IndexedDB.
import { XzReadableStream } from 'xz-decompress'

/** kpathsea file formats by extension (kpse_file_format_type), for registering fetched files. */
const FORMATS: Record<string, number> = {
  tfm: 3, afm: 4, bib: 6, bst: 7, map: 11, pfb: 32, pfa: 32, vf: 33, ttf: 36, ttc: 36, enc: 44, otf: 47, lua: 51,
}
const TEX = 26 // sty, cls, def, cfg, clo, fd, tex, ldf, … (everything \input finds)

export function kpseFormat(name: string): number {
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  return FORMATS[ext] ?? TEX
}

export interface TarEntry { path: string; bytes: Uint8Array }

/** Regular files of a tar archive (ustar, GNU long names, pax path records). */
export function readTar(tar: Uint8Array): TarEntry[] {
  const out: TarEntry[] = []
  const dec = new TextDecoder()
  const str = (o: number, n: number) => { const s = dec.decode(tar.subarray(o, o + n)); const z = s.indexOf('\0'); return z < 0 ? s : s.slice(0, z) }
  let pos = 0
  let longName: string | null = null
  while (pos + 512 <= tar.length) {
    if (tar[pos] === 0) break // end-of-archive blocks
    const size = parseInt(str(pos + 124, 12).trim() || '0', 8)
    const type = String.fromCharCode(tar[pos + 156] || 48)
    const prefix = str(pos + 345, 155)
    const data = tar.subarray(pos + 512, pos + 512 + size)
    let name = longName ?? (prefix ? `${prefix}/${str(pos, 100)}` : str(pos, 100))
    longName = null
    if (type === 'L') longName = dec.decode(data).replace(/\0.*$/s, '')
    else if (type === 'x') {
      const m = dec.decode(data).match(/\d+ path=([^\n]*)\n/)
      if (m) longName = m[1]
    } else if (type === '0' || type === '\0' || type === '7') out.push({ path: name, bytes: data.slice() })
    pos += 512 + Math.ceil(size / 512) * 512
    name = ''
  }
  return out
}

/** Decompresses, giving up past maxBytes of output (an archive can unpack to far more than it downloads). */
export async function unxz(bytes: Uint8Array, maxBytes = Infinity): Promise<Uint8Array | null> {
  const stream = new XzReadableStream(new Blob([bytes as BlobPart]).stream())
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > maxBytes) { await reader.cancel().catch(() => undefined); return null }
    chunks.push(value)
  }
  const out = new Uint8Array(size)
  let o = 0
  for (const c of chunks) { out.set(c, o); o += c.length }
  return out
}

/** sha512 as hex, as texlive.tlpdb lists it for each package archive ("containerchecksum"). */
export async function sha512Hex(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-512', bytes as BufferSource))
  return [...d].map(b => b.toString(16).padStart(2, '0')).join('')
}

/** Runtime files of a TeX Live package (archive paths are relative to texmf-dist), downloaded once and cached. */
export interface DownloadLimits {
  maxBytes: number
  /** Unpacked size limit. */
  maxUnpackedBytes: number
  /** The archive's sha512 from TeX Live's package list: anything else (or no checksum known) isn't used. */
  sha512: string | undefined
  onRejected: (why: string) => void
  timeoutMs: number
  onTooLarge: (bytes: number) => void
  /** Called as the archive streams in (bytes so far, total or 0 if unknown). */
  onProgress: (loaded: number, total: number) => void
}

/** Reads a response body, reporting progress about every 2% (or every chunk when the size is unknown); null once it
 *  passes maxBytes (a server needn't say the size up front). */
async function readWithProgress(res: Response, onProgress: (loaded: number, total: number) => void, maxBytes: number): Promise<ArrayBuffer | null> {
  const total = Number(res.headers.get('Content-Length') ?? 0)
  if (!res.body) { const b = await res.arrayBuffer(); return b.byteLength > maxBytes ? null : b }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let loaded = 0
  let reported = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    loaded += value.length
    if (loaded > maxBytes) { await reader.cancel().catch(() => undefined); return null }
    chunks.push(value)
    if (!total || loaded - reported >= total / 50) { reported = loaded; onProgress(loaded, total) }
  }
  const out = new Uint8Array(loaded)
  let o = 0
  for (const c of chunks) { out.set(c, o); o += c.length }
  return out.buffer
}

export async function packageFiles(mirror: string, pkg: string, cache: (key: string, load: () => Promise<ArrayBuffer | null>) => Promise<ArrayBuffer | null>, limits: DownloadLimits): Promise<TarEntry[]> {
  const url = `${mirror.replace(/\/$/, '')}/systems/texlive/tlnet/archive/${encodeURIComponent(pkg)}.tar.xz`
  // The mirror isn't trusted with code: only an archive whose checksum TeX Live's package list has is used
  if (!limits.sha512) { limits.onRejected('TeX Live\'s package list has no checksum for it'); return [] }
  const xz = await cache(`ctan:${url}`, async () => {
    const res = await fetch(url, { signal: AbortSignal.timeout(limits.timeoutMs) })
    if (!res.ok) return null
    const size = Number(res.headers.get('Content-Length') ?? 0)
    if (size > limits.maxBytes) {
      limits.onTooLarge(size)
      await res.body?.cancel()
      return null
    }
    const body = await readWithProgress(res, limits.onProgress, limits.maxBytes)
    if (!body) { limits.onTooLarge(limits.maxBytes + 1); return null }
    // checked before it's cached: a wrong archive never reaches IndexedDB
    if ((await sha512Hex(body)) !== limits.sha512) { limits.onRejected('its checksum differs from TeX Live\'s package list (changed on the mirror since this LocaLeaf release)'); return null }
    return body
  })
  if (!xz) return []
  // checked again when it comes from the cache (an entry saved by an older version wasn't checked)
  if ((await sha512Hex(xz)) !== limits.sha512) { limits.onRejected('its cached copy differs from TeX Live\'s package list'); return [] }
  const tar = await unxz(new Uint8Array(xz), limits.maxUnpackedBytes)
  if (!tar) { limits.onRejected(`it unpacks to more than ${(limits.maxUnpackedBytes / 1048576).toFixed(0)} MB`); return [] }
  return readTar(tar).filter(e => !e.path.startsWith('tlpkg/'))
}
