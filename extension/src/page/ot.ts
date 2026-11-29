// Pure document helpers for the mirror (unit-tested in test/unit).

/** ShareJS text op components as sent by Overleaf: insert, delete, comment (no text change). */
export type TextOpComponent = { p: number; i: string } | { p: number; d: string } | { p: number; c: string; t?: string }

/** Applies a sharejs-text-ot op. Throws if a delete doesn't match the text (the mirror then resyncs). */
export function applyTextOp(text: string, op: TextOpComponent[]): string {
  for (const c of op) {
    if ('i' in c) text = text.slice(0, c.p) + c.i + text.slice(c.p)
    else if ('d' in c) {
      if (text.slice(c.p, c.p + c.d.length) !== c.d) throw new Error(`delete mismatch at ${c.p}`)
      text = text.slice(0, c.p) + text.slice(c.p + c.d.length)
    }
  }
  return text
}

/** Overleaf sends sharejs doc lines as "binary strings" (UTF-8 bytes in UTF-16 code units). */
export function decodeLine(line: string): string {
  const bytes = new Uint8Array(line.length)
  for (let i = 0; i < line.length; i++) bytes[i] = line.charCodeAt(i)
  return new TextDecoder().decode(bytes)
}

/** history-ot docs arrive as raw StringFileData; tracked deletions aren't part of what gets compiled. */
export function historyOtText(raw: { content: string; trackedChanges?: { range: { pos: number; length: number }; tracking: { type: string } }[] }): string {
  const deletes = (raw.trackedChanges ?? []).filter(t => t.tracking?.type === 'delete').map(t => t.range).sort((a, b) => b.pos - a.pos)
  let text = raw.content
  for (const r of deletes) text = text.slice(0, r.pos) + text.slice(r.pos + r.length)
  return text
}

/** history-ot edits (overleaf-editor-core EditOperation, raw): a text operation is a list of retain (n > 0 or
 *  {r}), insert (string or {i}) and remove (n < 0); comment operations don't change the text. Applies them to a
 *  doc without tracked changes. Returns null when they involve tracked changes or anything unknown (then the doc
 *  is fetched again instead); throws when they don't fit the text. */
export function applyHistoryOt(text: string, ops: unknown[]): string | null {
  for (const op of ops) {
    if (!op || typeof op !== 'object') return null
    if (!('textOperation' in op)) {
      if ('commentId' in op || 'deleteComment' in op || 'noOp' in op) continue // comments, no-ops: no text change
      return null
    }
    const parts = (op as { textOperation: unknown }).textOperation
    if (!Array.isArray(parts)) return null
    let out = ''
    let pos = 0
    for (const p of parts) {
      if (typeof p === 'number' && p > 0) { out += text.slice(pos, pos + p); pos += p }
      else if (typeof p === 'number' && p < 0) pos -= p
      else if (typeof p === 'string') out += p
      else if (p && typeof p === 'object' && !('tracking' in p) && typeof (p as any).i === 'string') out += (p as any).i
      else if (p && typeof p === 'object' && !('tracking' in p) && typeof (p as any).r === 'number' && (p as any).r > 0) { out += text.slice(pos, pos + (p as any).r); pos += (p as any).r }
      else return null
      if (pos > text.length) throw new Error(`history-ot operation longer than the text (${pos} > ${text.length})`)
    }
    if (pos !== text.length) throw new Error(`history-ot operation covers ${pos} of ${text.length} characters`)
    text = out
  }
  return text
}
