/**
 * Control ops from `mmhub` (and so from the panel mod): session new / stop / wake /
 * restart / pin / unpin, scheduled jobs, status, reload, shutdown. Answers are
 * `{ok, message}`.
 */

import { SESSION_KEY_RE } from '../shared/snapshot'
import { errMsg } from '../shared/util'
import { InputError, judgeLines } from './decideapi'
import { endMeeting, meetCode, meetings, meetingsText, restartCapture } from './meetings'
import type { Hub } from './hub'
import { addJob, getJob, jobsText, jobText, onChain, removeJob, runNow, setPaused } from './jobs'
import { isLive } from './lifecycle'

export type ControlResult = { ok: boolean; message: string; data?: unknown }

export async function control(hub: Hub, op: string, args: Record<string, unknown>, shutdown: () => void): Promise<ControlResult> {
  switch (op) {
    case 'ping':
      return { ok: true, message: `hub ${hub.deps.version} running (pid ${process.pid})` }
    case 'status':
      return { ok: true, message: 'ok', data: hub.snapshot() }
    case 'reload': {
      const unread = hub.reloadConfig()
      if (unread) return { ok: false, message: `config not reloaded: ${unread}` }
      // Changed provider chains: live sessions move over (after their current turn).
      const moved = await hub.enqueue(() => hub.rebalanceProviders())
      // A changed agent (config.json or a workspace's): live sessions move to it (after their current turn).
      const switched = await hub.enqueue(() => hub.rebalanceAgents())
      await hub.enqueue(() => hub.keepLaya()) // laya-serve switched on, or its port changed
      hub.keepLocalApi() // the decide endpoint switched on or off, or moved
      hub.status.write()
      return { ok: true, message: `config reloaded${moved ? `; ${moved} session${moved === 1 ? '' : 's'} moving to another provider` : ''}${switched ? `; ${switched} session${switched === 1 ? '' : 's'} moving to another agent` : ''}` }
    }
    case 'provider': {
      // reset: forget a provider's failures (it was fixed) · changed: providers.json or a chain changed
      // check: is it signed in, as its sessions see it (off the chain: it takes seconds)
      const sub = String(args.op ?? '')
      const name = String(args.name ?? '')
      if (sub === 'check') {
        try {
          const a = await hub.authStatus(name)
          return { ok: true, message: a.text, data: { loggedIn: a.loggedIn } }
        } catch (err) {
          return { ok: false, message: errMsg(err) }
        }
      }
      if (sub !== 'reset' && sub !== 'changed') return { ok: false, message: `unknown provider op ${sub.slice(0, 20)} (reset|changed|check)` }
      const res = await hub.enqueue(async (): Promise<ControlResult> => {
        hub.reloadConfig()
        const had = sub === 'reset' ? hub.resetProvider(name) : false
        const moved = await hub.rebalanceProviders()
        const what = sub === 'reset' ? (had ? `${name}: failures forgotten` : `${name} had no failures`) : 'providers re-read'
        return { ok: true, message: `${what}${moved ? `; ${moved} session${moved === 1 ? '' : 's'} moving to another provider` : ''}` }
      })
      hub.status.write()
      return res
    }
    case 'decide': {
      // One line judged by the hub's judge (decideapi.ts), off the chain: it only reads.
      try {
        const v = await judgeLines(hub, args)
        return { ok: true, message: `${v.yes ? 'for the assistant' : 'not for the assistant'}: ${v.p.toFixed(2)} by ${v.why} (${v.judge}, ${v.model}, ${v.ms} ms)`, data: v }
      } catch (err) {
        return { ok: false, message: `${err instanceof InputError ? '' : 'the judge failed: '}${errMsg(err)}` }
      }
    }
    case 'meeting': {
      const sub = String(args.op ?? 'list')
      if (sub === 'list') return { ok: true, message: meetingsText(hub, args.all !== true), data: meetings(hub) }
      if (sub !== 'end' && sub !== 'recapture') return { ok: false, message: `unknown meeting op ${sub.slice(0, 20)} (list|end|recapture)` }
      const code = meetCode(String(args.code ?? ''))
      if (!code) return { ok: false, message: 'which meeting? mmhub meeting end <code|link>' }
      if (sub === 'recapture') {
        return hub.enqueue(() => restartCapture(hub, code)).then(
          m => ({ ok: true, message: `meeting ${code}: capture started again (start ${m.capture!.starts}); it takes over the tab in the call` }),
          (err): ControlResult => ({ ok: false, message: errMsg(err) }),
        )
      }
      const m = await hub.enqueue(() => endMeeting(hub, code, 'ended by an owner (mmhub meeting end)'))
      if (!m) return { ok: false, message: `meeting ${code} was never joined` }
      return { ok: true, message: `meeting ${code}: ${m.status}${m.endReason ? ` (${m.endReason})` : ''}; transcript ${m.file}` }
    }
    case 'cron':
      return onChain(hub, () => cron(hub, args)).catch((err): ControlResult => ({ ok: false, message: errMsg(err) }))
    case 'shutdown':
      setTimeout(shutdown, 100)
      return { ok: true, message: 'hub stopping (sessions keep running and are adopted at next start)' }
    case 'session': {
      const sub = String(args.op ?? '')
      const key = String(args.key ?? '')
      const now = args.now === true
      if (sub === 'new') {
        // A direct session in a workspace: an owner works with it by hand in its terminal.
        const name = String(args.workspace ?? '')
        if (!name) return { ok: false, message: 'which workspace? mmhub session new <workspace>' }
        const res = await hub.enqueue(() => hub.newDirectSession(name))
        hub.status.write()
        return { ok: res.ok, message: res.message, ...(res.key ? { data: { key: res.key } } : {}) }
      }
      if (sub === 'restart' && (key === 'all' || key === 'workers' || key === 'routers')) {
        const res = await hub.enqueue(() => hub.restartAll(key === 'all' ? undefined : key === 'workers' ? 'worker' : 'router', now))
        hub.status.write()
        return res
      }
      if (!SESSION_KEY_RE.test(key)) return { ok: false, message: `malformed session key ${key.slice(0, 40)}` }
      const res = await hub.enqueue(async (): Promise<ControlResult> => {
        const row = hub.store.session(key)
        if (!row) return { ok: false, message: `no session ${key}` }
        const label = `${key} (${hub.label(key)})`
        switch (sub) {
          case 'stop':
            if (!isLive(row.status)) return { ok: true, message: `${label} is already ${row.status}` }
            await hub.close(key, 'manual')
            return { ok: true, message: `closed ${label}` }
          case 'wake':
            return hub.wake(key)
          case 'restart': {
            const r = await hub.restart(key, now)
            return { ok: r.ok, message: r.message, data: { state: r.state } }
          }
          case 'pin':
          case 'unpin':
            hub.patch(key, { pinned: sub === 'pin' })
            return { ok: true, message: `${sub === 'pin' ? 'pinned' : 'unpinned'} ${label}` }
          default:
            return { ok: false, message: `unknown session op ${sub} (new|stop|wake|restart|pin|unpin)` }
        }
      })
      hub.status.write() // the panel re-reads right after the CLI answers
      return res
    }
    default:
      return { ok: false, message: `unknown op ${op}` }
  }
}

/** `mmhub cron …` (jobs.ts). Call on the chain. */
async function cron(hub: Hub, a: Record<string, unknown>): Promise<ControlResult> {
  const sub = String(a.op ?? '')
  const id = Number(a.id)
  const by = 'mmhub cli'
  const opt = (k: string) => (typeof a[k] === 'string' && a[k] !== '' ? String(a[k]) : undefined)
  switch (sub) {
    case 'list': {
      const ws = opt('workspace')
      if (ws && !hub.ws(ws)) return { ok: false, message: `no workspace ${ws}` }
      return { ok: true, message: jobsText(hub, ws, false), data: hub.store.jobs(ws) }
    }
    case 'show': {
      const job = getJob(hub, id)
      return { ok: true, message: jobText(hub, job, { md: false, runs: 20 }), data: { job, runs: hub.store.runs(id, 20) } }
    }
    case 'add': {
      const grace = a.grace === undefined ? undefined : Number(a.grace)
      const job = await addJob(hub, {
        workspace: String(a.workspace ?? ''), schedule: String(a.schedule ?? ''), text: String(a.text ?? ''),
        name: opt('name'), tz: opt('tz'), channelId: opt('channel'), threadId: opt('thread'), graceMinutes: grace,
        createdBy: by, origin: 'cli',
      })
      return { ok: true, message: `added ${jobText(hub, job, { md: false })}`, data: job }
    }
    case 'rm': {
      const job = removeJob(hub, id, by)
      return { ok: true, message: `removed job #${job.id} "${job.name}"` }
    }
    case 'pause':
    case 'resume': {
      const job = setPaused(hub, id, sub === 'pause', by)
      return { ok: true, message: jobText(hub, job, { md: false }), data: job }
    }
    case 'run': {
      const { job, run } = await runNow(hub, id, by)
      if (run?.status === 'failed') return { ok: false, message: `job #${job.id} couldn't run: ${run.note ?? 'see mmhub logs'}` }
      return { ok: true, message: `job #${job.id} "${job.name}" is running${run?.threadId ? ` in thread ${run.threadId} (${hub.permalink(run.threadId)})` : ''}` }
    }
    default:
      return { ok: false, message: `unknown cron op ${sub.slice(0, 20)} (list|show|add|rm|pause|resume|run)` }
  }
}
