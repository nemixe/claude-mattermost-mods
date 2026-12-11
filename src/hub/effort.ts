/**
 * The effort of each message to a solo thread session (threadMode "solo"), chosen
 * by the workspace's judge: Laya, or the model it reaches through OpenRouter
 * (trigger "laya" or "openrouter", trigger.ts).
 *
 * In router mode the router gives each task an effort and its worker runs at that
 * level (delegate). A solo thread has no router, so the judge that already reads the
 * thread for the trigger is asked one more question about each message from a person
 * or a scheduled job: how much work does it ask for? The hub holds the message until
 * the answer comes (a stopped session starts meanwhile), then writes the level to the
 * session's effort file, which session-mod applies to every main-loop model request:
 * the whole turn runs at it.
 *
 * - The judge chooses low, medium, high or xhigh. max is never chosen for a person.
 * - A busy session (mid-turn) is only raised: a "thanks" doesn't slow the work in hand.
 * - When the judge can't answer, the message goes in at the level the session has,
 *   and the judge isn't asked again for a minute, so no message waits on a judge
 *   that is down.
 * - With any other trigger the session runs at its own level (workerModel's default,
 *   or --effort in workerArgs).
 */

import type { MMPost } from './mattermost'
import { judged } from './config'
import type { Hub } from './hub'
import { askLaya, buildState, type Answers, type ChatLine, type Person } from './laya'
import { apiOf, chatContent, decisions, type OpenRouterCall, type OpenRouterConfig } from './openrouter'
import { layaCall, line, openRouterCall, thread } from './trigger'
import { effective, type Workspace } from './workspaces'
import { errMsg, log } from '../shared/util'

/** The levels a judge chooses from, lowest first. */
export const JUDGED_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const
export type JudgedEffort = (typeof JUDGED_EFFORTS)[number]

/** Each level as an answer (an option holds at most 48 of Laya's tokens). */
export const EFFORT_CRITERIA: Record<JudgedEffort, string> = {
  low: 'Little: a greeting, thanks, a yes or no, a quick fact or status.',
  medium: 'Some: a question about code or docs, a lookup, a small change.',
  high: 'Real work: a bug to fix, a feature, several files, tests to run.',
  xhigh: 'Hard work: a design, a migration, a tricky bug, a deep review.',
}

/** What the judge reads: the thread as Laya reads it (laya.ts buildState), the message last. */
export type EffortInput = { bot: string; newest: ChatLine; earlier: ChatLine[]; people?: Person[] }

/** What a message is, for the judge: a person's post (its thread is read too), or a scheduled job's instruction. */
export type EffortSource = { post: MMPost } | { job: string }

export type EffortVerdict = { level: JudgedEffort; p: number; by: string }

/** The one question, as Laya and OpenRouter's decision models take it. */
export function effortQuestion(bot: string): Record<string, unknown> {
  return { type: 'choice', instructions: `How much work does the last message (marked >>) ask of @${bot}, the AI assistant?`, criteria: EFFORT_CRITERIA }
}

/** The /v1/systemone request (Laya), and the Decisions request less keep_alive. */
export function buildEffortRequest(o: EffortInput & { model: string }): Record<string, unknown> {
  return { model: o.model, state: buildState(o.bot, o.newest, o.earlier, o.people), questions: { effort: effortQuestion(o.bot) }, keep_alive: '30m' }
}

/** The likeliest level in the answers. Throws when there is none (a refusal, say). */
export function effortFrom(answers: Answers): { level: JudgedEffort; p: number } {
  const probs = answers.effort?.probabilities
  let best: { level: JudgedEffort; p: number } | undefined
  for (const level of JUDGED_EFFORTS) {
    const p = probs?.[level]
    if (typeof p === 'number' && Number.isFinite(p) && (!best || p > best.p)) best = { level, p }
  }
  if (!best) throw new Error('no answer about effort in the reply')
  return best
}

/** The chat/completions request for a chat model: the thread, and a schema with the level. */
export function buildEffortChatRequest(cfg: OpenRouterConfig, o: EffortInput): Record<string, unknown> {
  const levels = JUDGED_EFFORTS.map(l => `- ${l}: ${EFFORT_CRITERIA[l]}`).join('\n')
  const system = `You decide how much effort an AI assistant, @${o.bot}, should spend on the newest message in a Mattermost thread: how hard it thinks before acting. It is a coding agent that does the work itself (reads and changes code, runs commands and tests).
You get the thread: who is in it, the earlier messages oldest first, and the newest message, marked ">>". Judge the newest message in the light of the thread ("yes, do it" can start a big change). Messages may be in any language.
Levels:
${levels}
Reply with the JSON object only.`
  return {
    model: cfg.model,
    messages: [{ role: 'system', content: system }, { role: 'user', content: `Thread:\n${buildState(o.bot, o.newest, o.earlier, o.people)}` }],
    temperature: 0,
    max_tokens: 50,
    response_format: { type: 'json_schema', json_schema: { name: 'effort', strict: true, schema: { type: 'object', properties: { effort: { type: 'string', enum: [...JUDGED_EFFORTS] } }, required: ['effort'], additionalProperties: false } } },
    provider: { require_parameters: true, data_collection: cfg.dataCollection },
    ...(cfg.reasoningEffort ? { reasoning: { effort: cfg.reasoningEffort, exclude: true } } : {}),
  }
}

/** The level in a chat model's reply, also in a code fence or with words around it. */
export function parseEffort(content: unknown): JudgedEffort {
  const text = typeof content === 'string' ? content : JSON.stringify(content ?? '')
  const m = /"effort"\s*:\s*"(\w+)"/.exec(text)
  const level = m?.[1]?.toLowerCase()
  if (!level || !(JUDGED_EFFORTS as readonly string[]).includes(level)) throw new Error(`no effort in the model's reply (${text.slice(0, 80)})`)
  return level as JudgedEffort
}

/** Ask Laya. Throws on any failure. */
export async function judgeEffortLaya(cfg: Parameters<typeof askLaya>[0] & { model: string }, o: EffortInput, fetchFn: typeof fetch = fetch): Promise<EffortVerdict> {
  return { ...effortFrom(await askLaya(cfg, buildEffortRequest({ ...o, model: cfg.model }), fetchFn)), by: 'Laya' }
}

/** Ask the OpenRouter model, on the API it answers on. Throws on any failure. */
export async function judgeEffortOpenRouter(cfg: OpenRouterCall, o: EffortInput, fetchFn: typeof fetch = fetch): Promise<EffortVerdict> {
  if ((await apiOf(cfg, fetchFn)) === 'decisions') {
    const { keep_alive: _, ...body } = buildEffortRequest({ ...o, model: cfg.model })
    const answers = await decisions(cfg, { ...body, provider: { data_collection: cfg.dataCollection } }, fetchFn)
    return { ...effortFrom(answers as Answers), by: cfg.model }
  }
  return { level: parseEffort(await chatContent(cfg, buildEffortChatRequest(cfg, o), fetchFn)), p: 1, by: cfg.model }
}

// ---------------------------------------------------------------- in the hub

/** After a failure, the judge isn't asked about effort until then (per hub). */
const pausedUntil = new WeakMap<Hub, number>()
export const PAUSE_MS = 60_000

/**
 * Whether the hub picks the effort of a message to this session: a solo thread
 * session in a workspace whose trigger has a judge, while that judge isn't resting
 * after a failure.
 */
export function judgesEffort(hub: Hub, key: string, now = Date.now()): Workspace | undefined {
  const row = hub.store.session(key)
  if (!row || row.role !== 'router' || !row.solo) return undefined
  const w = hub.ws(row.workspace)
  if (!w || !judged(effective(hub.cfg, w).trigger)) return undefined
  return now < (pausedUntil.get(hub) ?? 0) ? undefined : w
}

/** Ask the workspace's judge how much effort the message needs. undefined: it couldn't say (the session keeps its level). */
export async function judgeEffort(hub: Hub, w: Workspace, src: EffortSource): Promise<EffortVerdict | undefined> {
  const viaOpenRouter = effective(hub.cfg, w).trigger === 'openrouter'
  try {
    let input: EffortInput
    if ('post' in src) {
      const { earlier, people } = await thread(hub, src.post, viaOpenRouter ? hub.cfg.openrouter.messages : hub.cfg.laya.messages)
      input = { bot: hub.bot.username, newest: await line(hub, src.post), earlier, people }
    } else {
      input = { bot: hub.bot.username, newest: { user: 'scheduled-job', text: src.job }, earlier: [] }
    }
    return viaOpenRouter ? await judgeEffortOpenRouter(openRouterCall(hub), input) : await judgeEffortLaya(layaCall(hub), input)
  } catch (err) {
    pausedUntil.set(hub, Date.now() + PAUSE_MS)
    log('effort', `${w.name}: ${viaOpenRouter ? hub.cfg.openrouter.model : 'Laya'} couldn't choose an effort (${errMsg(err)}): messages keep their session's level, and it isn't asked for a minute`)
    return undefined
  }
}

/** Where `level` ranks among the levels (the session's own, unknown, counts as medium). */
export function rank(level: string | undefined): number {
  const i = (JUDGED_EFFORTS as readonly string[]).indexOf(level ?? 'medium')
  return i < 0 ? JUDGED_EFFORTS.length : i // max ranks above them all
}

/** The level to set: the judge's, except that a busy session is never lowered. undefined: leave it. */
export function nextEffort(current: string | undefined, judgedLevel: JudgedEffort, busy: boolean): JudgedEffort | undefined {
  if (judgedLevel === current) return undefined
  if (busy && rank(judgedLevel) <= rank(current)) return undefined
  return judgedLevel
}
