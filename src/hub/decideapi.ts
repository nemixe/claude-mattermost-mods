/**
 * The hub's judge for others: the same decision model that decides which replies in a
 * followed thread reach the bot (trigger.ts: Laya, or a model through OpenRouter, with a
 * workspace's TRIGGER.md rules), asked about a conversation that isn't a Mattermost
 * thread. Made for layers that sit between a live conversation and a Claude session,
 * such as a Google Meet meeting's live captions: for each new line, "is this said to
 * the assistant?".
 *
 * Two ways in, one judgement (`judgeLines`):
 * - control op `decide` on the hub's socket (`mmhub decide test …`, or any local
 *   process that speaks the socket's protocol);
 * - HTTP on 127.0.0.1, opt-in (`decideApi` in config.json, `mmhub decide on`):
 *   POST /v1/decide with `Authorization: Bearer <key>`, the key in <state>/decide-key
 *   (0600, made on first start). GET /health needs no key. No CORS: a web page can't
 *   call it; a local process or a browser extension's background worker can.
 *
 * The request, as JSON (the shapes Laya reads, laya.ts ChatLine and Person):
 *   { newest: {user, text}, earlier?: [{user, text, bot?}], people?: [{user, bot?}],
 *     mentioned?: [{user, bot?}], workspace?, judge?: "laya"|"openrouter", bot?, rules?: {answer?, ignore?} }
 * - `earlier`: the lines before, oldest first; the judge reads the last `messages` of them.
 * - `people`: everyone in the conversation before this line. With only the assistant and
 *   the speaker in it, every line is for the assistant, without asking the judge.
 * - `mentioned`: those the line addresses by name; by default its @names.
 * - `workspace`: its TRIGGER.md rules, and its judge when its trigger has one.
 * - `bot`: the assistant's name in the conversation (default the hub bot's username). Laya
 *   also knows it as "Claude, the bot or the AI".
 * - `rules`: used instead of the workspace's.
 * The answer: { yes, p, why, judge, model, ms }. A judge that fails is an error (HTTP
 * 502): unlike in threads, the caller decides what an unjudged line does.
 *
 * With the OpenRouter judge, the lines leave the machine (see openrouter.ts).
 */

import { randomBytes, timingSafeEqual } from 'crypto'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { Paths } from '../shared/paths'
import { errMsg, log } from '../shared/util'
import { JUDGES, judged, type HubConfig, type Judge } from './config'
import { DEFAULT_TRIGGER_MD, judge, loadTrigger, mentionedNames, parseTrigger, type ChatLine, type Person, type TriggerRules, type Verdict } from './laya'
import { judgeOpenRouter } from './openrouter'
import { layaCall, openRouterCall } from './trigger'
import { effective, type Workspace } from './workspaces'

/** Limits on one request: the judge reads far less (laya.ts CONTEXT_CHARS), so this only keeps it small. */
const MAX_BODY = 64 * 1024
const MAX_TEXT = 4000
const MAX_LINES = 100
const MAX_NAMES = 50

export type DecideInput = {
  newest: ChatLine
  earlier: ChatLine[]
  people?: Person[]
  mentioned?: Person[]
  workspace?: string
  judge?: Judge
  bot?: string
  rules?: TriggerRules
}

export type DecideResult = Verdict & { judge: Judge; model: string; ms: number }

/** A request the hub can't use: HTTP 400. */
export class InputError extends Error {}

// ---------------------------------------------------------------- the request

function str(v: unknown, what: string, max = MAX_TEXT): string {
  if (typeof v !== 'string') throw new InputError(`${what} must be a string`)
  return v.length > max ? v.slice(0, max) : v
}

function name(v: unknown, what: string): string {
  const s = str(v, what, 200).trim()
  if (!s) throw new InputError(`${what} is empty`)
  return s
}

function person(v: unknown, what: string): Person {
  if (typeof v === 'string') return { user: name(v, what) }
  if (!v || typeof v !== 'object') throw new InputError(`${what} must be {user, bot?} or a name`)
  const o = v as Record<string, unknown>
  return { user: name(o.user, `${what}.user`), ...(o.bot === true ? { bot: true } : {}) }
}

function chatLine(v: unknown, what: string): ChatLine {
  if (!v || typeof v !== 'object') throw new InputError(`${what} must be {user, text}`)
  const o = v as Record<string, unknown>
  return { ...person(v, what), text: str(o.text ?? '', `${what}.text`) }
}

function list<T>(v: unknown, what: string, max: number, each: (x: unknown, w: string) => T): T[] | undefined {
  if (v === undefined || v === null) return undefined
  if (!Array.isArray(v)) throw new InputError(`${what} must be a list`)
  return v.slice(-max).map((x, i) => each(x, `${what}[${i}]`))
}

function rulesOf(v: unknown): TriggerRules | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v === 'string') return parseTrigger(v) // TRIGGER.md text
  if (typeof v !== 'object') throw new InputError('rules must be {answer, ignore} or TRIGGER.md text')
  const o = v as Record<string, unknown>
  const each = (x: unknown, w: string) => str(x, w, 1000)
  return { answer: list(o.answer, 'rules.answer', 100, each) ?? [], ignore: list(o.ignore, 'rules.ignore', 100, each) ?? [] }
}

/** Check and normalise a request. Throws InputError with what is wrong. */
export function parseDecideInput(raw: unknown): DecideInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new InputError('send a JSON object: {newest: {user, text}, …}')
  const o = raw as Record<string, unknown>
  if (o.newest === undefined) throw new InputError('newest is missing: the line to judge, {user, text}')
  const newest = chatLine(o.newest, 'newest')
  if (!newest.text.trim()) throw new InputError('newest.text is empty')
  if (o.judge !== undefined && !(JUDGES as readonly unknown[]).includes(o.judge)) throw new InputError(`judge must be ${JUDGES.join(' or ')}`)
  const people = list(o.people, 'people', MAX_NAMES, person)
  const mentioned = list(o.mentioned, 'mentioned', MAX_NAMES, person)
  const rules = rulesOf(o.rules)
  return {
    newest,
    earlier: list(o.earlier, 'earlier', MAX_LINES, chatLine) ?? [],
    ...(people ? { people } : {}),
    ...(mentioned ? { mentioned } : {}),
    ...(o.workspace !== undefined ? { workspace: name(o.workspace, 'workspace') } : {}),
    ...(o.judge !== undefined ? { judge: o.judge as Judge } : {}),
    ...(o.bot !== undefined ? { bot: name(o.bot, 'bot') } : {}),
    ...(rules ? { rules } : {}),
  }
}

// ---------------------------------------------------------------- the judgement

export type JudgeHub = { cfg: HubConfig; p: Paths; bot: { username: string }; ws(name: string): Workspace | undefined }

/**
 * Which judge: the request's; else its workspace's trigger, when that has a judge; else
 * `decideApi.judge`; else the hub's trigger, when it has one; else Laya.
 */
export function judgeFor(cfg: HubConfig, w: Workspace | undefined, asked?: Judge): Judge {
  if (asked) return asked
  const t = w ? effective(cfg, w).trigger : undefined
  if (judged(t)) return t
  if (cfg.decideApi?.judge) return cfg.decideApi.judge
  return judged(cfg.trigger) ? cfg.trigger : 'laya'
}

/** Judge one line of a conversation (see the top of this file). Throws InputError, or the judge's error. */
export async function judgeLines(hub: JudgeHub, raw: unknown, fetchFn: typeof fetch = fetch): Promise<DecideResult> {
  const input = parseDecideInput(raw)
  const w = input.workspace ? hub.ws(input.workspace) : undefined
  if (input.workspace && (!w || w.unreadable)) throw new InputError(`no workspace ${input.workspace}`)
  const which = judgeFor(hub.cfg, w, input.judge)
  const bot = input.bot ?? (hub.bot.username || 'claude')
  const rules = input.rules ?? (w ? loadTrigger(w.dir).rules : parseTrigger(DEFAULT_TRIGGER_MD))
  const n = which === 'openrouter' ? hub.cfg.openrouter.messages : hub.cfg.laya.messages
  const o = {
    bot,
    rules,
    newest: input.newest,
    earlier: n > 0 ? input.earlier.slice(-n) : [],
    ...(input.people ? { people: input.people } : {}),
    mentioned: input.mentioned ?? mentionedNames(input.newest.text).map(user => ({ user })),
  }
  const t = Date.now()
  const v = which === 'openrouter' ? await judgeOpenRouter(openRouterCall(hub), o, fetchFn) : await judge(layaCall(hub), o, fetchFn)
  const model = which === 'openrouter' ? hub.cfg.openrouter.model : hub.cfg.laya.model
  return { ...v, judge: which, model, ms: Date.now() - t }
}

// ---------------------------------------------------------------- HTTP

export function decideKeyFile(p: Pick<Paths, 'dir'>): string {
  return join(p.dir, 'decide-key')
}

/** The endpoint's key, made (0600) when there is none. */
export function ensureDecideKey(p: Pick<Paths, 'dir'>): string {
  const f = decideKeyFile(p)
  if (!existsSync(f)) writeFileSync(f, randomBytes(32).toString('hex') + '\n', { mode: 0o600 })
  return readFileSync(f, 'utf8').trim()
}

function sameKey(got: string, want: string): boolean {
  const a = Buffer.from(got), b = Buffer.from(want)
  return a.length === b.length && timingSafeEqual(a, b)
}

const json = (status: number, body: unknown) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })

/** More routes on the same server (meetings.ts meetingRoutes), behind the same key; undefined: not one of them. */
export type ExtraRoutes = (req: Request, url: URL) => Promise<Response | undefined>

/** One HTTP request to the endpoint. */
export async function handleDecideRequest(req: Request, hub: JudgeHub, key: string, fetchFn: typeof fetch = fetch, extra?: ExtraRoutes): Promise<Response> {
  const url = new URL(req.url)
  if (req.method === 'GET' && url.pathname === '/health') return json(200, { ok: true })
  const auth = /^Bearer\s+(.+)$/i.exec(req.headers.get('authorization') ?? '')?.[1]?.trim()
  if (!auth || !sameKey(auth, key)) return json(401, { error: `send Authorization: Bearer <the key in ${decideKeyFile(hub.p)}>` })
  if (url.pathname !== '/v1/decide') {
    const r = extra ? await extra(req, url) : undefined
    return r ?? json(404, { error: 'POST /v1/decide' })
  }
  if (req.method !== 'POST') return json(405, { error: 'POST /v1/decide' })
  const body = await req.text()
  if (body.length > MAX_BODY) return json(413, { error: `at most ${MAX_BODY} bytes` })
  let raw: unknown
  try {
    raw = JSON.parse(body)
  } catch {
    return json(400, { error: 'the body is not JSON' })
  }
  try {
    return json(200, await judgeLines(hub, raw, fetchFn))
  } catch (err) {
    if (err instanceof InputError) return json(400, { error: err.message })
    log('decide', `judge failed: ${errMsg(err)}`)
    return json(502, { error: errMsg(err) })
  }
}

/** The HTTP endpoint while `decideApi` is set: started, moved to a new port, or stopped as the config says. */
export class DecideApi {
  private server?: ReturnType<typeof Bun.serve>
  private port?: number

  keep(hub: JudgeHub, extra?: ExtraRoutes): void {
    const want = hub.cfg.decideApi?.port
    if (want === this.port) return
    this.stop()
    if (!want) return
    try {
      const key = ensureDecideKey(hub.p)
      this.server = Bun.serve({ hostname: '127.0.0.1', port: want, fetch: req => handleDecideRequest(req, hub, key, fetch, extra) })
      this.port = want
      log('decide', `listening on http://127.0.0.1:${want}/v1/decide (key: ${decideKeyFile(hub.p)})`)
    } catch (err) {
      log('decide', `could not listen on 127.0.0.1:${want}: ${errMsg(err)}`)
    }
  }

  stop(): void {
    if (!this.server) return
    void this.server.stop(true)
    log('decide', `stopped listening on 127.0.0.1:${this.port}`)
    this.server = undefined
    this.port = undefined
  }

  get listening(): number | undefined {
    return this.port
  }
}
