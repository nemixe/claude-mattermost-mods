/** config.json — hub-wide defaults. Edited by /mattermost-hub:configure; re-read on use. */

import { isAgent, type Agent } from '../shared/ipc'
import { expandHome } from '../shared/paths'
import { DEFAULT_LAYA, type LayaConfig } from './laya'
import { DEFAULT_OPENROUTER, type OpenRouterConfig } from './openrouter'
import { readJson } from '../shared/util'

export type IdleMinutes = { router: number; worker: number }

/**
 * What makes the bot take a post in a workspace's channels (DMs always reach it):
 * - `mention` (default): an @mention starts a thread; every reply in the bot's threads reaches it.
 * - `mention-only`: only posts that @mention the bot reach it, replies in its threads too.
 * - `laya`: a mention starts or follows a thread; Laya judges the replies without one (laya.ts).
 * - `openrouter`: the same, with a hosted model through OpenRouter as the judge (openrouter.ts).
 */
export const TRIGGERS = ['mention', 'mention-only', 'laya', 'openrouter'] as const
export type Trigger = (typeof TRIGGERS)[number]

export function isTrigger(x: unknown): x is Trigger {
  return (TRIGGERS as readonly unknown[]).includes(x)
}

/**
 * Who answers a thread and does its work:
 * - `router` (default): a read-only router (routerModel) answers, and hands anything that
 *   changes files or runs commands to the workspace's pool of workers (workerModel).
 * - `solo`: no router. One session per thread (workerModel, full tools, its own worktrees)
 *   answers and does the work itself, so a request costs one session instead of two.
 * A thread keeps the mode it started with; a change applies to new threads.
 */
export const THREAD_MODES = ['router', 'solo'] as const
export type ThreadMode = (typeof THREAD_MODES)[number]

export function isThreadMode(x: unknown): x is ThreadMode {
  return (THREAD_MODES as readonly unknown[]).includes(x)
}

/** Triggers where the bot follows threads and a model judges the replies without a mention. */
export function judged(t: Trigger | undefined): t is 'laya' | 'openrouter' {
  return t === 'laya' || t === 'openrouter'
}

/** The judge's name, for people and sessions. */
export function judgeName(t: Trigger | undefined): string {
  return t === 'openrouter' ? 'the OpenRouter model' : 'Laya'
}

/** The judges a request to the decide endpoint may name (decideapi.ts). */
export const JUDGES = ['laya', 'openrouter'] as const
export type Judge = (typeof JUDGES)[number]

export const DEFAULT_DECIDE_PORT = 8789

/** `decideApi` in config.json: the decide endpoint's port, and the judge for requests that name neither one nor a workspace. */
export type DecideApiConfig = { port: number; judge?: Judge }

/** A usable `decideApi`, else undefined (the endpoint stays off). */
export function decideApiOf(raw: unknown): DecideApiConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  const port = r.port === undefined ? DEFAULT_DECIDE_PORT : r.port
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return undefined
  return { port, ...((JUDGES as readonly unknown[]).includes(r.judge) ? { judge: r.judge as Judge } : {}) }
}

/** Live meetings joined from threads (meetings.ts). */
export type MeetingsConfig = {
  /** End a meeting after this many minutes without a caption. */
  idleEndMinutes: number
  /** End a joined meeting that sent no caption at all within this many minutes. */
  startWaitMinutes: number
  /** End any meeting after this many hours. */
  maxHours: number
  /** Lines before the newest that the router is handed with it. */
  contextLines: number
  /** Who reads the captions: "ego-browser" (the hub runs it, capture.ts), or "off" (another source sends them). */
  capture: 'off' | 'ego-browser'
  /** The ego-browser command (default: on the hub's PATH). */
  egoBrowserBin?: string
  /** CSS selectors for Meet's captions, when its page changed (capture.ts). */
  captionSelectors?: { region?: string; block?: string; speaker?: string; text?: string }
  /** Log the first caption blocks the capture reads. */
  captureDebug?: boolean
  /**
   * Names people call the assistant by in meetings, besides its username: words captions
   * get right. A line with one goes to the router without the judge.
   */
  callNames?: string[]
}

export const DEFAULT_MEETINGS: MeetingsConfig = { idleEndMinutes: 15, startWaitMinutes: 60, maxHours: 8, contextLines: 12, capture: 'off' }

export type HubConfig = {
  workspacesDir: string
  routerModel: string
  workerModel: string
  /** Extra args for routers, e.g. ["--effort","low"]. */
  routerArgs: string[]
  workerArgs: string[]
  workerPermissionMode: string
  /**
   * The CLI every session runs — routers, workers, solo thread and meeting sessions:
   * "claude" (Claude Code, default), "codex" (OpenAI's Codex, driven through its
   * app-server: src/codex/driver.ts), "antigravity" (Google's Antigravity CLI, agy,
   * driven through its ACP server: src/antigravity/driver.ts) or "opencode" (OpenCode,
   * driven through its ACP server: src/opencode/driver.ts). A session made under
   * another starts anew on this one. (Read from `workerAgent` too, its name before.)
   */
  agent: Agent
  /** The model every Codex session uses; unset: Codex's own default (its config.toml). */
  codexModel?: string
  /** The model every Antigravity session uses (as `agy models` names it); unset: agy's own default. */
  antigravityModel?: string
  /** The model every OpenCode session uses (provider/model, as `opencode models` names it); unset: OpenCode's own default. */
  opencodeModel?: string
  idleMinutes: IdleMinutes
  maxLiveRouters: number
  maxLiveWorkers: number
  maxWorkersPerWorkspace: number
  /**
   * Where workers' reports go: "router" (default) — to the thread's router, which tells
   * people what matters; "thread" — workers post in the thread themselves.
   */
  workerReports: 'router' | 'thread'
  /** Post "💤 closed after Nm idle" in the thread when a session auto-closes. */
  announceClose: boolean
  /**
   * Hours a worker may go without activity before it gets a cleanup job: its own
   * session stops what it left running and removes containers, images, build output
   * and dependencies from its worktrees. 0 = never.
   */
  cleanupHours: number
  /**
   * A DM from a chat not connected to a workspace gets the person a workspace of their
   * own, personal-<user id>, instead of the "which workspace?" question. Default true.
   */
  personalWorkspaces: boolean
  /**
   * Other AI agents' commands on this machine (lowercase). A worker's Bash command that
   * runs one is denied unless a person in its thread named that agent. [] allows them.
   */
  otherAgents: string[]
  /** Minutes without a hook event before a busy worker is flagged. */
  busyWatchdogMinutes: number
  claudeBin?: string
  /** The codex CLI for Codex sessions; unset: `codex` on PATH. */
  codexBin?: string
  /** The agy CLI for Antigravity sessions; unset: `agy` on PATH. */
  antigravityBin?: string
  /** The opencode CLI for OpenCode sessions; unset: `opencode` on PATH. */
  opencodeBin?: string
  bunBin?: string
  gitBin?: string
  /** PATH for spawned sessions (recorded from the login shell at configure/install time). */
  path?: string
  /**
   * The bot's personality (who it is, how it sounds) for workspaces without a ROUTER.md
   * (prompts.ts personalityOf). Default: none, each role's built-in way of working alone.
   */
  routerPersona?: string
  /** Router auto-compact window (tokens); undefined = Claude Code default. */
  routerAutocompact?: number
  /** Plugins to switch off in spawned sessions (belt and braces; setting-sources already skips user plugins). */
  disablePlugins: string[]
  /** tmux socket name (`tmux -L <name>`). */
  tmuxSocket: string
  /**
   * Hub-wide provider chain, in fallback order (names from providers.json, or
   * "default": the hub's own login). Workspaces without their own list use it.
   * Unset: ["default"].
   */
  providers?: string[]
  /** Minutes a failed provider rests before it is tried again, by fault (providers.ts COOLDOWN_MINUTES). */
  providerCooldownMinutes?: Partial<Record<'auth' | 'quota' | 'rate_limit' | 'errors' | 'channels', number>>
  /**
   * For workspaces without their own `trigger`: "mention" (a mention starts a thread;
   * every reply in it reaches the bot) or "laya" (the bot follows a thread from a
   * mention until it is unfollowed; meanwhile Laya judges replies without one).
   */
  trigger: Trigger
  /** For workspaces without their own `threadMode`: "router" (default) or "solo" (no router; see THREAD_MODES). */
  threadMode: ThreadMode
  /**
   * Triggers "laya" and "openrouter": the hub stops following a thread by itself once
   * this many posts went by since the bot's last post there. A mention follows it
   * again. 0 (default): never; only when a person asks its router to, or an owner sends !unfollow.
   */
  unfollowAfter: number
  /** Where Laya runs and how it decides (laya.ts DEFAULT_LAYA). */
  laya: LayaConfig
  /** The OpenRouter judge for trigger "openrouter" (openrouter.ts DEFAULT_OPENROUTER); its key is OPENROUTER_API_KEY in .env. */
  openrouter: OpenRouterConfig
  /**
   * The decide endpoint (decideapi.ts): the same judge, over HTTP on 127.0.0.1, for
   * conversations outside Mattermost (a meeting's live captions). Unset: off.
   */
  decideApi?: DecideApiConfig
  /** Live meetings joined from threads (meetings.ts): when one counts as ended, and how much the router is handed. */
  meetings: MeetingsConfig
}

export const DEFAULT_CONFIG: HubConfig = {
  workspacesDir: '~/claude-workspaces',
  routerModel: 'sonnet',
  workerModel: 'opus',
  routerArgs: ['--effort', 'low'],
  workerArgs: [],
  workerPermissionMode: 'acceptEdits',
  agent: 'claude',
  idleMinutes: { router: 30, worker: 120 },
  maxLiveRouters: 6,
  maxLiveWorkers: 4,
  maxWorkersPerWorkspace: 6,
  workerReports: 'router',
  announceClose: false,
  cleanupHours: 24,
  personalWorkspaces: true,
  otherAgents: ['hermes', 'hermes-agent', 'codex', 'gemini', 'opencode', 'aider', 'openclaw', 'cursor-agent', 'qwen', 'agy'],
  busyWatchdogMinutes: 30,
  disablePlugins: [],
  tmuxSocket: 'mmhub',
  trigger: 'mention',
  threadMode: 'router',
  unfollowAfter: 0,
  laya: DEFAULT_LAYA,
  openrouter: DEFAULT_OPENROUTER,
  meetings: DEFAULT_MEETINGS,
}

export function loadConfig(file: string): HubConfig {
  const raw = readJson<Partial<HubConfig>>(file, () => ({}))
  return {
    ...DEFAULT_CONFIG,
    ...raw,
    idleMinutes: { ...DEFAULT_CONFIG.idleMinutes, ...(raw.idleMinutes ?? {}) },
    workspacesDir: expandHome(raw.workspacesDir ?? DEFAULT_CONFIG.workspacesDir),
    workerReports: raw.workerReports === 'thread' ? 'thread' : 'router',
    providers: Array.isArray(raw.providers) ? raw.providers.filter((n): n is string => typeof n === 'string') : undefined,
    trigger: isTrigger(raw.trigger) ? raw.trigger : 'mention',
    threadMode: isThreadMode(raw.threadMode) ? raw.threadMode : DEFAULT_CONFIG.threadMode,
    agent: isAgent(raw.agent) ? raw.agent : isAgent((raw as { workerAgent?: unknown }).workerAgent) ? (raw as { workerAgent: Agent }).workerAgent : DEFAULT_CONFIG.agent,
    codexModel: typeof raw.codexModel === 'string' && raw.codexModel.trim() ? raw.codexModel.trim() : undefined,
    antigravityModel: typeof raw.antigravityModel === 'string' && raw.antigravityModel.trim() ? raw.antigravityModel.trim() : undefined,
    opencodeModel: typeof raw.opencodeModel === 'string' && raw.opencodeModel.trim() ? raw.opencodeModel.trim() : undefined,
    unfollowAfter: typeof raw.unfollowAfter === 'number' && raw.unfollowAfter >= 0 ? Math.floor(raw.unfollowAfter) : DEFAULT_CONFIG.unfollowAfter,
    cleanupHours: hours(raw.cleanupHours) ?? DEFAULT_CONFIG.cleanupHours,
    personalWorkspaces: raw.personalWorkspaces !== false,
    otherAgents: Array.isArray(raw.otherAgents)
      ? raw.otherAgents.filter((n): n is string => typeof n === 'string' && !!n.trim()).map(n => n.trim().toLowerCase())
      : DEFAULT_CONFIG.otherAgents,
    laya: { ...DEFAULT_LAYA, ...(raw.laya ?? {}) },
    openrouter: { ...DEFAULT_OPENROUTER, ...(raw.openrouter ?? {}) },
    decideApi: decideApiOf(raw.decideApi),
    meetings: meetingsOf(raw.meetings),
  }
}

/** `meetings`, each setting a positive number or its default. */
function meetingsOf(raw: unknown): MeetingsConfig {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const out: MeetingsConfig = { ...DEFAULT_MEETINGS }
  for (const k of ['idleEndMinutes', 'startWaitMinutes', 'maxHours', 'contextLines'] as const) {
    const v = r[k]
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) out[k] = k === 'contextLines' ? Math.min(50, Math.floor(v)) : v
  }
  if (r.capture === 'ego-browser') out.capture = 'ego-browser'
  if (typeof r.egoBrowserBin === 'string' && r.egoBrowserBin.trim()) out.egoBrowserBin = expandHome(r.egoBrowserBin.trim())
  if (r.captionSelectors && typeof r.captionSelectors === 'object') {
    const sel = Object.fromEntries(Object.entries(r.captionSelectors as Record<string, unknown>)
      .filter(([k, v]) => ['region', 'block', 'speaker', 'text'].includes(k) && typeof v === 'string' && v.trim()))
    if (Object.keys(sel).length) out.captionSelectors = sel
  }
  if (r.captureDebug === true) out.captureDebug = true
  if (Array.isArray(r.callNames)) {
    const names = [...new Set(r.callNames.filter((x): x is string => typeof x === 'string').map(x => x.trim().toLowerCase()).filter(x => x && x.length <= 40))].slice(0, 10)
    if (names.length) out.callNames = names
  }
  return out
}

/** A number of hours ≥ 0 (cleanupHours), else undefined. */
export function hours(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined
}
