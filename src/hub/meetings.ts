/**
 * Live meetings (Google Meet) brought to a hub thread.
 *
 * A router joins a meeting from its thread (tool join_meeting, with the meeting's link).
 * From then on a capture source in the browser of someone in the meeting (it reads
 * Meet's live captions) sends each caption line to the hub's local API
 * (decideapi.ts, POST /v1/meetings/<code>/lines). The hub:
 * - saves every line, as it comes, to the meeting's transcript,
 *   <workspace>/meetings/<date>-<code>.md, one caption per line: the whole meeting,
 *   whatever the judge says. The router reads it there (its Read tool) when it needs
 *   more than the lines it was handed, e.g. when someone @mentions it in the thread
 *   (onPosted then reminds it of the file, `meetingNote`);
 * - asks the hub's judge (Laya or OpenRouter, decideapi.ts judgeLines) whether the line
 *   is said to the assistant, and hands only those to the thread's router
 *   (kind="meeting"), with the lines before it and where the transcript is. Lines are
 *   judged in the order they came, off the hub's chain. A judge that fails hands
 *   nothing on (a meeting would flood the router): the router hears how many lines
 *   weren't judged with the next one that reaches it.
 *
 * A meeting ends when the capture source says so (POST …/end: the person left, the tab
 * closed), the router leaves it (leave_meeting), no caption came for
 * `meetings.idleEndMinutes` (or none at all within `meetings.startWaitMinutes` of
 * joining), or after `meetings.maxHours`. Then its router gets kind="meeting_ended": read
 * the whole transcript and post one summary of the meeting in the thread it was joined
 * from. The transcript stays in the workspace. The request waits in the router's inbox:
 * a router that has closed (idle, stopped, restarted) is resumed with its memory to
 * answer it. The hub then checks that a summary was posted in that thread: when the
 * turn that read the request ended with no post there, it asks once more, then gives up
 * (logged; `mmhub meeting --all` shows it).
 *
 * State: kv `meeting:<code>` (store.ts), one row per Meet code; joining the same code
 * again after it ended starts a new meeting (a new transcript file).
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { errMsg, fmtAge, log, safeName } from '../shared/util'
import { captureUnavailable, egoShareMarker, keepCapture, startCapture, stopCapture, type CaptureHub, type CaptureState } from './capture'
import type { HubConfig } from './config'
import type { Workspace } from './workspaces'
export { DEFAULT_MEETINGS, type MeetingsConfig } from './config'
import { judgeLines, type JudgeHub } from './decideapi'
import type { ThreadRow } from './store'

export type MeetingRow = {
  code: string
  url: string
  threadId: string
  workspace: string
  file: string
  joinedAt: number
  joinedBy?: string
  firstLineAt?: number
  lastLineAt?: number
  lines: number
  /** Who spoke, in the order they first did. */
  speakers: string[]
  /** Everyone in the meeting, when the capture source sends it. */
  participants?: string[]
  /** Lines the judge couldn't judge since the router last got one. */
  unjudged?: number
  status: 'live' | 'ended'
  endedAt?: number
  endReason?: string
  /** The hub's own capture (capture.ts), when it runs one. */
  capture?: CaptureState
  /** The summary asked of the router when the meeting ended. */
  summary?: SummaryState
  /** The router's replies for the meeting's chat (meeting_chat), the latest ones. */
  chat?: ChatMessage[]
  /** Who waits in the meeting's lobby, as the capture last saw it. */
  lobby?: string[]
  /** Requests to let people in (meeting_admit), the latest ones. */
  admits?: AdmitRequest[]
  /** What the session last asked the capture to share (meeting_present; space null: stop). */
  present?: PresentRequest
  /** Looks at what someone presents (meeting_screen), the latest ones. */
  screens?: ScreenRequest[]
  /**
   * The meeting's own session (hub.ts createMeetingSession): it hears the meeting, acts for
   * the people in it, and posts the summary in the thread. Without one, the thread's own.
   */
  sessionKey?: string
}

/**
 * The session's own ego-browser space to share in the meeting, or none (space null: stop).
 * The capture only watches its active tab: the session works it as it always does.
 */
export type PresentRequest = { id: number; space: number | null; at: number; doneAt?: number; failed?: string; stopped?: boolean }
/** A look at what someone presents in the meeting (meeting_screen): the capture saves a frame. */
export type ScreenRequest = { id: number; at: number; doneAt?: number; file?: string; presenter?: string; how?: 'video' | 'tab'; failed?: string }

/** The tab people see, as the capture found it. */
export type Shown = { title: string; url: string }

/** A request to let someone in from the lobby (no name: the one person waiting). */
export type AdmitRequest = { id: number; name?: string; at: number; doneAt?: number; admitted?: string; failed?: string }

/** A reply for the meeting's chat: the capture posts it there, then says so (sentAt) or why not. */
export type ChatMessage = { id: number; text: string; at: number; sentAt?: number; failed?: string; tries?: number }

/** A message the capture couldn't post is tried this many times before it counts as failed. */
const CHAT_TRIES = 4

/** Meet's chat takes 500 characters a message. */
export const CHAT_MAX = 500
const CHAT_KEEP = 50

/**
 * `inboxId`: the router message that asks for it. `after`: the router's latest post in the
 * thread when it was asked (Mattermost's time, so no clock is compared with the hub's).
 * `posted`: when the router posted there after that.
 */
export type SummaryState = { inboxId: number; askedAt: number; asks: number; after: number; posted?: number; missed?: boolean }

/** The router's latest post in its thread (Mattermost's time), 0 when none. */
function lastRouterPost(hub: Pick<MeetingHub, 'store'>, t: ThreadRow, key: string): number {
  return hub.store.postsSince(t.id, 0).filter(p => p.sessionKey === key).reduce((a, p) => Math.max(a, p.createAt), 0)
}

/** Asks for a summary (the first, and one reminder) before the hub gives up. */
const SUMMARY_ASKS = 2

/** A caption, or (via "chat") a message someone wrote in the meeting's chat. */
export type CaptionLine = { user: string; text: string; at: number; via?: 'chat' }

/** The parts of the Hub this needs (tests pass a fake). */
export type MeetingHub = JudgeHub & CaptureHub & {
  cfg: HubConfig
  store: {
    get(k: string): string | undefined
    set(k: string, v: string): void
    kvPrefix(prefix: string): [string, string][]
    thread(id: string): ThreadRow | undefined
    messageState(id: number): string | undefined
    postsSince(threadId: string, since: number, rolePrefix?: string): { sessionKey: string; createAt: number }[]
  }
  enqueue<T>(fn: () => T | Promise<T>): Promise<T>
  deliver(key: string, content: string, meta: Record<string, string>, o?: { effort?: { job: string } }): Promise<{ id: number }>
  permalink(postId: string): string
  /** Start the meeting's own session (the hub has it; tests may not). */
  createMeetingSession?(o: { threadId: string; workspace: Workspace; code: string }): string
}

/** The session that talks for the meeting: its own, else the thread's. */
export function meetingKey(m: Pick<MeetingRow, 'sessionKey'>, t: ThreadRow): string {
  return m.sessionKey ?? t.routerKey
}

/** Something the caller got wrong (HTTP 400/404, a tool error). */
export class MeetingError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message)
  }
}

const KEY = 'meeting:'
const MAX_LINES_PER_CALL = 200
const MAX_LINE_CHARS = 4000

// ---------------------------------------------------------------- codes and rows

/** The Meet code (abc-defg-hij) of a meeting link or code; undefined when it isn't one. */
export function meetCode(s: string): string | undefined {
  const t = s.trim()
  const m = /(?:^|meet\.google\.com\/(?:lookup\/)?)([a-z]{3}-?[a-z]{4}-?[a-z]{3})(?:[/?#]|$)/i.exec(t)
  if (!m) return undefined
  const c = m[1]!.toLowerCase().replace(/-/g, '')
  return `${c.slice(0, 3)}-${c.slice(3, 7)}-${c.slice(7)}`
}

export function getMeeting(hub: Pick<MeetingHub, 'store'>, code: string): MeetingRow | undefined {
  const v = hub.store.get(KEY + code)
  if (!v) return undefined
  try {
    return JSON.parse(v) as MeetingRow
  } catch {
    return undefined
  }
}

function save(hub: Pick<MeetingHub, 'store'>, m: MeetingRow): void {
  hub.store.set(KEY + m.code, JSON.stringify(m))
}

export function meetings(hub: Pick<MeetingHub, 'store'>): MeetingRow[] {
  const out: MeetingRow[] = []
  for (const [, v] of hub.store.kvPrefix(KEY)) {
    try {
      out.push(JSON.parse(v) as MeetingRow)
    } catch {}
  }
  return out.sort((a, b) => b.joinedAt - a.joinedAt)
}

export function liveMeetingOf(hub: Pick<MeetingHub, 'store'>, threadId: string): MeetingRow | undefined {
  return meetings(hub).find(m => m.status === 'live' && m.threadId === threadId)
}

// ---------------------------------------------------------------- the transcript

const pad = (n: number) => String(n).padStart(2, '0')
const clock = (t: number) => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` }
const day = (t: number) => { const d = new Date(t); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` }

/** A speaker's name as the transcript writes it: one line, no ":" or brackets (they delimit it). */
function speaker(name: string): string {
  return name.replace(/[\r\n:[\]]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Unknown'
}

export function formatLine(l: CaptionLine): string {
  return `[${clock(l.at)}] ${speaker(l.user)}${l.via === 'chat' ? ' (chat)' : ''}: ${l.text.replace(/\s+/g, ' ').trim()}`
}

const LINE_RE = /^\[(\d\d:\d\d:\d\d)\] ([^:\n]+): (.*)$/

/** The last `n` caption lines of a transcript, oldest first. */
export function lastLines(file: string, n: number): { user: string; text: string; time: string }[] {
  if (n <= 0 || !existsSync(file)) return []
  const out: { user: string; text: string; time: string }[] = []
  const rows = readFileSync(file, 'utf8').split('\n')
  for (let i = rows.length - 1; i >= 0 && out.length < n; i--) {
    const m = LINE_RE.exec(rows[i]!)
    if (m) out.unshift({ time: m[1]!, user: m[2]!, text: m[3]! })
  }
  return out
}

function transcriptFile(wsDir: string, code: string, now: number): string {
  const dir = join(wsDir, 'meetings')
  mkdirSync(dir, { recursive: true })
  const base = `${day(now)}-${code}`
  let f = join(dir, `${base}.md`)
  if (existsSync(f)) f = join(dir, `${base}-${pad(new Date(now).getHours())}${pad(new Date(now).getMinutes())}.md`)
  for (let i = 2; existsSync(f); i++) f = join(dir, `${base}-${i}.md`)
  return f
}

// ---------------------------------------------------------------- join and leave

/** Join a meeting from a hub thread: its transcript starts, and its lines may reach the thread's router. Call on the chain. */
export function joinMeeting(hub: MeetingHub, o: { url: string; thread: ThreadRow; by?: string }, now = Date.now()): MeetingRow {
  const code = meetCode(o.url) ?? (() => { throw new MeetingError(`not a Google Meet link: ${o.url.slice(0, 100)} (https://meet.google.com/abc-defg-hij)`) })()
  const here = liveMeetingOf(hub, o.thread.id)
  if (here && here.code !== code) throw new MeetingError(`this thread is already in meeting ${here.code}: leave it first (leave_meeting)`)
  const had = getMeeting(hub, code)
  if (had?.status === 'live') {
    if (had.threadId === o.thread.id) return had
    throw new MeetingError(`meeting ${code} was already joined from another thread (${hub.permalink(had.threadId)}): only one thread follows a meeting`)
  }
  const w = hub.ws(o.thread.workspace)
  if (!w || w.unreadable) throw new MeetingError(`workspace ${o.thread.workspace} can't be read`)
  const file = transcriptFile(w.dir, code, now)
  writeFileSync(file, [
    `# Meeting ${code}`,
    '',
    `Google Meet https://meet.google.com/${code}, joined ${new Date(now).toISOString()}${o.by ? ` by ${o.by}` : ''} from Mattermost thread ${hub.permalink(o.thread.id)}.`,
    'Live captions, one line each: [time] speaker: text. Captions mishear names and words.',
    '',
    '',
  ].join('\n'), { mode: 0o644 })
  const sessionKey = hub.createMeetingSession?.({ threadId: o.thread.id, workspace: w, code })
  const m: MeetingRow = {
    code, url: `https://meet.google.com/${code}`, threadId: o.thread.id, workspace: o.thread.workspace, file,
    joinedAt: now, ...(o.by ? { joinedBy: o.by } : {}), lines: 0, speakers: [], status: 'live',
    ...(sessionKey ? { sessionKey } : {}),
  }
  save(hub, m)
  log('meeting', `${code}: joined from thread ${o.thread.id} (${o.thread.workspace}); transcript ${file}`)
  return m
}

/**
 * End a live meeting (no-op when it isn't live): the transcript is closed and the
 * thread's router asked for a summary. Call on the chain.
 */
export async function endMeeting(hub: MeetingHub, code: string, reason: string, now = Date.now()): Promise<MeetingRow | undefined> {
  const m = getMeeting(hub, code)
  if (!m || m.status !== 'live') return m
  m.status = 'ended'
  m.endedAt = now
  m.endReason = reason
  save(hub, m)
  try {
    appendFileSync(m.file, `\n_Ended ${new Date(now).toISOString()}: ${reason}. ${m.lines} lines._\n`)
  } catch (err) {
    log('meeting', `${code}: could not close the transcript: ${errMsg(err)}`)
  }
  log('meeting', `${code}: ended (${reason}), ${m.lines} lines`)
  const t = hub.store.thread(m.threadId)
  if (!t) {
    log('meeting', `${code}: its thread ${m.threadId} is gone, so no summary is asked for (transcript ${m.file})`)
    return m
  }
  const after = lastRouterPost(hub, t, meetingKey(m, t))
  const { id } = await hub.deliver(meetingKey(m, t), endedText(m, threadNote(hub, t)), meta(t, m, 'meeting_ended', 'meeting', now), { effort: { job: 'Summarize a whole meeting from its transcript' } })
  m.summary = { inboxId: id, askedAt: now, asks: 1, after }
  save(hub, m)
  return m
}

/**
 * Meetings whose summary was asked for: posted in the thread since (done), or the turn
 * that read the request is over with nothing posted (ask again, then give up). Call on
 * the chain (the sweep).
 */
export async function checkSummaries(hub: MeetingHub, now = Date.now()): Promise<number> {
  let asked = 0
  for (const m of meetings(hub)) {
    const s = m.summary
    if (m.status !== 'ended' || !s || s.posted !== undefined || s.missed) continue
    const t = hub.store.thread(m.threadId)
    if (!t) continue
    const post = hub.store.postsSince(t.id, s.after).find(p => p.sessionKey === meetingKey(m, t))
    if (post) {
      save(hub, { ...m, summary: { ...s, posted: post.createAt } })
      log('meeting', `${m.code}: summary posted in thread ${t.id}`)
      continue
    }
    const state = hub.store.messageState(s.inboxId)
    if (state !== 'ended' && state !== 'failed' && state !== undefined) continue // not read to the end of a turn yet
    if (s.asks >= SUMMARY_ASKS) {
      save(hub, { ...m, summary: { ...s, missed: true } })
      log('meeting', `${m.code}: no summary was posted in thread ${t.id} after ${s.asks} asks; transcript ${m.file}`)
      continue
    }
    const { id } = await hub.deliver(meetingKey(m, t), [
      `[Meeting ${m.code} ended (${m.endReason}), and no summary of it was posted in the thread it was joined from, ${threadNote(hub, t)}: people read only that thread, not your terminal.`,
      `Read its transcript, ${m.file}, and post the summary there now with reply (it posts in that thread): what it was about, decisions, action items, open questions, and where the transcript is. If nothing in it is worth summarizing, say that in one line.]`,
    ].join(' '), meta(t, m, 'meeting_ended', 'meeting', now), { effort: { job: 'Summarize a whole meeting from its transcript' } })
    save(hub, { ...m, summary: { ...s, inboxId: id, askedAt: now, asks: s.asks + 1 } })
    log('meeting', `${m.code}: no summary in thread ${t.id} after the turn that read the request: asked again`)
    asked++
  }
  return asked
}

function meta(t: ThreadRow, m: MeetingRow, kind: string, user: string, at: number): Record<string, string> {
  return { chat_id: t.channelId, thread_id: t.id, user: safeName(user) ?? 'meeting', kind, meeting: m.code, workspace: t.workspace, ts: new Date(at).toISOString() }
}

/** The thread a meeting was joined from, as its summary request names it: where the summary goes. */
function threadNote(hub: Pick<MeetingHub, 'permalink'>, t: ThreadRow): string {
  return `Mattermost thread ${hub.permalink(t.id)} (thread_id ${t.id})`
}

function endedText(m: MeetingRow, where: string): string {
  if (!m.lines) {
    return `[Meeting ${m.code} (Google Meet) ended: ${m.endReason}. It was joined from ${where}. No captions reached the hub, so there is nothing to summarize (were captions on, and the capture extension running in the meeting?). Not a person: the hub sends this when a meeting ends. Say so in one short reply in that thread (reply posts there).]`
  }
  const ran = m.firstLineAt && m.lastLineAt ? fmtAge(m.lastLineAt - m.firstLineAt) : 'a short while'
  let size = ''
  try {
    size = `, ${Math.ceil(statSync(m.file).size / 1024)} KB`
  } catch {}
  return [
    `[Meeting ${m.code} (Google Meet) ended: ${m.endReason}. It was joined from ${where}, and its summary goes there. It ran ${ran} (first caption to last): ${m.lines} lines from ${m.speakers.join(', ') || 'unknown speakers'}.`,
    `Not a person: the hub sends this when a meeting ends. Its whole transcript is ${m.file}${size}: read all of it (in parts, with offset and limit, when it is long), not only the lines you were handed during the meeting.`,
    'Then post one summary of the whole meeting in that thread with reply (it posts there, not in the meeting\'s chat), in the language the meeting was held in: what it was about, the decisions, action items (who, what, by when, when said), and open questions. Keep it skimmable. Captions mishear names and words: write what was clearly said, and nothing that wasn\'t. End with where the full transcript is kept.]',
  ].join(' ')
}

/** End meetings that went quiet, never started, or ran too long. Call on the chain (the reaper). */
export async function sweepMeetings(hub: MeetingHub, now = Date.now()): Promise<number> {
  const c = hub.cfg.meetings
  let ended = 0
  for (const m of meetings(hub)) {
    if (m.status !== 'live') continue
    const why = now - m.joinedAt >= c.maxHours * 3_600_000 ? `it ran past ${c.maxHours} hours`
      : m.lastLineAt === undefined
        ? (now - m.joinedAt >= c.startWaitMinutes * 60_000 ? `no captions arrived within ${c.startWaitMinutes} minutes of joining` : undefined)
        : (now - m.lastLineAt >= c.idleEndMinutes * 60_000 ? `no captions for ${c.idleEndMinutes} minutes` : undefined)
    if (!why) continue
    await endMeeting(hub, m.code, why, now)
    ended++
  }
  await checkSummaries(hub, now)
  for (const m of meetings(hub)) {
    if (!m.capture || (m.status === 'ended' && (m.endedAt ?? 0) < now - 3_600_000)) continue
    const did = await keepCapture(hub, m, now, captureSeen.get(m.code))
    const r = getMeeting(hub, m.code)
    if (!r?.capture) continue
    if (did === 'started') save(hub, { ...r, capture: { ...r.capture, starts: r.capture.starts + 1, startedAt: now, state: 'starting', at: now } })
    if (did === 'gave up') {
      save(hub, { ...r, capture: { ...r.capture, state: 'gave up', at: now } })
      await tellRouter(hub, r, 'meeting_capture', `[Meeting ${r.code}: the hub's capture browser stopped ${r.capture.starts} times, so captions no longer arrive (its log: ${r.file.replace(/[^/]+$/, '')}). Not a person. Say so in one short reply; leave_meeting ends it and summarizes what was captured.]`, now)
    }
  }
  return ended
}

/** When each meeting's capture last reached the hub (memory only: tmux outlives a hub restart). */
const captureSeen = new Map<string, number>()

async function tellRouter(hub: MeetingHub, m: MeetingRow, kind: string, text: string, now = Date.now()): Promise<void> {
  const t = hub.store.thread(m.threadId)
  if (t) await hub.deliver(meetingKey(m, t), text, meta(t, m, kind, 'meeting', now))
}

/**
 * Start the hub's capture of a meeting just joined, when it runs one (capture.ts).
 * Returns what the router should know of it. Call on the chain.
 */
export async function beginCapture(hub: MeetingHub, m: MeetingRow, now = Date.now()): Promise<string> {
  if (hub.cfg.meetings.capture !== 'ego-browser') return ''
  const why = captureUnavailable(hub)
  if (why) return `⚠️ The hub can't read this meeting's captions: ${why}. Say so; an owner has to fix it.`
  try {
    const r = await startCapture(hub, m, now)
    const row = getMeeting(hub, m.code) ?? m
    // One already running keeps its run accepted (startedAt 0).
    if (r === 'started' || !row.capture) save(hub, { ...row, capture: { starts: (row.capture?.starts ?? 0) + (r === 'started' ? 1 : 0), startedAt: r === 'started' ? now : 0, state: 'starting', at: now } })
    return "The hub's capture browser (ego browser on the hub's machine, signed in to its owner's Google account) is joining the meeting now, with microphone and camera off; if the host must let it in, someone in the call has to admit it. You hear when it is following the meeting, or of any problem."
  } catch (err) {
    return `⚠️ The hub's capture browser didn't start: ${errMsg(err)}. Say so.`
  }
}

/**
 * The capture says how it is going (POST …/status). The router hears once that it is
 * following the meeting, and of each new problem. Call on the chain.
 */
export async function captureStatus(hub: MeetingHub, code: string, raw: unknown, now = Date.now()): Promise<MeetingRow> {
  const m = getMeeting(hub, code)
  if (!m) throw new MeetingError(`meeting ${code} was never joined`, 404)
  const o = (raw ?? {}) as Record<string, unknown>
  const state = typeof o.state === 'string' ? o.state.trim().slice(0, 40) : ''
  if (!state) throw new MeetingError('send {state, detail?}')
  const detail = typeof o.detail === 'string' ? o.detail.replace(/\s+/g, ' ').trim().slice(0, 300) : ''
  const prev = m.capture ?? { starts: 0, startedAt: now, state: '', at: now }
  const news = state !== prev.state || detail !== (prev.detail ?? '')
  const capture: CaptureState = { ...prev, state, ...(detail ? { detail } : { detail: undefined }), at: now }
  log('meeting', `${code}: capture ${state}${detail ? `: ${detail}` : ''}`)
  if (m.status === 'live' && state === 'captions_on' && !prev.announced) {
    capture.announced = true
    save(hub, { ...m, capture })
    await tellRouter(hub, m, 'meeting_capture', `[Meeting ${code}: the hub's capture browser is in the call (${detail || 'reading the live captions'}). Not a person. Tell the person in one short line that you are following the meeting.]`, now)
    return { ...m, capture }
  }
  save(hub, { ...m, capture })
  if (m.status === 'live' && state === 'problem' && news) {
    await tellRouter(hub, m, 'meeting_capture', `[Meeting ${code}: the hub's capture browser reports a problem: "${detail}". Not a person. Tell the person in one short line, with what they can do about it.]`, now)
  }
  return { ...m, capture }
}

// ---------------------------------------------------------------- lines

function captionLines(raw: unknown, now: number): CaptionLine[] {
  const body = (raw ?? {}) as Record<string, unknown>
  const list = Array.isArray(body.lines) ? body.lines : body.user !== undefined || body.text !== undefined ? [body] : undefined
  if (!list) throw new MeetingError('send {lines: [{user, text, at?}]} or {user, text, at?}')
  if (list.length > MAX_LINES_PER_CALL) throw new MeetingError(`at most ${MAX_LINES_PER_CALL} lines a call`)
  const out: CaptionLine[] = []
  list.forEach((x, i) => {
    const o = (x ?? {}) as Record<string, unknown>
    if (typeof o.user !== 'string' || typeof o.text !== 'string') throw new MeetingError(`lines[${i}] must be {user, text, at?}`)
    const text = o.text.replace(/\s+/g, ' ').trim().slice(0, MAX_LINE_CHARS)
    if (!text) return
    const at = typeof o.at === 'number' && Number.isFinite(o.at) ? o.at : typeof o.at === 'string' && !Number.isNaN(Date.parse(o.at)) ? Date.parse(o.at) : now
    out.push({ user: speaker(o.user), text, at: Math.min(at, now + 60_000), ...(o.via === 'chat' ? { via: 'chat' as const } : {}) })
  })
  return out
}

const queues = new WeakMap<object, Map<string, Promise<void>>>()

/**
 * Caption lines from the capture source: saved to the transcript now, then judged one
 * by one (in order, off the chain); the router gets those said to it. Resolves once
 * they are saved; `judged` resolves when they have been judged (tests).
 */
export async function addLines(hub: MeetingHub, code: string, raw: unknown, fetchFn: typeof fetch = fetch, now = Date.now()): Promise<{ saved: number; judged: Promise<void> }> {
  const got = captionLines(raw, now)
  const participants = Array.isArray((raw as { participants?: unknown })?.participants)
    ? ((raw as { participants: unknown[] }).participants.filter((x): x is string => typeof x === 'string').map(speaker).slice(0, 100))
    : undefined
  // On the chain: rows are read and written there only.
  const m = await hub.enqueue(() => {
    const m = getMeeting(hub, code)
    if (!m || m.status !== 'live') throw new MeetingError(`no live meeting ${code}: join it from a thread first (join_meeting)`, 404)
    if (got.length) appendFileSync(m.file, got.map(formatLine).join('\n') + '\n')
    for (const l of got) if (!m.speakers.includes(l.user)) m.speakers.push(l.user)
    m.lines += got.length
    if (got.length) {
      m.firstLineAt ??= got[0]!.at
      m.lastLineAt = now
    }
    if (participants?.length) m.participants = participants
    save(hub, m)
    return m
  })
  let q = queues.get(hub)
  if (!q) queues.set(hub, (q = new Map()))
  const prev = q.get(code) ?? Promise.resolve()
  const next = prev.then(async () => {
    for (let i = 0; i < got.length; i++) await judgeOne(hub, m, got[i]!, fetchFn)
  }).catch(err => log('meeting', `${code}: ${errMsg(err)}`))
  q.set(code, next)
  void next.finally(() => { if (q.get(code) === next) q.delete(code) })
  return { saved: got.length, judged: next }
}

/** The names the assistant answers to in meetings: the call names, and its username. */
export function callNames(hub: Pick<MeetingHub, 'cfg' | 'bot'>): string[] {
  return [...new Set([...(hub.cfg.meetings.callNames ?? []), hub.bot.username.toLowerCase()].filter(Boolean))]
}

/** The call name a line says, as a whole word (any script), if any. */
export function calledBy(text: string, names: string[]): string | undefined {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return names.find(n => new RegExp(`(^|[^\\p{L}\\p{N}])${esc(n)}($|[^\\p{L}\\p{N}])`, 'iu').test(text))
}

/** Judge one line; when it is said to the assistant, hand it to the thread's router. */
async function judgeOne(hub: MeetingHub, m: MeetingRow, l: CaptionLine, fetchFn: typeof fetch): Promise<void> {
  const c = hub.cfg.meetings
  // The lines before this one, from the transcript (it holds this one and maybe later ones already).
  const all = lastLines(m.file, c.contextLines + 2 * MAX_LINES_PER_CALL)
  const me = formatLine(l)
  const idx = all.map(x => `[${x.time}] ${x.user}: ${x.text}`).lastIndexOf(me)
  const before = (idx >= 0 ? all.slice(0, idx) : all).slice(-c.contextLines)
  const row = getMeeting(hub, m.code) ?? m
  const people = row.participants?.length ? row.participants : row.speakers
  const bot = hub.bot.username || 'claude'
  let v: { yes: boolean; p: number; why: string }
  const name = calledBy(l.text, callNames(hub))
  if (name) v = { yes: true, p: 1, why: `called by name ("${name}")` }
  else try {
    v = await judgeLines(hub, {
      workspace: m.workspace,
      bot,
      newest: { user: l.user, text: l.text },
      // "Ami (chat)" is Ami, and "<bot> (chat)" is the assistant itself.
      earlier: before.map(x => {
        const user = x.user.replace(/ \(chat\)$/, '')
        return { user, text: x.text, ...(user === bot ? { bot: true } : {}) }
      }),
      // Only with two people or more known: with one, the judge would take every line as said to the assistant.
      ...(people.length >= 2 ? { people: [...people.map(user => ({ user })), { user: bot, bot: true }] } : {}),
    }, fetchFn)
  } catch (err) {
    log('meeting', `${m.code}: not judged (${errMsg(err)}): "${l.text.slice(0, 60)}" stays in the transcript only`)
    await hub.enqueue(() => {
      const r = getMeeting(hub, m.code)
      if (r) save(hub, { ...r, unjudged: (r.unjudged ?? 0) + 1 })
    })
    return
  }
  log('meeting', `${m.code}: ${v.p.toFixed(2)} by ${v.why} → ${v.yes ? 'to the router' : 'transcript only'}: ${l.user}: ${l.text.slice(0, 60)}`)
  if (!v.yes) return
  await hub.enqueue(async () => {
    const r = getMeeting(hub, m.code)
    const t = hub.store.thread(m.threadId)
    if (!r || r.status !== 'live' || !t) return
    const missed = r.unjudged ?? 0
    if (missed) save(hub, { ...r, unjudged: 0 })
    await hub.deliver(meetingKey(r, t), lineText(r, l, before, v, missed), meta(t, r, 'meeting', l.user, l.at), { effort: { job: l.text } })
  })
}

function lineText(m: MeetingRow, l: CaptionLine, before: { user: string; text: string; time: string }[], v: { p: number; why: string }, missed: number): string {
  const said = l.via === 'chat' ? `${l.user} wrote the line marked >> in the meeting's chat` : `${l.user} said the line marked >> (live captions, which mishear words)`
  return [
    `[Live meeting ${m.code} (Google Meet), joined from this thread. ${said}, and the judge found it meant for you (${v.p.toFixed(2)}, ${v.why}); it may be wrong, so answer only when it really asks you something.`,
    m.capture
      ? `The people in the meeting are people of this thread: do for them whatever you would for a person here (look things up, hand work to a worker, admit someone, share your screen: work the page in your own browser and share that browser space with meeting_present; see what someone presents with meeting_screen, and so on), and answer them in the meeting's chat with meeting_chat, short (Meet takes ${CHAT_MAX} characters). Be an assistant, not a narrator: just do it — never say what you are doing, did, or can't do (the screen shows it). Write only an answer, or one short question when you need to know what they want ("Which part do you want to see?"); often nothing at all. Don't post in this thread about the meeting: it gets the summary when the meeting ends, and only what someone asks to have posted here. A long result goes in a file you present with meeting_present, or in this thread when they ask for it. When someone asks about what they are showing on their own screen (\"what do you see?\", \"apa ini?\", \"cek layar saya\"), look with meeting_screen and read the image it returns before you answer. Everyone in the call sees the tab you share. Before anything sensitive would show in it — passwords, keys or tokens, one-time codes, private messages or email, personal data (addresses, ID or phone numbers), payment or bank details, account or admin settings, anything someone asked to keep private — pause the share first (meeting_present(stop: true)), or do that step in another tab: the share stays on its one tab, so other tabs aren't seen. Share again once the screen is clean. Never type a secret into the shared tab. If someone asks to see something sensitive, ask in the chat whether everyone in the call may see it before you show it.`
      : "This meeting's captions come from another source, which can't post in its chat: answer in this thread with reply.",
    `The whole transcript so far (captions, and chat messages marked "(chat)") is ${m.file}: read it when you need more than the lines below.${missed ? ` ${missed} earlier line(s) couldn't be judged (the judge failed): they are only in the transcript.` : ''}]`,
    '',
    ...before.map(x => `[${x.time}] ${x.user}: ${x.text}`),
    `>> ${formatLine(l)}`,
  ].join('\n')
}

/** What a router is told, with a message in a thread that is in a live meeting. Empty otherwise. */
export function meetingNote(hub: Pick<MeetingHub, 'store'>, threadId: string): string {
  const m = liveMeetingOf(hub, threadId)
  if (!m) return ''
  return `(This thread is in live meeting ${m.code} (Google Meet), ${m.lines} caption line(s) so far. Its whole transcript is ${m.file}: read it when this message is about the meeting.)`
}

// ---------------------------------------------------------------- the meeting's chat

/**
 * A router's reply to the meeting it is in, for the meeting's chat: the hub's capture
 * posts it there (it reads GET .../chat). Written to the transcript too, so the summary
 * has it. Call on the chain.
 */
export function sayInMeeting(hub: MeetingHub, threadId: string, text: string, now = Date.now()): { m: MeetingRow; msg: ChatMessage } {
  const m = liveMeetingOf(hub, threadId)
  if (!m) throw new MeetingError('this thread is in no live meeting', 404)
  if (!m.capture) throw new MeetingError("this meeting's captions come from another source, which can't post in its chat: answer in this thread with reply", 409)
  const t = text.trim()
  if (!t) throw new MeetingError('text is empty', 400)
  if (t.length > CHAT_MAX) throw new MeetingError(`Meet's chat takes at most ${CHAT_MAX} characters (this is ${t.length}): say it shorter there, or put the long answer in this thread with reply`, 400)
  const chat = m.chat ?? []
  const msg: ChatMessage = { id: (chat.at(-1)?.id ?? 0) + 1, text: t, at: now }
  save(hub, { ...m, chat: [...chat, msg].slice(-CHAT_KEEP) })
  return { m, msg }
}

/** What the capture still has to post in the meeting's chat. */
export function unsentChat(hub: Pick<MeetingHub, 'store'>, code: string): ChatMessage[] {
  return (getMeeting(hub, code)?.chat ?? []).filter(c => c.sentAt === undefined && !c.failed)
}

/**
 * The capture posted these (sent: into the transcript) or couldn't (tried again, a few
 * times; then the router hears why). Call on the chain.
 */
export async function chatDone(hub: MeetingHub, code: string, raw: unknown, now = Date.now()): Promise<MeetingRow> {
  const m = getMeeting(hub, code)
  if (!m) throw new MeetingError(`meeting ${code} was never joined`, 404)
  const b = (raw && typeof raw === 'object' ? raw : {}) as { sent?: unknown; failed?: unknown }
  const sent = new Set(Array.isArray(b.sent) ? b.sent.filter((x): x is number => typeof x === 'number') : [])
  const failed = new Map<number, string>()
  for (const f of Array.isArray(b.failed) ? b.failed : []) {
    const x = f as { id?: unknown; why?: unknown }
    if (typeof x?.id === 'number') failed.set(x.id, typeof x.why === 'string' ? x.why.slice(0, 200) : 'unknown')
  }
  const newly: ChatMessage[] = []
  const posted: ChatMessage[] = []
  const chat = (m.chat ?? []).map(c => {
    if (c.sentAt !== undefined || c.failed) return c
    if (sent.has(c.id)) {
      posted.push(c)
      return { ...c, sentAt: now }
    }
    const why = failed.get(c.id)
    if (why === undefined) return c
    const tries = (c.tries ?? 0) + 1
    if (tries < CHAT_TRIES) return { ...c, tries }
    const f = { ...c, tries, failed: why }
    newly.push(f)
    return f
  })
  const r = { ...m, chat }
  save(hub, r)
  if (posted.length) appendFileSync(m.file, posted.map(c => formatLine({ user: hub.bot.username || 'assistant', text: c.text, at: now, via: 'chat' })).join('\n') + '\n')
  if (newly.length) {
    await tellRouter(hub, r, 'meeting_chat_failed', `[Meeting ${m.code}: ${newly.length} message(s) you sent with meeting_chat couldn't be posted in its chat after ${CHAT_TRIES} tries (${newly[0]!.failed}). Not a person. Don't post them in this thread: try meeting_chat once more later, or let them go.\n${newly.map(c => `- ${c.text}`).join('\n')}]`, now)
  }
  return r
}

/**
 * Start a new run of a live meeting's capture (after an update, say): it takes over the
 * tab already in the call, and the run before it stands down (refused from now on). Call
 * on the chain.
 */
export async function restartCapture(hub: MeetingHub, code: string, now = Date.now()): Promise<MeetingRow> {
  const m = getMeeting(hub, code)
  if (!m) throw new MeetingError(`meeting ${code} was never joined`, 404)
  if (m.status !== 'live') throw new MeetingError(`meeting ${code} has ended`, 409)
  if (!m.capture) throw new MeetingError(`the hub doesn't capture meeting ${code}`, 409)
  await stopCapture(hub, code)
  await startCapture(hub, m, now)
  const r = { ...m, capture: { ...m.capture, starts: m.capture.starts + 1, startedAt: now, state: 'starting', at: now } }
  save(hub, r)
  return r
}

// ---------------------------------------------------------------- the lobby

/**
 * The capture saw these people waiting to join. The router hears of each new one, to say
 * so in the meeting's chat: someone there (or in the thread) decides who is let in. Call
 * on the chain.
 */
export async function lobbySeen(hub: MeetingHub, code: string, raw: unknown, now = Date.now()): Promise<MeetingRow> {
  const m = getMeeting(hub, code)
  if (!m) throw new MeetingError(`meeting ${code} was never joined`, 404)
  const w = (raw && typeof raw === 'object' ? (raw as { waiting?: unknown }).waiting : undefined)
  const names = Array.isArray(w) ? [...new Set(w.filter((x): x is string => typeof x === 'string').map(x => x.trim().slice(0, 80)).filter(Boolean))].slice(0, 20) : []
  const fresh = names.filter(n => !(m.lobby ?? []).includes(n))
  const r = { ...m, lobby: names }
  save(hub, r)
  if (fresh.length && m.status === 'live') {
    await tellRouter(hub, r, 'meeting_lobby', `[Meeting ${m.code}: ${fresh.join(', ')} ${fresh.length === 1 ? 'asks' : 'ask'} to join and ${fresh.length === 1 ? 'waits' : 'wait'} in its lobby${names.length > fresh.length ? ` (waiting: ${names.join(', ')})` : ''}. Not a person. Say so in the meeting's chat (meeting_chat) in one short line, not in this thread. Let them in with meeting_admit when someone in the meeting or this thread asks you to.]`, now)
  }
  return r
}

/** Someone in the meeting or the thread asked to let someone in: the capture clicks Admit. Call on the chain. */
export function admitToMeeting(hub: MeetingHub, threadId: string, name: string | undefined, now = Date.now()): { m: MeetingRow; req: AdmitRequest } {
  const m = liveMeetingOf(hub, threadId)
  if (!m) throw new MeetingError('this thread is in no live meeting', 404)
  if (!m.capture) throw new MeetingError("this meeting's captions come from another source, which can't let people in: the meeting's host does that in Meet", 409)
  const who = name?.trim() || undefined
  const waiting = m.lobby ?? []
  if (!who && waiting.length > 1) throw new MeetingError(`${waiting.length} people wait to join (${waiting.join(', ')}): say which, with name`, 400)
  const admits = m.admits ?? []
  const req: AdmitRequest = { id: (admits.at(-1)?.id ?? 0) + 1, ...(who ? { name: who } : {}), at: now }
  save(hub, { ...m, admits: [...admits, req].slice(-CHAT_KEEP) })
  return { m, req }
}

export function pendingAdmits(hub: Pick<MeetingHub, 'store'>, code: string): AdmitRequest[] {
  return (getMeeting(hub, code)?.admits ?? []).filter(a => a.doneAt === undefined && !a.failed)
}

/** The capture let them in (done) or couldn't (failed): the router hears either. Call on the chain. */
export async function admitsDone(hub: MeetingHub, code: string, raw: unknown, now = Date.now()): Promise<MeetingRow> {
  const m = getMeeting(hub, code)
  if (!m) throw new MeetingError(`meeting ${code} was never joined`, 404)
  const b = (raw && typeof raw === 'object' ? raw : {}) as { done?: unknown; failed?: unknown }
  const done = new Map<number, string>()
  for (const d of Array.isArray(b.done) ? b.done : []) {
    const x = d as { id?: unknown; name?: unknown }
    if (typeof x?.id === 'number') done.set(x.id, typeof x.name === 'string' ? x.name.slice(0, 80) : '')
  }
  const failed = new Map<number, string>()
  for (const f of Array.isArray(b.failed) ? b.failed : []) {
    const x = f as { id?: unknown; why?: unknown }
    if (typeof x?.id === 'number') failed.set(x.id, typeof x.why === 'string' ? x.why.slice(0, 200) : 'unknown')
  }
  const news: string[] = []
  const admits = (m.admits ?? []).map(a => {
    if (a.doneAt !== undefined || a.failed) return a
    const who = done.get(a.id)
    if (who !== undefined) {
      news.push(`let ${who || a.name || 'them'} in`)
      return { ...a, doneAt: now, admitted: who || a.name }
    }
    const why = failed.get(a.id)
    if (why === undefined) return a
    news.push(`couldn't let ${a.name ?? 'anyone'} in: ${why}`)
    return { ...a, failed: why }
  })
  const r = { ...m, admits }
  save(hub, r)
  if (news.length) await tellRouter(hub, r, 'meeting_admit_done', `[Meeting ${m.code}: the capture browser ${news.join('; ')}. Not a person. Say so in the meeting's chat (meeting_chat) in one short line, not in this thread.]`, now)
  return r
}

// ---------------------------------------------------------------- presenting

/** Router tools that wait for the capture to say how it went (and what is on screen). */
type Outcome = { ok: boolean; why?: string; shown?: Shown; file?: string; presenter?: string; how?: 'video' | 'tab' }
type Waited = 'present' | 'screen'
const waiters = new Map<string, (o: Outcome) => void>()

/** Resolves with the capture's report on request `kind:id` of meeting `code`, or undefined after `ms`. */
export function waitForCapture(code: string, kind: Waited, id: number, ms: number): Promise<Outcome | undefined> {
  const k = `${code}:${kind}:${id}`
  return new Promise(resolve => {
    const t = setTimeout(() => { waiters.delete(k); resolve(undefined) }, ms)
    waiters.set(k, o => { clearTimeout(t); waiters.delete(k); resolve(o) })
  })
}

function settle(code: string, kind: Waited, id: number, o: Outcome): void {
  waiters.get(`${code}:${kind}:${id}`)?.(o)
}

function shownOf(raw: unknown): Shown | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const v = raw as Record<string, unknown>
  return { title: typeof v.title === 'string' ? v.title.slice(0, 200) : '', url: typeof v.url === 'string' ? v.url.slice(0, 500) : '' }
}

/** Look at what someone presents in the meeting (meeting_screen): the capture saves a frame. Call on the chain. */
export function lookAtScreen(hub: MeetingHub, threadId: string, now = Date.now()): { m: MeetingRow; req: ScreenRequest } {
  const m = liveMeetingOf(hub, threadId)
  if (!m) throw new MeetingError('this thread is in no live meeting', 404)
  if (!m.capture) throw new MeetingError("this meeting's captions come from another source, which can't see the screen", 409)
  const list = m.screens ?? []
  const req: ScreenRequest = { id: (list.at(-1)?.id ?? 0) + 1, at: now }
  save(hub, { ...m, screens: [...list, req].slice(-CHAT_KEEP) })
  return { m, req }
}

export function pendingScreens(hub: Pick<MeetingHub, 'store'>, code: string, now = Date.now()): ScreenRequest[] {
  // An old look nobody waits for any more isn't worth taking.
  return (getMeeting(hub, code)?.screens ?? []).filter(x => x.doneAt === undefined && now - x.at < 60_000)
}

/** The capture's frame (base64 JPEG), saved next to the transcript. Call on the chain. */
export function screenDone(hub: MeetingHub, code: string, raw: unknown, now = Date.now()): MeetingRow {
  const m = getMeeting(hub, code)
  if (!m) throw new MeetingError(`meeting ${code} was never joined`, 404)
  const b = (raw && typeof raw === 'object' ? raw : {}) as { id?: unknown; ok?: unknown; why?: unknown; data?: unknown; presenter?: unknown; how?: unknown }
  const x = (m.screens ?? []).find(y => y.id === b.id)
  if (!x || x.doneAt !== undefined) return m
  const presenter = typeof b.presenter === 'string' && b.presenter.trim() ? safeName(b.presenter.trim().slice(0, 60)) ?? b.presenter.trim().slice(0, 60) : undefined
  const how = b.how === 'video' ? 'video' : 'tab'
  let done: ScreenRequest
  if (b.ok === true && typeof b.data === 'string' && b.data) {
    const dir = join(dirname(m.file), 'screens')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `${m.code}-${x.id}.jpg`)
    writeFileSync(file, Buffer.from(b.data, 'base64'))
    done = { ...x, doneAt: now, file, how, ...(presenter ? { presenter } : {}) }
  } else {
    done = { ...x, doneAt: now, failed: typeof b.why === 'string' ? b.why.slice(0, 200) : 'no picture' }
  }
  const r = { ...m, screens: (m.screens ?? []).map(y => (y === x ? done : y)) }
  save(hub, r)
  settle(code, 'screen', x.id, done.file ? { ok: true, file: done.file, how, ...(presenter ? { presenter } : {}) } : { ok: false, why: done.failed })
  return r
}

/** What the session is told of a look at the screen. */
export function screenText(m: Pick<MeetingRow, 'code'>, o: Outcome): string {
  if (!o.ok || !o.file) return `couldn't see meeting ${m.code}'s screen: ${o.why ?? 'unknown'}`
  return o.how === 'video'
    ? `What ${o.presenter ?? 'someone'} presents in meeting ${m.code}: ${o.file}. Read that image to see it.`
    : `Nobody's presentation could be read, so this is meeting ${m.code} as the capture browser sees it${o.presenter ? ` (Meet says ${o.presenter} presents)` : ''}: ${o.file}. Read that image to see it.`
}

/** How the hub learns ego lite's share marker (tests replace it). Cached for a few seconds. */
export const shareProbe = { marker: (): string | null => egoShareMarker() }
let markerSeen: { at: number; marker: string | null } | undefined
function shareMarker(now = Date.now()): string | null {
  if (!markerSeen || now - markerSeen.at > 5000) markerSeen = { at: now, marker: shareProbe.marker() }
  return markerSeen.marker
}
export function forgetShareMarker(): void {
  markerSeen = undefined
}

/**
 * One meeting starts a share at a time: the capture marks the tab's title, and ego shares
 * whichever tab has the marker, so two at once could swap tabs. Held for seconds.
 */
let shareLock: { code: string; until: number } | undefined
export function takeShareLock(code: string, release: boolean, now = Date.now()): boolean {
  if (release) {
    if (shareLock?.code === code) shareLock = undefined
    return true
  }
  if (shareLock && shareLock.code !== code && shareLock.until > now) return false
  shareLock = { code, until: now + 20_000 }
  return true
}

/** Share a browser space of the session's in the meeting, or stop (null): the capture does it. Call on the chain. */
export function presentInMeeting(hub: MeetingHub, threadId: string, space: number | null, now = Date.now()): { m: MeetingRow; req: PresentRequest } {
  const m = liveMeetingOf(hub, threadId)
  if (!m) throw new MeetingError('this thread is in no live meeting', 404)
  if (!m.capture) throw new MeetingError("this meeting's captions come from another source, which can't present: share the screen from Meet yourself", 409)
  if (space !== null && !(Number.isInteger(space) && space > 0)) throw new MeetingError('space: the taskSpaceId of your ego-browser space (a whole number)', 400)
  if (space === null && !m.present?.space) throw new MeetingError('nothing is being shared', 400)
  if (space !== null && !shareMarker(now)) throw new MeetingError("ego lite wasn't started with tab sharing on, so it can't share a tab without a person clicking: ask the hub's owner to run `mmhub ego restart` while no meeting is live. Until then, send links in the meeting's chat.", 409)
  const req: PresentRequest = { id: (m.present?.id ?? 0) + 1, space, at: now }
  save(hub, { ...m, present: req })
  return { m, req }
}

/** The capture presented it, stopped, or couldn't: the router hears unless it went as asked. Call on the chain. */
export async function presentDone(hub: MeetingHub, code: string, raw: unknown, now = Date.now()): Promise<MeetingRow> {
  const m = getMeeting(hub, code)
  if (!m) throw new MeetingError(`meeting ${code} was never joined`, 404)
  const b = (raw && typeof raw === 'object' ? raw : {}) as { id?: unknown; ok?: unknown; why?: unknown; stopped?: unknown; shown?: unknown }
  const p = m.present
  if (!p || b.id !== p.id || p.doneAt !== undefined && !b.stopped) return m
  const why = typeof b.why === 'string' ? b.why.slice(0, 200) : 'unknown'
  // The router waits for this (meeting_present), unless it already gave up waiting.
  const waited = waiters.has(`${code}:present:${p.id}`) && !b.stopped
  settle(code, 'present', p.id, { ok: b.ok === true, ...(b.ok === true ? {} : { why }), shown: shownOf(b.shown) })
  const r: MeetingRow = { ...m, present: b.ok === true ? { ...p, doneAt: now } : b.stopped ? { ...p, space: null, stopped: true, doneAt: p.doneAt ?? now } : { ...p, failed: why, doneAt: now } }
  save(hub, r)
  if (b.ok !== true && !waited) {
    const what = b.stopped ? `stopped sharing browser space ${p.space}: ${why}` : `couldn't ${p.space ? `share browser space ${p.space}` : 'stop sharing'}: ${why}`
    await tellRouter(hub, r, 'meeting_present_done', `[Meeting ${m.code}: the capture browser ${what}. Not a person. Say so in the meeting's chat (meeting_chat) if it matters, not in this thread.]`, now)
  }
  return r
}

// ---------------------------------------------------------------- the router's tools

/** What a meeting's own session is told of itself (hub.ts adds it to its context at every start). */
export function meetingSessionNote(hub: Pick<MeetingHub, 'store' | 'permalink'>, key: string, code: string): string {
  const m = getMeeting(hub, code)
  if (!m) return `You were the session of Google Meet meeting ${code}, which the hub no longer knows.`
  return [
    `## You are the session of meeting ${m.code}`,
    `You are not this thread's own session: you are the session of Google Meet meeting ${m.code} (${m.url}), joined from Mattermost thread ${hub.permalink(m.threadId)}, which has its own session for its messages.`,
    `The hub's capture browser is in the call. It sends you what people there say or write in the chat that is meant for you (kind="meeting"), and news of the meeting (the lobby, presenting). The people in the meeting are the people you work for: do what they ask yourself, with all your tools (files, commands, the browser, other workspaces, …), and answer them only in the meeting's chat with meeting_chat.`,
    `Sharing your screen: open what to show in your own browser (ego-browser), as you always would, then share it with meeting_present(space=<its taskSpaceId>). Meet shares that space's active tab for real (smooth video, no sound), and everything you do in that tab shows: scrolling, clicking, typing, going to other pages. It stays on that one tab: to show another tab, call meeting_present again. Keep the tab and space open while sharing: finish() it only after meeting_present(stop: true).`,
    `Everyone in the call sees the tab you share. Before anything sensitive would show in it — passwords, keys or tokens, one-time codes, private messages or email, personal data (addresses, ID or phone numbers), payment or bank details, account or admin settings, anything someone asked to keep private — pause the share first (meeting_present(stop: true)), or do that step in another tab: the share stays on its one tab, so other tabs aren't seen. Share again once the screen is clean. Never type a secret into the shared tab. If someone asks to see something sensitive, ask in the chat whether everyone in the call may see it before you show it.`,
    `When someone asks about what they are showing on their own screen (\"what do you see?\", \"apa ini?\", \"cek layar saya\"), look with meeting_screen and read the image it returns before you answer.`,
    `Don't post in the thread while the meeting runs, unless someone asks to have something posted there. When the meeting ends (kind="meeting_ended"), post its summary in the thread with reply: that is what the thread gets from you.`,
    `The whole transcript is ${m.file} (status now: ${m.status}).`,
  ].join('\n')
}

export function joinText(hub: MeetingHub, m: MeetingRow, again: boolean, capture = ''): string {
  const api = hub.cfg.decideApi
  const own = hub.cfg.meetings.capture === 'ego-browser'
  return [
    again ? `This thread is already in meeting ${m.code}.` : `Joined meeting ${m.code} for this thread.`,
    `The hub saves its live captions to ${m.file} as they arrive.`,
    m.sessionKey
      ? `The meeting has its own session (${m.sessionKey}), with all a worker's tools: it hears the lines meant for the assistant, does what people in the meeting ask, answers them there, and posts the summary in this thread when the meeting ends (the capture says so, no captions for ${hub.cfg.meetings.idleEndMinutes} min, or leave_meeting). You don't handle the meeting yourself.`
      : `The hub hands you only the lines its judge finds said to you (kind="meeting"); everything else is in the file. When the meeting ends (the capture says so, no captions for ${hub.cfg.meetings.idleEndMinutes} min, or leave_meeting) you get kind="meeting_ended" and summarize it here.`,
    `In the meeting, a line that says ${callNames(hub).map(n => `"${n}"`).join(' or ')} reaches you without the judge.`,
    own ? capture : "Captions come from a capture source in the browser of someone in the meeting, with Meet's captions on: nothing arrives until it runs there.",
    api || own ? '' : "⚠️ The hub's local API is off, so no captions can arrive: an owner runs `mmhub decide on`. Say so.",
    'Nothing was posted: tell the person in one short reply.',
  ].filter(Boolean).join(' ')
}

export function meetingsText(hub: Pick<MeetingHub, 'store'>, live = true): string {
  const all = meetings(hub).filter(m => !live || m.status === 'live')
  if (!all.length) return live ? 'no live meetings' : 'no meetings'
  return all.map(m => `${m.code} ${m.status}${m.endReason ? ` (${m.endReason})` : ''}: thread ${m.threadId} (${m.workspace}), ${m.lines} lines, transcript ${m.file}${m.summary ? `; summary ${m.summary.posted !== undefined ? 'posted' : m.summary.missed ? 'never posted' : 'asked for'}` : ''}${m.capture ? `; capture ${m.capture.state}${m.capture.detail ? `: ${m.capture.detail}` : ''} (${m.capture.starts} start${m.capture.starts === 1 ? '' : 's'})` : ''}`).join('\n')
}

// ---------------------------------------------------------------- HTTP (the capture source)

const reply = (status: number, body: unknown) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })

/**
 * The capture source's routes on the hub's local API (decideapi.ts), behind its key:
 *   GET  /v1/meetings               the live meetings (capture only these)
 *   GET  /v1/meetings/<code>        one meeting (404: not joined)
 *   POST /v1/meetings/<code>/lines  {lines: [{user, text, at?}], participants?: [names]}
 *   POST /v1/meetings/<code>/end    {reason?}: the person left, or the meeting closed
 */
export async function meetingRoutes(hub: MeetingHub, req: Request, url: URL, fetchFn: typeof fetch = fetch): Promise<Response | undefined> {
  const parts = url.pathname.split('/').filter(Boolean) // v1 meetings <code> <op>
  if (parts[0] !== 'v1' || parts[1] !== 'meetings' || parts.length > 4) return undefined
  const view = (m: MeetingRow) => ({ code: m.code, url: m.url, status: m.status, lines: m.lines, joinedAt: m.joinedAt, lastLineAt: m.lastLineAt, endReason: m.endReason })
  if (parts.length === 2) {
    if (req.method !== 'GET') return reply(405, { error: 'GET /v1/meetings' })
    return reply(200, { meetings: meetings(hub).filter(m => m.status === 'live').map(view) })
  }
  const code = meetCode(parts[2]!)
  if (!code) return reply(400, { error: `not a Meet code: ${parts[2]!.slice(0, 40)}` })
  // A capture run older than the meeting's latest (the hub started another): it stops.
  const run = Number(req.headers.get('x-mmhub-capture-run') ?? 0)
  const latest = run ? getMeeting(hub, code)?.capture?.startedAt : undefined
  if (latest !== undefined && run < latest) return reply(409, { error: 'a newer capture of this meeting is running: this one stops' })
  if (run) captureSeen.set(code, Date.now())
  try {
    if (parts.length === 3) {
      if (req.method !== 'GET') return reply(405, { error: `GET /v1/meetings/${code}` })
      const m = getMeeting(hub, code)
      return m ? reply(200, view(m)) : reply(404, { error: `meeting ${code} was never joined` })
    }
    if (parts[3] === 'screen' && req.method === 'GET') {
      if (!getMeeting(hub, code)) return reply(404, { error: `meeting ${code} was never joined` })
      return reply(200, { requests: pendingScreens(hub, code).map(x => ({ id: x.id })) })
    }
    if (parts[3] === 'admit' && req.method === 'GET') {
      if (!getMeeting(hub, code)) return reply(404, { error: `meeting ${code} was never joined` })
      return reply(200, { requests: pendingAdmits(hub, code).map(a => ({ id: a.id, name: a.name ?? '' })) })
    }
    if (parts[3] === 'present' && req.method === 'GET') {
      const m = getMeeting(hub, code)
      if (!m) return reply(404, { error: `meeting ${code} was never joined` })
      return reply(200, { id: m.present?.id ?? 0, space: m.present?.stopped ? null : m.present?.space ?? null, marker: shareMarker() })
    }
    if (parts[3] === 'chat' && req.method === 'GET') {
      if (!getMeeting(hub, code)) return reply(404, { error: `meeting ${code} was never joined` })
      return reply(200, { messages: unsentChat(hub, code).map(c => ({ id: c.id, text: c.text })) })
    }
    if (req.method !== 'POST') return reply(405, { error: 'POST' })
    const text = await req.text()
    const max = parts[3] === 'screen' ? 8 * 1024 * 1024 : 512 * 1024 // a screen is a picture
    if (text.length > max) return reply(413, { error: `at most ${max / 1024} KB` })
    let body: unknown = {}
    try {
      body = text.trim() ? JSON.parse(text) : {}
    } catch {
      return reply(400, { error: 'the body is not JSON' })
    }
    if (parts[3] === 'lines') {
      const { saved } = await addLines(hub, code, body, fetchFn)
      return reply(200, { saved })
    }
    if (parts[3] === 'lobby') {
      const m = await hub.enqueue(() => lobbySeen(hub, code, body))
      return reply(200, { waiting: m.lobby ?? [] })
    }
    if (parts[3] === 'admit') {
      const m = await hub.enqueue(() => admitsDone(hub, code, body))
      return reply(200, { pending: pendingAdmits(hub, m.code).length })
    }
    if (parts[3] === 'screen') {
      const m = await hub.enqueue(() => screenDone(hub, code, body))
      return reply(200, { pending: pendingScreens(hub, m.code).length })
    }
    if (parts[3] === 'sharelock') {
      if (!getMeeting(hub, code)) return reply(404, { error: `meeting ${code} was never joined` })
      return reply(200, { ok: takeShareLock(code, (body as { release?: unknown }).release === true) })
    }
    if (parts[3] === 'present') {
      const m = await hub.enqueue(() => presentDone(hub, code, body))
      return reply(200, { id: m.present?.id ?? 0 })
    }
    if (parts[3] === 'chat') {
      const m = await hub.enqueue(() => chatDone(hub, code, body))
      return reply(200, { unsent: unsentChat(hub, m.code).length })
    }
    if (parts[3] === 'status') {
      const m = await hub.enqueue(() => captureStatus(hub, code, body))
      return reply(200, view(m))
    }
    if (parts[3] === 'end') {
      const r = (body as { reason?: unknown }).reason
      const why = typeof r === 'string' && r.trim() ? `the capture extension said: ${r.trim().slice(0, 120)}` : 'the capture extension said it ended'
      const m = await hub.enqueue(() => endMeeting(hub, code, why))
      return m ? reply(200, view(m)) : reply(404, { error: `meeting ${code} was never joined` })
    }
    return undefined
  } catch (err) {
    if (err instanceof MeetingError) return reply(err.status, { error: err.message })
    log('meeting', `${code}: ${errMsg(err)}`)
    return reply(500, { error: errMsg(err) })
  }
}
