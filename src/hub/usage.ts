/**
 * Usage report: the tokens each hub session spent, read from Claude Code's own
 * transcripts, and what they would cost at API prices. It compares the two
 * thread modes of an A/B test (config.ts threadMode): "router" threads (a
 * router plus the workers it delegates to) against "solo" threads (one session
 * that does the work itself).
 *
 * The figures are API-price equivalents. A Claude subscription's usage limits
 * aren't metered in dollars, but they weigh models and tokens much the same
 * way, so the comparison between the arms still holds.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'fs'
import { dirname, join } from 'path'
import { transcriptPath } from './spawn'
import type { SessionRow, Store } from './store'

// ---------------------------------------------------------------- prices

/** USD per million tokens. Cache writes are 1.25x input (5-minute) and 2x (1-hour). */
export type Price = {
  input: number
  output: number
  cacheRead: number
  /** Above this many prompt tokens in one request, the long-prompt rates apply (Claude Haiku 5.5). */
  longOver?: number
  long?: { input: number; output: number; cacheRead: number }
}

const p = (input: number, output: number, cacheRead = input / 10): Price => ({ input, output, cacheRead })

/** By family and version, as in the model id (claude-opus-5-5 → opus 5-5). */
const PRICES: Record<string, Price> = {
  'fable-5-2': p(8, 40, 0.2),
  'fable-5-1': p(10, 50, 0.25),
  'fable-5': p(10, 50, 1),
  'mythos-5-2': p(8, 40, 0.2),
  'mythos-5-1': p(10, 50, 0.25),
  'mythos-5': p(10, 50, 1),
  'opus-5-5': p(4, 20, 0.2),
  'opus-5': p(5, 25),
  'opus-4-8': p(5, 25),
  'opus-4-7': p(5, 25),
  'opus-4-6': p(5, 25),
  'opus-4-5': p(5, 25),
  'opus-4-1': p(15, 75),
  'opus-4': p(15, 75),
  'sonnet-5-5': p(2, 10, 0.1),
  'sonnet-5': p(2, 10),
  'sonnet-4-6': p(3, 15),
  'sonnet-4-5': p(3, 15),
  'sonnet-4': p(3, 15),
  'haiku-5-5': { ...p(0.1, 0.5), longOver: 100_000, long: p(0.5, 2.5) },
  'haiku-4-5': p(1, 5),
}

/** Fast mode (usage.speed "fast") costs twice the standard rates. */
const FAST = 2

/** The price table entry for a model id in any provider's spelling (us.anthropic.claude-opus-5-5-v1:0, claude-opus-5-5@…, claude-opus-5-5[1m]). */
export function priceOf(model: string): Price | undefined {
  const m = /(fable|mythos|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(model.toLowerCase())
  if (!m) return undefined
  return PRICES[m[3] ? `${m[1]}-${m[2]}-${m[3]}` : `${m[1]}-${m[2]}`]
}

/** One request's usage, as Claude Code records it (the Messages API's usage object). */
export type RawUsage = {
  input_tokens?: number
  output_tokens?: number
  cache_creation_input_tokens?: number
  cache_read_input_tokens?: number
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number }
  speed?: string
}

export type Tokens = { input: number; cacheWrite: number; cacheRead: number; output: number }

const n = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) && x > 0 ? x : 0)

export function tokensOf(u: RawUsage): Tokens {
  return { input: n(u.input_tokens), cacheWrite: n(u.cache_creation_input_tokens), cacheRead: n(u.cache_read_input_tokens), output: n(u.output_tokens) }
}

/** What one request costs in USD, or undefined for a model with no price here. */
export function costOf(model: string, u: RawUsage): number | undefined {
  const base = priceOf(model)
  if (!base) return undefined
  const t = tokensOf(u)
  const price = base.long && base.longOver !== undefined && t.input + t.cacheWrite + t.cacheRead > base.longOver ? base.long : base
  const w1h = Math.min(n(u.cache_creation?.ephemeral_1h_input_tokens), t.cacheWrite)
  const w5m = t.cacheWrite - w1h
  const usd = (t.input * price.input + w5m * price.input * 1.25 + w1h * price.input * 2 + t.cacheRead * price.cacheRead + t.output * price.output) / 1e6
  return u.speed === 'fast' ? usd * FAST : usd
}

// ---------------------------------------------------------------- transcripts

/** One model request: Claude Code writes a line per content block, all with the same message id. */
export type Call = { id: string; at: number; model: string; usage: RawUsage }

/**
 * The requests in a transcript file that fall in [since, until). `seen` holds
 * the message ids already counted: the same request appears once per content
 * block, and again in a copy of the transcript under another provider's config
 * dir (providers.ts syncTranscript).
 */
export function readCalls(file: string, since: number, until: number, seen: Set<string>): Call[] {
  let text: string
  try {
    if (statSync(file).mtimeMs < since) return [] // nothing written since the window began
    text = readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const out: Call[] = []
  for (const line of text.split('\n')) {
    if (!line.includes('"usage"')) continue
    let r: { type?: string; timestamp?: string; uuid?: string; message?: { id?: string; model?: string; usage?: RawUsage } }
    try {
      r = JSON.parse(line)
    } catch {
      continue // a line still being written
    }
    const m = r.message
    if (r.type !== 'assistant' || !m?.usage || !m.model || m.model === '<synthetic>') continue
    const at = Date.parse(r.timestamp ?? '')
    if (!Number.isFinite(at) || at < since || at >= until) continue
    const id = m.id ?? r.uuid
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({ id, at, model: m.model, usage: m.usage })
  }
  return out
}

/** A session's transcript and its subagents' (<id>/subagents/*.jsonl), under each config dir that has them. */
export function transcriptFiles(cwd: string, sessionId: string, configDirs: string[]): string[] {
  const out: string[] = []
  for (const dir of configDirs) {
    const main = transcriptPath(cwd, sessionId, dir)
    if (existsSync(main)) out.push(main)
    const subs = join(dirname(main), sessionId, 'subagents')
    try {
      for (const f of readdirSync(subs)) if (f.endsWith('.jsonl')) out.push(join(subs, f))
    } catch {}
  }
  return out
}

// ---------------------------------------------------------------- totals

export type Usage = Tokens & {
  /** Model requests. */
  requests: number
  /** USD at API prices, for the requests whose model has a price. */
  cost: number
  /** Requests whose model has no price here (left out of cost). */
  unpriced: number
  byModel: Record<string, Tokens & { requests: number; cost: number }>
}

export function emptyUsage(): Usage {
  return { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, requests: 0, cost: 0, unpriced: 0, byModel: {} }
}

function addTokens<T extends Tokens>(into: T, t: Tokens): void {
  into.input += t.input
  into.cacheWrite += t.cacheWrite
  into.cacheRead += t.cacheRead
  into.output += t.output
}

export function addCall(into: Usage, c: Call): void {
  const t = tokensOf(c.usage)
  const cost = costOf(c.model, c.usage)
  addTokens(into, t)
  into.requests++
  if (cost === undefined) into.unpriced++
  else into.cost += cost
  const m = (into.byModel[c.model] ??= { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, requests: 0, cost: 0 })
  addTokens(m, t)
  m.requests++
  m.cost += cost ?? 0
}

export function addUsage(into: Usage, u: Usage): void {
  addTokens(into, u)
  into.requests += u.requests
  into.cost += u.cost
  into.unpriced += u.unpriced
  for (const [model, m] of Object.entries(u.byModel)) {
    const to = (into.byModel[model] ??= { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, requests: 0, cost: 0 })
    addTokens(to, m)
    to.requests += m.requests
    to.cost += m.cost
  }
}

/** Every token a prompt was billed for: fresh input, cache writes and cache reads. */
export function promptTokens(u: Tokens): number {
  return u.input + u.cacheWrite + u.cacheRead
}

// ---------------------------------------------------------------- report

/** Which part of the A/B test a session belongs to. Direct sessions are neither. */
export type Part = 'router' | 'worker' | 'solo' | 'direct'

export type Arm = {
  /** Threads whose session made a request in the window. */
  threads: number
  /** Messages people wrote to those threads in the window (the hub forgets them after 7 days, at its next start). */
  messages: number
  /** Routers' share (router arm only): what a solo thread saves. */
  routers: Usage
  workers: Usage
  total: Usage
}

export type WorkspaceUsage = {
  name: string
  /** Its thread mode now (a thread keeps the mode it started with). */
  mode?: 'router' | 'solo'
  router: Arm
  solo: Arm
  direct: Usage
}

export type SessionUsage = { key: string; workspace: string; part: Part; usage: Usage }

export type UsageReport = {
  since: number
  until: number
  /** Whether the window reaches back past the 7 days the hub keeps messages. */
  messagesCut: boolean
  workspaces: WorkspaceUsage[]
  arms: { router: Arm; solo: Arm }
  direct: Usage
  sessions: SessionUsage[]
  /** Models seen with no price here. */
  unpriced: string[]
}

export const MESSAGE_DAYS = 7

function emptyArm(): Arm {
  return { threads: 0, messages: 0, routers: emptyUsage(), workers: emptyUsage(), total: emptyUsage() }
}

function addArm(into: Arm, a: Arm): void {
  into.threads += a.threads
  into.messages += a.messages
  addUsage(into.routers, a.routers)
  addUsage(into.workers, a.workers)
  addUsage(into.total, a.total)
}

export function partOf(row: SessionRow, direct: boolean): Part {
  if (row.role === 'router') return row.solo ? 'solo' : 'router'
  return direct ? 'direct' : 'worker'
}

/** The tokens one session spent in the window, over every Claude Code session it ran as. */
export function sessionUsage(store: Store, row: SessionRow, configDirs: string[], since: number, until: number, seen: Set<string>): Usage {
  const u = emptyUsage()
  const runs = [...store.pastSessions(row.key), { id: row.sessionId, cwd: row.cwd }]
  for (const run of runs) {
    if (!run.id) continue
    for (const f of transcriptFiles(run.cwd, run.id, configDirs)) for (const c of readCalls(f, since, until, seen)) addCall(u, c)
  }
  return u
}

/** People's messages to a thread session in the window: inbox rows with a sender that aren't the hub's own (meta kind). */
function messagesTo(store: Store, key: string, since: number, until: number): number {
  let count = 0
  for (const m of store.messagesFor(key, ['queued', 'delivered', 'interrupted', 'ended', 'failed'])) {
    if (m.createdAt < since || m.createdAt >= until) continue
    if (typeof m.meta.user_id === 'string' && m.meta.user_id && m.meta.kind === undefined) count++
  }
  return count
}

export function buildReport(o: {
  store: Store
  configDirs: string[]
  since: number
  until?: number
  /** Only this workspace. */
  workspace?: string
  /** A workspace's thread mode now, when it still exists. */
  modeOf?: (workspace: string) => 'router' | 'solo' | undefined
}): UsageReport {
  const until = o.until ?? Date.now()
  const seen = new Set<string>()
  const byWs = new Map<string, WorkspaceUsage>()
  const sessions: SessionUsage[] = []
  const unpriced = new Set<string>()
  const ws = (name: string) => {
    let w = byWs.get(name)
    if (!w) byWs.set(name, (w = { name, mode: o.modeOf?.(name), router: emptyArm(), solo: emptyArm(), direct: emptyUsage() }))
    return w
  }

  const rows = o.store.sessions(o.workspace ? { workspace: o.workspace } : undefined)
  for (const row of rows) {
    const part = partOf(row, row.role === 'worker' && !!o.store.worker(row.key)?.direct)
    const usage = sessionUsage(o.store, row, o.configDirs, o.since, until, seen)
    for (const [model, m] of Object.entries(usage.byModel)) if (m.requests && !priceOf(model)) unpriced.add(model)
    const w = ws(row.workspace)
    if (part === 'direct') {
      if (usage.requests) sessions.push({ key: row.key, workspace: row.workspace, part, usage })
      addUsage(w.direct, usage)
      continue
    }
    const arm = part === 'solo' ? w.solo : w.router
    const thread = part !== 'worker'
    if (thread) {
      // A thread counts once it did something in the window, or someone wrote to it.
      const msgs = messagesTo(o.store, row.key, o.since, until)
      arm.messages += msgs
      if (usage.requests || msgs) arm.threads++
    }
    if (!usage.requests) continue
    sessions.push({ key: row.key, workspace: row.workspace, part, usage })
    if (part === 'router') addUsage(arm.routers, usage)
    if (part === 'worker') addUsage(arm.workers, usage)
    addUsage(arm.total, usage)
  }

  const workspaces = [...byWs.values()]
    .filter(w => w.router.total.requests || w.solo.total.requests || w.direct.requests || w.router.threads || w.solo.threads)
    .sort((a, b) => a.name.localeCompare(b.name))
  const arms = { router: emptyArm(), solo: emptyArm() }
  const direct = emptyUsage()
  for (const w of workspaces) {
    addArm(arms.router, w.router)
    addArm(arms.solo, w.solo)
    addUsage(direct, w.direct)
  }
  sessions.sort((a, b) => b.usage.cost - a.usage.cost || a.key.localeCompare(b.key))
  return { since: o.since, until, messagesCut: until - o.since > MESSAGE_DAYS * 86_400_000, workspaces, arms, direct, sessions, unpriced: [...unpriced].sort() }
}

// ---------------------------------------------------------------- text

/** "7d", "24h", "90m", or a date (2026-11-01): the start of the window. */
export function parseSince(s: string, now = Date.now()): number | undefined {
  const rel = /^(\d+(?:\.\d+)?)\s*([mhdw])$/i.exec(s.trim())
  if (rel) {
    const unit = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 }[rel[2]!.toLowerCase() as 'm' | 'h' | 'd' | 'w']
    return now - Number(rel[1]) * unit
  }
  if (!/^\d{4}-\d{2}-\d{2}/.test(s.trim())) return undefined
  const at = Date.parse(/T/.test(s) ? s : `${s.trim()}T00:00:00`) // a bare date is local midnight
  return Number.isFinite(at) ? at : undefined
}

export function fmtTokens(x: number): string {
  if (x >= 1e9) return `${(x / 1e9).toFixed(2)}B`
  if (x >= 1e6) return `${(x / 1e6).toFixed(1)}M`
  if (x >= 1e3) return `${(x / 1e3).toFixed(1)}k`
  return String(Math.round(x))
}

export function fmtUsd(x: number): string {
  return x >= 100 ? `$${x.toFixed(0)}` : x >= 1 ? `$${x.toFixed(2)}` : `$${x.toFixed(3)}`
}

function per(cost: number, count: number): string {
  return count ? fmtUsd(cost / count) : '—'
}

function armLine(label: string, a: Arm): string {
  const u = a.total
  return `${label}: ${fmtUsd(u.cost)} · ${a.threads} thread${a.threads === 1 ? '' : 's'} (${per(u.cost, a.threads)} each) · ${a.messages} message${a.messages === 1 ? '' : 's'} (${per(u.cost, a.messages)} each) · prompt ${fmtTokens(promptTokens(u))} (${fmtTokens(u.cacheRead)} cached) · out ${fmtTokens(u.output)}`
}

function day(at: number): string {
  const d = new Date(at)
  const pad = (x: number) => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** The report as text for a terminal. */
export function reportText(r: UsageReport, o: { sessions?: number } = {}): string {
  const lines: string[] = [`Usage ${day(r.since)} → ${day(r.until)} (API-price equivalent)`, '']
  const any = r.arms.router.total.requests || r.arms.solo.total.requests || r.direct.requests
  if (!any) return [...lines, 'No hub session made a request in this window.'].join('\n')

  const arm = (label: string, a: Arm, indent = '') => {
    if (!a.total.requests && !a.threads) return
    lines.push(indent + armLine(label, a))
    if (a.routers.requests || a.workers.requests) {
      const share = a.total.cost ? Math.round((a.routers.cost / a.total.cost) * 100) : 0
      lines.push(`${indent}  routers ${fmtUsd(a.routers.cost)} (${share}%) · workers ${fmtUsd(a.workers.cost)}`)
    }
  }
  lines.push('A/B by thread mode')
  arm('router threads', r.arms.router, '  ')
  arm('solo threads  ', r.arms.solo, '  ')
  if (r.arms.router.threads && r.arms.solo.threads) {
    const rt = r.arms.router.total.cost / r.arms.router.threads
    const st = r.arms.solo.total.cost / r.arms.solo.threads
    if (rt > 0) lines.push(`  a solo thread costs ${Math.round((st / rt) * 100)}% of a router thread`)
  }
  if (r.direct.requests) lines.push(`  direct sessions (not in the test): ${fmtUsd(r.direct.cost)}`)

  for (const w of r.workspaces) {
    lines.push('', `${w.name}${w.mode ? ` (threads: ${w.mode} now)` : ''}`)
    arm('router threads', w.router, '  ')
    arm('solo threads  ', w.solo, '  ')
    if (w.direct.requests) lines.push(`  direct: ${fmtUsd(w.direct.cost)}`)
  }

  const models = emptyUsage()
  addUsage(models, r.arms.router.total)
  addUsage(models, r.arms.solo.total)
  addUsage(models, r.direct)
  lines.push('', 'By model')
  for (const [model, m] of Object.entries(models.byModel).sort((a, b) => b[1].cost - a[1].cost)) {
    lines.push(`  ${model}: ${priceOf(model) ? fmtUsd(m.cost) : 'no price'} · ${m.requests} requests · prompt ${fmtTokens(promptTokens(m))} · out ${fmtTokens(m.output)}`)
  }

  const top = r.sessions.slice(0, o.sessions ?? 10)
  if (top.length) {
    lines.push('', `Top sessions`)
    for (const s of top) lines.push(`  ${s.key} (${s.workspace}, ${s.part}): ${fmtUsd(s.usage.cost)} · ${s.usage.requests} requests`)
  }

  const notes: string[] = []
  if (r.messagesCut) notes.push(`messages older than ${MESSAGE_DAYS} days may be missing (the hub forgets them at its next start)`)
  if (r.unpriced.length) notes.push(`no price for ${r.unpriced.join(', ')}: left out of the dollar figures`)
  notes.push('workers serve every router thread of their workspace, so the router arm is compared as a whole')
  lines.push('', ...notes.map(x => `Note: ${x}.`))
  return lines.join('\n')
}
