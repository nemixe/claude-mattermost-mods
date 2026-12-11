/**
 * The capture source for live meetings (meetings.ts): ego browser, run by the hub.
 *
 * With `meetings.capture: "ego-browser"`, joining a meeting from a thread also starts
 * its capture: a script (capture/tracker.ts + capture/main.js) run as
 * `ego-browser nodejs < <state>/meetings/<code>.capture.mjs` in the hub's tmux session
 * mmhub-meet-<code>, a process of its own that outlives sessions and hub restarts. It
 * drives the user's ego browser, signed in to their Google account: it joins with
 * microphone and camera off (asking to join when the host must let it in), turns
 * captions on, and sends each caption to the hub's local API once it settles. It
 * reports how it is going (POST …/status: the router hears when it is following the
 * meeting, and of any problem), and ends the meeting when the page says it ended or its
 * tab is gone. When the hub ends it first (leave_meeting, no captions for a while), the
 * script sees that within seconds, leaves the call and closes its task space; the sweep
 * kills a session still there two minutes later.
 *
 * The script holds the local API's key, so its file is 0600; the key is never in argv.
 * Its output goes to <state>/meetings/<code>.capture.log. A capture that dies without
 * ending the meeting is started again by the sweep, at most MAX_STARTS times.
 *
 * Meet's captions are read from the page: the region whose label says captions, one
 * block per speaker turn, the speaker's name on its first line. When Meet changes its
 * page, `meetings.captionSelectors` ({region, block, speaker, text}, CSS) override that
 * without a new release; `meetings.captureDebug` logs the first blocks read.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { Paths } from '../shared/paths'
import { errMsg, log } from '../shared/util'
import type { HubConfig } from './config'
import { ensureDecideKey } from './decideapi'
import type { Tmux } from './tmux'

export const CAPTURE_PREFIX = 'mmhub-meet-'
/** A capture that reached the hub this recently is running, tmux session or not. */
export const ALIVE_WITHIN_MS = 30_000
export const MAX_STARTS = 3
/** A capture that died sooner than this after a start waits this long before the next. */
const RESTART_AFTER_MS = 60_000
/** A capture still running this long after its meeting ended is stopped. */
export const KILL_AFTER_MS = 120_000

export type CaptionSelectors = { region?: string; block?: string; speaker?: string; text?: string }

/** What the capture script is given (main.js CFG). */
export type CaptureConfig = {
  code: string
  url: string
  api: string
  key: string
  space: string
  pollMs: number
  settleMs: number
  joinWaitMs: number
  selectors: CaptionSelectors
  debug: boolean
  /** This start of the capture (see startCapture). */
  run: number
}

/** How a capture is going, as the meeting row keeps it. */
export type CaptureState = { starts: number; startedAt: number; state: string; detail?: string; at: number; announced?: boolean }

export function captureSession(code: string): string {
  return `${CAPTURE_PREFIX}${code}`
}

export function captureFiles(p: Pick<Paths, 'dir'>, code: string) {
  const dir = join(p.dir, 'meetings')
  return { dir, script: join(dir, `${code}.capture.mjs`), log: join(dir, `${code}.capture.log`) }
}

let tracker: string | undefined

/** The script ego browser runs: the tracker (transpiled, exports dropped), then main.js with its config. */
export function buildCaptureScript(c: CaptureConfig): string {
  tracker ??= new Bun.Transpiler({ loader: 'ts' })
    .transformSync(readFileSync(join(import.meta.dir, 'capture', 'tracker.ts'), 'utf8'))
    .replace(/^export\s+/gm, '')
  const main = readFileSync(join(import.meta.dir, 'capture', 'main.js'), 'utf8')
  if (!main.includes('/*CONFIG*/null')) throw new Error('capture/main.js has no /*CONFIG*/null to fill in')
  return `// Written by the Mattermost hub (src/hub/capture.ts) for meeting ${c.code}. Holds the hub's local API key: keep it private.\n${tracker}\n${main.replace('/*CONFIG*/null', () => JSON.stringify(c))}`
}

/** The ego lite app, and the switch that lets a tab be shared with no dialog (meeting_present). */
export const EGO_APP = 'ego lite'
export const EGO_SHARE_SWITCH = '--auto-select-tab-capture-source-by-title'
/** The title marker `mmhub ego restart` starts ego lite with. */
export const SHARE_MARKER = 'mmhub-share'

/** ego lite's running main process, if any: the command line `ps` shows for it. */
export function egoProcess(ps: () => string = () => Bun.spawnSync(['ps', '-axo', 'command']).stdout.toString()): string | null {
  return ps().split('\n').find(l => l.includes(`${EGO_APP}.app/Contents/MacOS/${EGO_APP}`)) ?? null
}

/** The title marker ego lite runs with (it shares that tab with no dialog), or null. */
export function egoShareMarker(line: string | null = egoProcess()): string | null {
  const m = line ? new RegExp(`${EGO_SHARE_SWITCH}=(\\S+)`).exec(line) : null
  return m ? m[1]! : null
}

/** The ego-browser command: `meetings.egoBrowserBin`, else on the hub's PATH. */
export function egoBrowserBin(cfg: HubConfig): string | undefined {
  if (cfg.meetings.egoBrowserBin) return existsSync(cfg.meetings.egoBrowserBin) ? cfg.meetings.egoBrowserBin : undefined
  return Bun.which('ego-browser', { PATH: cfg.path ?? process.env.PATH ?? '/usr/bin:/bin' }) ?? undefined
}

export type CaptureHub = { cfg: HubConfig; p: Paths; tmux: Pick<Tmux, 'newSession' | 'has' | 'kill'> }

/** Why the hub can't capture now, or undefined when it can. */
export function captureUnavailable(hub: Pick<CaptureHub, 'cfg'>): string | undefined {
  if (hub.cfg.meetings.capture !== 'ego-browser') return 'meeting capture is off (mmhub meeting capture ego-browser)'
  if (!hub.cfg.decideApi) return "the hub's local API is off (mmhub decide on)"
  if (!egoBrowserBin(hub.cfg)) return 'ego-browser was not found on the hub\'s PATH (set meetings.egoBrowserBin in config.json)'
  return undefined
}

/** Start the capture of a meeting (a running one is left alone). Throws with why it can't. */
/**
 * `run` tells this start from earlier ones: a script outlives its tmux session (ego runs
 * it, and killing the CLI doesn't stop it), so the hub refuses an older run's requests
 * and that run exits. Callers save it as the meeting's `capture.startedAt`.
 */
export async function startCapture(hub: CaptureHub, m: { code: string; url: string }, run = Date.now()): Promise<'started' | 'running'> {
  const why = captureUnavailable(hub)
  if (why) throw new Error(why)
  const name = captureSession(m.code)
  if (await hub.tmux.has(name)) return 'running'
  const f = captureFiles(hub.p, m.code)
  mkdirSync(f.dir, { recursive: true, mode: 0o700 })
  const c = hub.cfg.meetings
  writeFileSync(f.script, buildCaptureScript({
    code: m.code,
    url: m.url,
    api: `http://127.0.0.1:${hub.cfg.decideApi!.port}`,
    key: ensureDecideKey(hub.p),
    space: `mmhub meeting ${m.code}`,
    pollMs: 700,
    settleMs: 3000,
    joinWaitMs: c.startWaitMinutes * 60_000,
    selectors: c.captionSelectors ?? {},
    debug: !!c.captureDebug,
    run,
  }), { mode: 0o600 })
  // The script comes on stdin ($2); output is appended to the log ($3). Only paths are in argv.
  await hub.tmux.newSession({ name, cwd: f.dir, argv: ['/bin/sh', '-c', 'exec "$1" nodejs < "$2" >> "$3" 2>&1', 'mmhub-meet', egoBrowserBin(hub.cfg)!, f.script, f.log] })
  log('meeting', `${m.code}: capture started in tmux ${name} (log ${f.log})`)
  return 'started'
}

export async function stopCapture(hub: Pick<CaptureHub, 'tmux'>, code: string): Promise<boolean> {
  const name = captureSession(code)
  if (!(await hub.tmux.has(name))) return false
  await hub.tmux.kill(name)
  log('meeting', `${code}: capture stopped`)
  return true
}

/**
 * Keep a capture where its meeting needs one: start one that died without ending the
 * meeting (at most MAX_STARTS starts), stop one still running after its meeting ended.
 * Returns what it did, for the log and tests.
 */
export async function keepCapture(
  hub: CaptureHub,
  m: { code: string; url: string; status: 'live' | 'ended'; endedAt?: number; capture?: CaptureState },
  now = Date.now(),
  /** When the capture last reached the hub (it polls every few seconds). */
  seenAt?: number,
): Promise<'started' | 'stopped' | 'gave up' | undefined> {
  if (!m.capture) return undefined // never captured by the hub (another source sends the lines)
  if (m.status === 'ended') {
    if (m.endedAt !== undefined && now - m.endedAt >= KILL_AFTER_MS && now - m.endedAt < 3_600_000) return (await stopCapture(hub, m.code)) ? 'stopped' : undefined
    return undefined
  }
  if (await hub.tmux.has(captureSession(m.code))) return undefined
  // Its tmux session is gone, but ego may still run the script: alive while it calls in.
  if (seenAt !== undefined && now - seenAt < ALIVE_WITHIN_MS) return undefined
  if (now - m.capture.startedAt < RESTART_AFTER_MS) return undefined
  if (m.capture.starts >= MAX_STARTS) return m.capture.state === 'gave up' ? undefined : 'gave up'
  try {
    await startCapture(hub, m, now)
    return 'started'
  } catch (err) {
    log('meeting', `${m.code}: capture could not start again: ${errMsg(err)}`)
    return undefined
  }
}
