/**
 * Meet's live captions as transcript lines. Embedded in the capture script
 * (capture.ts transpiles this file and prepends it to main.js), so it must stay
 * self-contained: no imports, nothing but plain functions over plain data.
 *
 * Meet shows a few caption blocks, one per speaker turn, each growing (and its last
 * words revised) while the person speaks; old blocks scroll away. The page side stamps
 * each block element with an id, so a block is followed while it changes. A block's
 * text is sent once it has stopped changing for `settleMs`, or when it leaves the page;
 * if it grows again afterwards (the person went on), only what is new is sent.
 */

export type CaptionBlock = { id: string; speaker: string; text: string }
export type Line = { user: string; text: string; at: number }

type Followed = { speaker: string; text: string; sent: string; changedAt: number; startedAt: number }
export type Tracker = { settleMs: number; blocks: Map<string, Followed> }

export function createTracker(settleMs = 3000): Tracker {
  return { settleMs, blocks: new Map() }
}

const squash = (s: string) => s.replace(/\s+/g, ' ').trim()

/**
 * What of `text` wasn't sent yet, given `sent`: the part after it when it grew; the part
 * after their overlap when Meet dropped the start of a long block; nothing when it only
 * shrank; else (words revised) the part after what they share, from a word boundary.
 */
export function unsent(sent: string, text: string): string {
  if (!sent) return text
  if (text.startsWith(sent)) return text.slice(sent.length)
  if (sent.includes(text)) return ''
  for (let k = Math.min(sent.length, text.length); k >= 15; k--) {
    if (sent.endsWith(text.slice(0, k))) return text.slice(k)
  }
  let i = 0
  while (i < sent.length && i < text.length && sent[i] === text[i]) i++
  const cut = text.lastIndexOf(' ', i)
  return text.slice(cut < 0 ? 0 : cut + 1)
}

function flush(f: Followed, out: Line[]): void {
  const part = squash(unsent(f.sent, f.text))
  f.sent = f.text
  if (part) out.push({ user: f.speaker || 'Unknown', text: part, at: f.startedAt })
}

/** The blocks on the page now; the lines ready to send. */
export function observe(t: Tracker, blocks: CaptionBlock[], now: number): Line[] {
  const out: Line[] = []
  const seen = new Set<string>()
  for (const b of blocks) {
    const text = squash(b.text)
    if (!b.id || !text) continue
    seen.add(b.id)
    const f = t.blocks.get(b.id)
    if (!f) {
      t.blocks.set(b.id, { speaker: squash(b.speaker), text, sent: '', changedAt: now, startedAt: now })
      continue
    }
    if (f.text !== text) {
      // Grown again after it was sent: the new part starts now.
      if (f.text === f.sent) f.startedAt = now
      f.text = text
      f.changedAt = now
    }
    if (b.speaker && !f.speaker) f.speaker = squash(b.speaker)
  }
  for (const [id, f] of t.blocks) {
    if (!seen.has(id)) {
      flush(f, out)
      t.blocks.delete(id)
    } else if (f.text !== f.sent && now - f.changedAt >= t.settleMs) {
      flush(f, out)
    }
  }
  return out.sort((a, b) => a.at - b.at)
}

/** Everything not sent yet (the meeting ended). */
export function flushAll(t: Tracker): Line[] {
  const out: Line[] = []
  for (const f of t.blocks.values()) flush(f, out)
  t.blocks.clear()
  return out.sort((a, b) => a.at - b.at)
}

/** What was sent of each block still followed: kept in the page, for a run that takes it over. */
export type SentState = Record<string, { speaker: string; sent: string }>

export function sentState(t: Tracker): SentState {
  const out: SentState = {}
  for (const [id, f] of t.blocks) if (f.sent) out[id] = { speaker: f.speaker, sent: f.sent }
  return out
}

/**
 * Take over from an earlier run on the same page: its blocks count as sent up to where
 * it got, so only what came after (or was said while no run read the page) is sent.
 */
export function seed(t: Tracker, s: SentState, now: number): void {
  for (const [id, b] of Object.entries(s)) {
    const sent = squash(b.sent)
    if (sent) t.blocks.set(id, { speaker: squash(b.speaker), text: sent, sent, changedAt: now, startedAt: now })
  }
}
