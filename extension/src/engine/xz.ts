// .xz decompression (LZMA2) in plain TypeScript, for TeX Live package archives from CTAN (tlnet/archive/*.tar.xz).
// Written for LocaLeaf from the published formats: the .xz file format (tukaani.org/xz/xz-file-format.txt) and
// LZMA/LZMA2 as specified by the LZMA SDK (7-zip.org/sdk.html) and decoded by xz-embedded. Only what TeX Live's
// archives use: one stream of blocks with the LZMA2 filter (no BCJ or delta filters). Checks (CRC32/CRC64/SHA-256)
// are skipped, not verified: the archive as a whole is checked against TeX Live's sha512 before it's unpacked.

export class XzError extends Error {}

const MAGIC = [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]
/** Size of a block's check by check type (stream flags, low 4 bits). */
const CHECK_SIZE = [0, 4, 4, 4, 8, 8, 8, 16, 16, 16, 32, 32, 32, 64, 64, 64]
const FILTER_LZMA2 = 0x21

/** Decompresses a whole .xz file. Null once the output would pass maxBytes. */
export function unxzSync(input: Uint8Array, maxBytes = Infinity): Uint8Array | null {
  if (input.length < 12 || MAGIC.some((b, i) => input[i] !== b)) throw new XzError('not an .xz file')
  const checkSize = CHECK_SIZE[input[7] & 0x0f]
  const out = new Output(Math.min(maxBytes, Math.max(1 << 16, input.length * 4)), maxBytes)
  let pos = 12 // stream header: magic, flags, CRC32
  for (;;) {
    if (pos >= input.length) throw new XzError('truncated')
    if (input[pos] === 0x00) break // the index: every block is done
    const blockStart = pos
    const headerSize = (input[pos] + 1) * 4
    const flags = input[pos + 1]
    if ((flags & 0x03) !== 0) throw new XzError('unsupported filter chain (only LZMA2 alone)')
    let p = pos + 2
    if (flags & 0x40) p = skipVarint(input, p) // compressed size
    if (flags & 0x80) p = skipVarint(input, p) // uncompressed size
    const [filter, afterId] = readVarint(input, p)
    const [propsSize, afterSize] = readVarint(input, afterId)
    if (filter !== FILTER_LZMA2 || propsSize !== 1) throw new XzError(`unsupported filter ${filter}`)
    if ((input[afterSize] & 0x3f) > 40) throw new XzError('bad LZMA2 dictionary size')
    pos = blockStart + headerSize
    if (!lzma2(input, pos, out, p => { pos = p })) return null
    while ((pos - blockStart) % 4 !== 0) pos++ // block padding
    pos += checkSize
  }
  return out.result()
}

function readVarint(b: Uint8Array, p: number): [number, number] {
  let v = 0
  for (let i = 0; i < 9; i++) {
    const byte = b[p++]
    if (byte === undefined) throw new XzError('truncated')
    v += (byte & 0x7f) * 2 ** (7 * i)
    if (!(byte & 0x80)) return [v, p]
  }
  throw new XzError('bad number')
}
const skipVarint = (b: Uint8Array, p: number) => readVarint(b, p)[1]

/** The decompressed bytes, which are also LZMA's dictionary (matches copy from earlier output). */
class Output {
  buf: Uint8Array
  pos = 0
  constructor(initial: number, private max: number) {
    this.buf = new Uint8Array(initial)
  }
  /** Room for n more bytes; false past the limit. */
  reserve(n: number): boolean {
    const need = this.pos + n
    if (need > this.max) return false
    if (need > this.buf.length) {
      const next = new Uint8Array(Math.min(this.max, Math.max(need, this.buf.length * 2)))
      next.set(this.buf.subarray(0, this.pos))
      this.buf = next
    }
    return true
  }
  result() { return this.buf.slice(0, this.pos) }
}

// ---- LZMA2: chunks of LZMA data or stored bytes, sharing one dictionary ----

function lzma2(input: Uint8Array, start: number, out: Output, done: (pos: number) => void): boolean {
  let p = start
  let lzma: Lzma | null = null
  let dictStart = out.pos
  let needDictReset = true
  let needProps = true
  for (;;) {
    const control = input[p++]
    if (control === undefined) throw new XzError('truncated')
    if (control === 0x00) { done(p); return true }
    if (control === 0x01 || control === 0x02) {
      // stored chunk (0x01 also resets the dictionary)
      if (control === 0x01) { dictStart = out.pos; needDictReset = false } else if (needDictReset) throw new XzError('missing dictionary reset')
      const size = ((input[p] << 8) | input[p + 1]) + 1
      p += 2
      if (p + size > input.length) throw new XzError('truncated')
      if (!out.reserve(size)) return false
      out.buf.set(input.subarray(p, p + size), out.pos)
      out.pos += size
      p += size
      continue
    }
    if (control < 0x80) throw new XzError('bad LZMA2 chunk')
    const unpacked = ((control & 0x1f) << 16) + (input[p] << 8) + input[p + 1] + 1
    const packed = ((input[p + 2] << 8) | input[p + 3]) + 1
    p += 4
    const reset = (control >> 5) & 0x03 // 0 none, 1 state, 2 state + props, 3 state + props + dictionary
    if (reset === 3) { dictStart = out.pos; needDictReset = false } else if (needDictReset) throw new XzError('missing dictionary reset')
    if (reset >= 2) {
      lzma = new Lzma(input[p++])
      needProps = false
    } else if (needProps || !lzma) throw new XzError('missing LZMA properties')
    if (reset >= 1) lzma.resetState()
    if (p + packed > input.length) throw new XzError('truncated')
    if (!out.reserve(unpacked)) return false
    lzma.decodeChunk(input, p, out, out.pos + unpacked, dictStart)
    p += packed
  }
}

// ---- LZMA ----

const PROB_INIT = 1024
const STATES = 12
const POS_STATES_MAX = 16
const LEN_LOW = 8, LEN_MID = 8, LEN_HIGH = 256
const DIST_STATES = 4, DIST_SLOTS = 64
const END_POS_MODEL = 14, FULL_DISTANCES = 128, ALIGN_BITS = 4
const MATCH_MIN = 2

class LenDecoder {
  choice = new Uint16Array(2)
  low = new Uint16Array(POS_STATES_MAX * LEN_LOW)
  mid = new Uint16Array(POS_STATES_MAX * LEN_MID)
  high = new Uint16Array(LEN_HIGH)
  reset() { for (const a of [this.choice, this.low, this.mid, this.high]) a.fill(PROB_INIT) }
  /** Match length minus MATCH_MIN. */
  decode(rc: RangeDecoder, posState: number): number {
    if (!rc.bit(this.choice, 0)) return rc.tree(this.low, posState * LEN_LOW, 3)
    if (!rc.bit(this.choice, 1)) return LEN_LOW + rc.tree(this.mid, posState * LEN_MID, 3)
    return LEN_LOW + LEN_MID + rc.tree(this.high, 0, 8)
  }
}

class RangeDecoder {
  range = 0
  code = 0
  constructor(public input: Uint8Array, public p: number) {
    if (input[p] !== 0) throw new XzError('bad LZMA chunk start')
    this.range = 0xffffffff
    this.code = ((input[p + 1] << 24) | (input[p + 2] << 16) | (input[p + 3] << 8) | input[p + 4]) >>> 0
    this.p = p + 5
  }
  private normalize() {
    if (this.range < 0x01000000) {
      this.range = (this.range << 8) >>> 0
      this.code = ((this.code << 8) | this.input[this.p++]) >>> 0
    }
  }
  /** One bit with an adaptive probability (11 bits, adapting by 1/32). */
  bit(probs: Uint16Array, i: number): number {
    const prob = probs[i]
    const bound = (this.range >>> 11) * prob
    let bit
    if (this.code < bound) {
      this.range = bound
      probs[i] = prob + ((2048 - prob) >>> 5)
      bit = 0
    } else {
      this.range -= bound
      this.code -= bound
      probs[i] = prob - (prob >>> 5)
      bit = 1
    }
    this.normalize()
    return bit
  }
  /** A bits-long number, most significant bit first, through a binary tree of probabilities at base. */
  tree(probs: Uint16Array, base: number, bits: number): number {
    let m = 1
    for (let i = 0; i < bits; i++) m = (m << 1) | this.bit(probs, base + m)
    return m - (1 << bits)
  }
  /** Same, least significant bit first. */
  reverseTree(probs: Uint16Array, base: number, bits: number): number {
    let m = 1, sym = 0
    for (let i = 0; i < bits; i++) {
      const b = this.bit(probs, base + m)
      m = (m << 1) | b
      sym |= b << i
    }
    return sym
  }
  /** Bits with probability 1/2 each. */
  direct(bits: number): number {
    let v = 0
    for (let i = 0; i < bits; i++) {
      this.range >>>= 1
      let b = 0
      if (this.code >= this.range) { this.code -= this.range; b = 1 }
      v = ((v << 1) | b) >>> 0
      this.normalize()
    }
    return v
  }
}

class Lzma {
  lc: number; lp: number; pb: number
  literal: Uint16Array
  isMatch = new Uint16Array(STATES * POS_STATES_MAX)
  isRep = new Uint16Array(STATES)
  isRepG0 = new Uint16Array(STATES)
  isRepG1 = new Uint16Array(STATES)
  isRepG2 = new Uint16Array(STATES)
  isRep0Long = new Uint16Array(STATES * POS_STATES_MAX)
  distSlot = new Uint16Array(DIST_STATES * DIST_SLOTS)
  distSpecial = new Uint16Array(FULL_DISTANCES - END_POS_MODEL)
  align = new Uint16Array(1 << ALIGN_BITS)
  len = new LenDecoder()
  repLen = new LenDecoder()
  state = 0
  rep0 = 0; rep1 = 0; rep2 = 0; rep3 = 0

  constructor(props: number) {
    if (props >= 9 * 5 * 5) throw new XzError('bad LZMA properties')
    this.lc = props % 9
    this.lp = Math.floor(props / 9) % 5
    this.pb = Math.floor(props / 45)
    if (this.lc + this.lp > 4) throw new XzError('bad LZMA2 properties (lc + lp > 4)')
    this.literal = new Uint16Array(0x300 << (this.lc + this.lp))
  }

  resetState() {
    for (const a of [this.literal, this.isMatch, this.isRep, this.isRepG0, this.isRepG1, this.isRepG2, this.isRep0Long, this.distSlot, this.distSpecial, this.align]) a.fill(PROB_INIT)
    this.len.reset()
    this.repLen.reset()
    this.state = 0
    this.rep0 = this.rep1 = this.rep2 = this.rep3 = 0
  }

  /** Decodes until the output reaches end (one LZMA2 chunk); positions count from the last dictionary reset. */
  decodeChunk(input: Uint8Array, p: number, out: Output, end: number, dictStart: number) {
    const rc = new RangeDecoder(input, p)
    const buf = out.buf
    const pbMask = (1 << this.pb) - 1
    const lpMask = (1 << this.lp) - 1
    let pos = out.pos
    while (pos < end) {
      const rel = pos - dictStart
      const posState = rel & pbMask
      const s = this.state
      if (!rc.bit(this.isMatch, s * POS_STATES_MAX + posState)) {
        // literal
        const prev = pos > dictStart ? buf[pos - 1] : 0
        const base = 0x300 * (((rel & lpMask) << this.lc) + (prev >> (8 - this.lc)))
        let sym = 1
        if (s >= 7) {
          // after a match: the byte at rep0 steers the first bits
          let matchByte = buf[pos - this.rep0 - 1]
          while (sym < 0x100) {
            const matchBit = (matchByte >> 7) & 1
            matchByte <<= 1
            const b = rc.bit(this.literal, base + ((1 + matchBit) << 8) + sym)
            sym = (sym << 1) | b
            if (matchBit !== b) break
          }
        }
        while (sym < 0x100) sym = (sym << 1) | rc.bit(this.literal, base + sym)
        buf[pos++] = sym & 0xff
        this.state = s < 4 ? 0 : s < 10 ? s - 3 : s - 6
        continue
      }
      let len: number
      if (!rc.bit(this.isRep, s)) {
        // match with a new distance
        len = this.len.decode(rc, posState)
        this.rep3 = this.rep2; this.rep2 = this.rep1; this.rep1 = this.rep0
        this.rep0 = this.distance(rc, len)
        this.state = s < 7 ? 7 : 10
      } else {
        if (!rc.bit(this.isRepG0, s)) {
          if (!rc.bit(this.isRep0Long, s * POS_STATES_MAX + posState)) {
            // short rep: one byte at rep0
            this.state = s < 7 ? 9 : 11
            if (this.rep0 >= rel) throw new XzError('distance beyond the dictionary')
            buf[pos] = buf[pos - this.rep0 - 1]
            pos++
            continue
          }
        } else {
          let dist
          if (!rc.bit(this.isRepG1, s)) dist = this.rep1
          else {
            if (!rc.bit(this.isRepG2, s)) dist = this.rep2
            else { dist = this.rep3; this.rep3 = this.rep2 }
            this.rep2 = this.rep1
          }
          this.rep1 = this.rep0
          this.rep0 = dist
        }
        len = this.repLen.decode(rc, posState)
        this.state = s < 7 ? 8 : 11
      }
      len += MATCH_MIN
      if (this.rep0 >= rel) throw new XzError('distance beyond the dictionary')
      if (pos + len > end) throw new XzError('match past the end of the chunk')
      const from = pos - this.rep0 - 1
      for (let i = 0; i < len; i++) buf[pos + i] = buf[from + i] // may overlap: byte by byte
      pos += len
    }
    out.pos = pos
  }

  /** The distance of a new match (the value of rep0: distance - 1). */
  private distance(rc: RangeDecoder, lenIndex: number): number {
    const slot = rc.tree(this.distSlot, Math.min(lenIndex, DIST_STATES - 1) * DIST_SLOTS, 6)
    if (slot < 4) return slot
    const bits = (slot >> 1) - 1
    // up to 32 bits: multiplication, as shifts in JavaScript would overflow to negative numbers
    let dist = (2 | (slot & 1)) * 2 ** bits
    if (slot < END_POS_MODEL) {
      dist += rc.reverseTree(this.distSpecial, dist - slot - 1, bits)
    } else {
      dist += rc.direct(bits - ALIGN_BITS) * 2 ** ALIGN_BITS
      dist += rc.reverseTree(this.align, 0, ALIGN_BITS)
    }
    return dist
  }
}
