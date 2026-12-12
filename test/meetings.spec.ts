// Live meetings joined from hub threads: every caption saved to the transcript, only
// the lines the judge passes handed to the router, and a summary job when it ends.

import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { DEFAULT_CONFIG, type HubConfig } from '../src/hub/config'
import {
  addLines, admitToMeeting, beginCapture, calledBy, captureStatus, CHAT_MAX, checkSummaries, endMeeting, sayInMeeting, formatLine, getMeeting, joinMeeting, lastLines, meetCode, MeetingError, meetingNote, meetingRoutes, presentInMeeting, sweepMeetings, shareProbe, forgetShareMarker, takeShareLock, lookAtScreen, screenText, waitForCapture, type MeetingHub,
} from '../src/hub/meetings'
import type { ThreadRow } from '../src/hub/store'
import type { Workspace } from '../src/hub/workspaces'
import { paths } from '../src/shared/paths'

type Delivered = { key: string; content: string; meta: Record<string, string> }

function fakeHub(cfg: Partial<HubConfig> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mmhub-meet-'))
  const kv = new Map<string, string>()
  const delivered: Delivered[] = []
  /** Inbox states by message id (the router's turns), and what the router posted where. */
  const inbox = new Map<number, string>()
  const posts: { threadId: string; sessionKey: string; createAt: number }[] = []
  const thread: ThreadRow = { id: 'T1', channelId: 'C1', workspace: 'team', routerKey: 'r-t1', label: 'standup', cursor: 0, createdAt: 0 }
  const ws = { name: 'team', dir: join(dir, 'ws'), repos: [] } as Workspace
  let chain: Promise<unknown> = Promise.resolve()
  const tmux = {
    alive: new Set<string>(),
    started: [] as { name: string; argv: string[] }[],
    async newSession(o: { name: string; argv: string[] }) { this.alive.add(o.name); this.started.push({ name: o.name, argv: o.argv }) },
    async has(n: string) { return this.alive.has(n) },
    async kill(n: string) { return this.alive.delete(n) },
  }
  const hub: MeetingHub = {
    cfg: { ...DEFAULT_CONFIG, decideApi: { port: 8789 }, ...cfg },
    p: paths(join(dir, 'state')),
    bot: { username: 'hubbot' },
    ws: name => (name === 'team' ? ws : undefined),
    store: {
      get: k => kv.get(k),
      set: (k, v) => void kv.set(k, v),
      kvPrefix: prefix => [...kv].filter(([k]) => k.startsWith(prefix)),
      thread: id => (id === 'T1' ? thread : undefined),
      messageState: id => inbox.get(id),
      postsSince: (threadId, since) => posts.filter(p => p.threadId === threadId && p.createAt > since),
    },
    enqueue<T>(fn: () => T | Promise<T>): Promise<T> {
      const next = chain.then(fn)
      chain = next.catch(() => {})
      return next
    },
    deliver: async (key, content, meta) => {
      delivered.push({ key, content, meta })
      inbox.set(delivered.length, 'queued')
      return { id: delivered.length }
    },
    permalink: id => `http://mm/pl/${id}`,
    tmux,
  }
  return { hub, thread, ws, delivered, tmux, inbox, posts }
}

/** Laya answering "who is it talking to?": `forBot` for lines that name Claude, else nobody. */
function laya() {
  const asked: string[] = []
  const f = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init!.body)) as { state: string }
    const newest = body.state.split('\n').pop()!
    asked.push(newest)
    const forBot = /claude/i.test(newest)
    return Response.json({ answers: { who: { probabilities: { hubbot: forBot ? 0.9 : 0.05, nobody: forBot ? 0.1 : 0.95 } } } })
  }) as unknown as typeof fetch
  return { f, asked }
}

describe('meeting codes', () => {
  test('from a link, a lookup link or a bare code, with or without dashes', () => {
    expect(meetCode('https://meet.google.com/abc-defg-hij')).toBe('abc-defg-hij')
    expect(meetCode('https://meet.google.com/abc-defg-hij?authuser=1')).toBe('abc-defg-hij')
    expect(meetCode('meet.google.com/ABCDEFGHIJ')).toBe('abc-defg-hij')
    expect(meetCode('abc-defg-hij')).toBe('abc-defg-hij')
    expect(meetCode('https://zoom.us/j/123')).toBeUndefined()
    expect(meetCode('https://meet.google.com/abc-defg-hijk')).toBeUndefined()
  })
})

describe('joining', () => {
  test('a transcript file in the workspace; one thread per meeting, one meeting per thread', () => {
    const { hub, thread } = fakeHub()
    const m = joinMeeting(hub, { url: 'https://meet.google.com/abc-defg-hij', thread, by: '@ana' }, Date.parse('2026-12-10T09:00:00'))
    expect(m.file).toMatch(/ws\/meetings\/2026-12-10-abc-defg-hij\.md$/)
    expect(readFileSync(m.file, 'utf8')).toContain('joined 2026-12-10T')
    expect(readFileSync(m.file, 'utf8')).toContain('from Mattermost thread http://mm/pl/T1')
    expect(joinMeeting(hub, { url: 'abc-defg-hij', thread })).toEqual(m) // again: the same meeting
    expect(() => joinMeeting(hub, { url: 'xyz-wxyz-xyz', thread })).toThrow('already in meeting abc-defg-hij')
    expect(() => joinMeeting(hub, { url: 'abc-defg-hij', thread: { ...thread, id: 'T2' } })).toThrow('already joined from another thread')
    expect(() => joinMeeting(hub, { url: 'https://zoom.us/j/1', thread })).toThrow(MeetingError)
    expect(meetingNote(hub, 'T1')).toContain(m.file)
    expect(meetingNote(hub, 'T2')).toBe('')
  })
})

describe('captions', () => {
  test('every line is saved; only those said to the assistant reach the router, with the lines before', async () => {
    const { hub, thread, delivered } = fakeHub()
    const m = joinMeeting(hub, { url: 'abc-defg-hij', thread })
    const { f, asked } = laya()
    const at = Date.parse('2026-12-10T09:01:00')
    const r = await addLines(hub, 'abc-defg-hij', {
      lines: [
        { user: 'Ana', text: 'we ship on Friday', at },
        { user: 'Budi', text: 'agreed, the build is green', at: at + 5000 },
        { user: 'Ana', text: '  ', at: at + 6000 }, // empty: dropped
        { user: 'Ana', text: 'Claude, can you write down the action items?', at: at + 9000 },
      ],
      participants: ['Ana', 'Budi', 'Citra'],
    }, f, at + 10_000)
    expect(r.saved).toBe(3)
    // Saved before anything is judged.
    expect(lastLines(m.file, 10).map(l => `${l.user}: ${l.text}`)).toEqual(['Ana: we ship on Friday', 'Budi: agreed, the build is green', 'Ana: Claude, can you write down the action items?'])
    await r.judged
    expect(asked).toHaveLength(3)
    expect(delivered).toHaveLength(1)
    const d = delivered[0]!
    expect(d.key).toBe('r-t1')
    expect(d.meta).toMatchObject({ kind: 'meeting', meeting: 'abc-defg-hij', thread_id: 'T1', user: 'Ana' })
    expect(d.content).toContain(m.file)
    expect(d.content).toContain('09:01:05] Budi: agreed, the build is green')
    expect(d.content).toContain('>> [09:01:09] Ana: Claude, can you write down the action items?')
    const row = getMeeting(hub, 'abc-defg-hij')!
    expect(row).toMatchObject({ lines: 3, speakers: ['Ana', 'Budi'], participants: ['Ana', 'Budi', 'Citra'] })
  })

  test('a judge that fails hands nothing on; the router hears of it with the next line', async () => {
    const { hub, thread, delivered } = fakeHub()
    joinMeeting(hub, { url: 'abc-defg-hij', thread })
    const down = (async () => Response.json({ error: 'gone' }, { status: 500 })) as unknown as typeof fetch
    await (await addLines(hub, 'abc-defg-hij', { user: 'Ana', text: 'Claude, are you there?' }, down)).judged
    expect(delivered).toHaveLength(0)
    expect(getMeeting(hub, 'abc-defg-hij')!.unjudged).toBe(1)
    await (await addLines(hub, 'abc-defg-hij', { user: 'Ana', text: 'Claude, hello?' }, laya().f)).judged
    expect(delivered[0]!.content).toContain("1 earlier line(s) couldn't be judged")
    expect(getMeeting(hub, 'abc-defg-hij')!.unjudged).toBe(0)
  })

  test('lines for a meeting nobody joined are refused', async () => {
    const { hub } = fakeHub()
    await expect(addLines(hub, 'abc-defg-hij', { user: 'a', text: 'x' })).rejects.toThrow('no live meeting abc-defg-hij')
    await expect(addLines(hub, 'abc-defg-hij', { nope: 1 })).rejects.toThrow('send {lines')
  })

  test('a speaker name never breaks the line format', () => {
    expect(formatLine({ user: 'Dr. Ana: PM [host]', text: 'hi\nthere', at: Date.parse('2026-12-10T09:00:00') })).toBe('[09:00:00] Dr. Ana PM host: hi there')
  })
})

describe('the end', () => {
  test('the router is asked to summarize the whole transcript in the thread it was joined from', async () => {
    const { hub, thread, delivered } = fakeHub()
    const t0 = Date.parse('2026-12-10T09:00:00')
    const m = joinMeeting(hub, { url: 'abc-defg-hij', thread }, t0)
    await (await addLines(hub, 'abc-defg-hij', { lines: [{ user: 'Ana', text: 'hello all', at: t0 + 60_000 }, { user: 'Budi', text: 'hi', at: t0 + 120_000 }] }, laya().f, t0 + 120_000)).judged
    await endMeeting(hub, 'abc-defg-hij', 'the capture extension said it ended', t0 + 30 * 60_000)
    expect(getMeeting(hub, 'abc-defg-hij')).toMatchObject({ status: 'ended', endReason: 'the capture extension said it ended' })
    expect(readFileSync(m.file, 'utf8')).toContain('_Ended ')
    const d = delivered.at(-1)!
    expect(d.meta).toMatchObject({ kind: 'meeting_ended', thread_id: 'T1' })
    expect(d.content).toContain('2 lines from Ana, Budi')
    expect(d.content).toContain(`Its whole transcript is ${m.file}`)
    expect(d.content).toContain('It was joined from Mattermost thread http://mm/pl/T1 (thread_id T1), and its summary goes there')
    expect(d.content).toContain('post one summary of the whole meeting in that thread with reply (it posts there')
    // Ended: further lines are refused, ending again does nothing, and the thread may join again.
    await expect(addLines(hub, 'abc-defg-hij', { user: 'a', text: 'x' })).rejects.toThrow('no live meeting')
    await endMeeting(hub, 'abc-defg-hij', 'again')
    expect(delivered.filter(x => x.meta.kind === 'meeting_ended')).toHaveLength(1)
    expect(meetingNote(hub, 'T1')).toBe('')
    const again = joinMeeting(hub, { url: 'abc-defg-hij', thread }, t0 + 40 * 60_000)
    expect(again.file).not.toBe(m.file)
  })

  test('quiet, never started, or too long: the sweep ends it', async () => {
    const { hub, thread, delivered } = fakeHub()
    const t0 = Date.parse('2026-12-10T09:00:00')
    joinMeeting(hub, { url: 'abc-defg-hij', thread }, t0)
    expect(await sweepMeetings(hub, t0 + 59 * 60_000)).toBe(0)
    expect(await sweepMeetings(hub, t0 + 60 * 60_000)).toBe(1)
    expect(getMeeting(hub, 'abc-defg-hij')!.endReason).toBe('no captions arrived within 60 minutes of joining')
    expect(delivered.at(-1)!.content).toContain('No captions reached the hub')

    joinMeeting(hub, { url: 'abc-defg-hij', thread }, t0 + 2 * 3_600_000)
    await addLines(hub, 'abc-defg-hij', { user: 'Ana', text: 'hi' }, laya().f, t0 + 2 * 3_600_000 + 60_000)
    expect(await sweepMeetings(hub, t0 + 2 * 3_600_000 + 15 * 60_000)).toBe(0)
    expect(await sweepMeetings(hub, t0 + 2 * 3_600_000 + 16 * 60_000)).toBe(1)
    expect(getMeeting(hub, 'abc-defg-hij')!.endReason).toBe('no captions for 15 minutes')
  })
})

describe('HTTP, for the capture extension', () => {
  const req = (path: string, init: RequestInit = {}) => new Request(`http://127.0.0.1:8789${path}`, init)
  test('list the live meetings, send lines, end one', async () => {
    const { hub, thread, delivered } = fakeHub()
    expect(await meetingRoutes(hub, req('/v1/other'), new URL('http://x/v1/other'))).toBeUndefined()
    const go = (path: string, init?: RequestInit) => meetingRoutes(hub, req(path, init), new URL(`http://x${path}`), laya().f)
    expect(await (await go('/v1/meetings'))!.json()).toEqual({ meetings: [] })
    expect((await go('/v1/meetings/abc-defg-hij'))!.status).toBe(404)
    expect((await go('/v1/meetings/abc-defg-hij/lines', { method: 'POST', body: '{"user":"a","text":"x"}' }))!.status).toBe(404)
    joinMeeting(hub, { url: 'abc-defg-hij', thread })
    expect(((await (await go('/v1/meetings'))!.json()) as { meetings: unknown[] }).meetings).toHaveLength(1)
    const sent = await go('/v1/meetings/abcdefghij/lines', { method: 'POST', body: JSON.stringify({ lines: [{ user: 'Ana', text: 'Claude, note this' }] }) })
    expect(await sent!.json()).toEqual({ saved: 1 })
    expect((await go('/v1/meetings/abc-defg-hij/lines', { method: 'POST', body: 'nope' }))!.status).toBe(400)
    expect((await go('/v1/meetings/abc-defg-hij/end', { method: 'POST', body: '{"reason":"left the call"}' }))!.status).toBe(200)
    expect(getMeeting(hub, 'abc-defg-hij')!.endReason).toBe('the capture extension said: left the call')
    expect(delivered.at(-1)!.meta.kind).toBe('meeting_ended')
  })
})

describe('the hub capturing with ego browser', () => {
  test('joining starts it; the router hears once it follows the meeting, and of each new problem; the sweep gives up after 3 starts', async () => {
    const { hub, thread, delivered, tmux } = fakeHub()
    const dir = mkdtempSync(join(tmpdir(), 'mmhub-meet-bin-'))
    const bin = join(dir, 'ego-browser')
    writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 })
    hub.cfg = { ...hub.cfg, meetings: { ...hub.cfg.meetings, capture: 'ego-browser', egoBrowserBin: bin } }
    const t0 = Date.parse('2026-12-10T09:00:00')
    const m = joinMeeting(hub, { url: 'abc-defg-hij', thread }, t0)
    expect(await beginCapture(hub, m, t0)).toContain('is joining the meeting now, with microphone and camera off')
    expect(tmux.started.map(s => s.name)).toEqual(['mmhub-meet-abc-defg-hij'])
    expect(getMeeting(hub, 'abc-defg-hij')!.capture).toMatchObject({ starts: 1, state: 'starting' })

    await captureStatus(hub, 'abc-defg-hij', { state: 'waiting', detail: 'asked to join' }, t0 + 1000)
    expect(delivered).toHaveLength(0)
    await captureStatus(hub, 'abc-defg-hij', { state: 'captions_on', detail: 'reading the live captions' }, t0 + 2000)
    await captureStatus(hub, 'abc-defg-hij', { state: 'captions_on', detail: 'reading the live captions' }, t0 + 3000)
    expect(delivered.map(d => d.meta.kind)).toEqual(['meeting_capture'])
    expect(delivered[0]!.content).toContain('you are following the meeting')
    await captureStatus(hub, 'abc-defg-hij', { state: 'problem', detail: "couldn't turn captions on" }, t0 + 4000)
    await captureStatus(hub, 'abc-defg-hij', { state: 'problem', detail: "couldn't turn captions on" }, t0 + 5000)
    expect(delivered).toHaveLength(2)
    await expect(captureStatus(hub, 'xyz-wxyz-xyz', { state: 'x' })).rejects.toThrow('never joined')

    // It died twice more: started again each time, then the hub gives up and says so.
    await addLines(hub, 'abc-defg-hij', { user: 'Ana', text: 'hi' }, laya().f, t0 + 60_000)
    for (const at of [t0 + 2 * 60_000, t0 + 4 * 60_000]) {
      tmux.alive.clear()
      await addLines(hub, 'abc-defg-hij', { user: 'Ana', text: 'still here' }, laya().f, at)
      await sweepMeetings(hub, at + 1000)
    }
    expect(getMeeting(hub, 'abc-defg-hij')!.capture!.starts).toBe(3)
    tmux.alive.clear()
    await addLines(hub, 'abc-defg-hij', { user: 'Ana', text: 'and again' }, laya().f, t0 + 6 * 60_000)
    await sweepMeetings(hub, t0 + 6 * 60_000 + 1000)
    expect(getMeeting(hub, 'abc-defg-hij')!.capture!.state).toBe('gave up')
    expect(delivered.at(-1)!.content).toContain('stopped 3 times')
    await sweepMeetings(hub, t0 + 6 * 60_000 + 2000)
    expect(delivered.filter(d => d.content.includes('stopped 3 times'))).toHaveLength(1)
  })

  test('off, or missing what it needs: joining says so instead', async () => {
    const { hub, thread, tmux } = fakeHub()
    const m = joinMeeting(hub, { url: 'abc-defg-hij', thread })
    expect(await beginCapture(hub, m)).toBe('')
    hub.cfg = { ...hub.cfg, decideApi: undefined, meetings: { ...hub.cfg.meetings, capture: 'ego-browser' } }
    expect(await beginCapture(hub, m)).toContain("local API is off")
    expect(tmux.started).toHaveLength(0)
  })
})

describe('the summary reaches the thread the meeting started from', () => {
  test('asked of its router (a closed one is resumed: the request waits in its inbox); done once the router posts there', async () => {
    const { hub, thread, delivered, inbox, posts } = fakeHub()
    const t0 = Date.parse('2026-12-10T09:00:00')
    joinMeeting(hub, { url: 'abc-defg-hij', thread }, t0)
    await (await addLines(hub, 'abc-defg-hij', { user: 'Ana', text: 'we ship Friday' }, laya().f, t0 + 60_000)).judged
    // The router posted during the meeting: that is not the summary.
    posts.push({ threadId: 'T1', sessionKey: 'r-t1', createAt: t0 + 10 * 60_000 })
    await endMeeting(hub, 'abc-defg-hij', 'no captions for 15 minutes', t0 + 20 * 60_000)
    const ask = delivered.at(-1)!
    expect(ask).toMatchObject({ key: 'r-t1', meta: { kind: 'meeting_ended', thread_id: 'T1' } })
    expect(getMeeting(hub, 'abc-defg-hij')!.summary).toEqual({ inboxId: delivered.length, askedAt: t0 + 20 * 60_000, asks: 1, after: t0 + 10 * 60_000 })

    // Not read yet (the router is starting): nothing to do.
    expect(await checkSummaries(hub, t0 + 21 * 60_000)).toBe(0)
    inbox.set(delivered.length, 'ended')
    posts.push({ threadId: 'T1', sessionKey: 'r-t1', createAt: t0 + 22 * 60_000 })
    expect(await checkSummaries(hub, t0 + 23 * 60_000)).toBe(0)
    expect(getMeeting(hub, 'abc-defg-hij')!.summary!.posted).toBe(t0 + 22 * 60_000)
    expect(delivered).toHaveLength(delivered.indexOf(ask) + 1)
  })

  test('a turn that read the request and posted nothing: asked once more, then the hub gives up', async () => {
    const { hub, thread, delivered, inbox, posts } = fakeHub()
    const t0 = Date.parse('2026-12-10T09:00:00')
    joinMeeting(hub, { url: 'abc-defg-hij', thread }, t0)
    await (await addLines(hub, 'abc-defg-hij', { user: 'Ana', text: 'we ship Friday' }, laya().f, t0 + 60_000)).judged
    await endMeeting(hub, 'abc-defg-hij', 'left from the thread (leave_meeting)', t0 + 5 * 60_000)
    const first = delivered.length
    inbox.set(first, 'ended')
    // Another session's post in the thread is not the summary.
    posts.push({ threadId: 'T1', sessionKey: 'w-1', createAt: t0 + 6 * 60_000 })
    expect(await checkSummaries(hub, t0 + 7 * 60_000)).toBe(1)
    const again = delivered.at(-1)!
    expect(again.meta).toMatchObject({ kind: 'meeting_ended', thread_id: 'T1' })
    expect(again.content).toContain('no summary of it was posted in the thread it was joined from, Mattermost thread http://mm/pl/T1 (thread_id T1)')
    expect(again.content).toContain('post the summary there now with reply')
    expect(getMeeting(hub, 'abc-defg-hij')!.summary).toMatchObject({ asks: 2, inboxId: delivered.length })
    expect(await checkSummaries(hub, t0 + 8 * 60_000)).toBe(0) // the reminder isn't read yet
    inbox.set(delivered.length, 'ended')
    expect(await checkSummaries(hub, t0 + 9 * 60_000)).toBe(0)
    expect(getMeeting(hub, 'abc-defg-hij')!.summary!.missed).toBe(true)
    expect(delivered).toHaveLength(first + 1)
  })
})

describe('a capture run the hub has replaced', () => {
  test('its requests are refused (409), so it stops; the latest run and other sources are served', async () => {
    const { hub, thread } = fakeHub()
    const t0 = Date.parse('2026-12-10T09:00:00')
    const m = joinMeeting(hub, { url: 'abc-defg-hij', thread }, t0)
    hub.store.set(`meeting:${m.code}`, JSON.stringify({ ...getMeeting(hub, m.code)!, capture: { starts: 2, startedAt: t0 + 60_000, state: 'starting', at: t0 + 60_000 } }))
    const go = (run: number | undefined, path: string, init: RequestInit = {}) => {
      const headers: Record<string, string> = run === undefined ? {} : { 'x-mmhub-capture-run': String(run) }
      return meetingRoutes(hub, new Request(`http://127.0.0.1:8789${path}`, { ...init, headers }), new URL(`http://x${path}`), laya().f)
    }
    const line = { method: 'POST', body: JSON.stringify({ user: 'Ana', text: 'hello' }) }
    expect((await go(t0, '/v1/meetings/abc-defg-hij/lines', line))!.status).toBe(409)
    expect((await go(t0, '/v1/meetings/abc-defg-hij'))!.status).toBe(409)
    expect(getMeeting(hub, 'abc-defg-hij')!.lines).toBe(0)
    expect((await go(t0 + 60_000, '/v1/meetings/abc-defg-hij/lines', line))!.status).toBe(200)
    expect((await go(undefined, '/v1/meetings/abc-defg-hij/lines', line))!.status).toBe(200)
    expect(getMeeting(hub, 'abc-defg-hij')!.lines).toBe(2)
  })
})

describe("the router's replies in the meeting's chat", () => {
  test('queued for the capture; posted ones go in the transcript; failed ones are tried again, then the router hears (not the thread)', async () => {
    const { hub, thread, delivered } = fakeHub()
    const t0 = Date.parse('2026-12-11T09:00:00')
    const m = joinMeeting(hub, { url: 'abc-defg-hij', thread }, t0)
    // Captions from another source: it can't post in the chat.
    expect(() => sayInMeeting(hub, 'T1', 'hi')).toThrow('answer in this thread with reply')
    hub.store.set(`meeting:${m.code}`, JSON.stringify({ ...getMeeting(hub, m.code)!, capture: { starts: 1, startedAt: t0, state: 'captions_on', at: t0 } }))

    expect(sayInMeeting(hub, 'T1', '  Friday works.  ', t0 + 1000).msg).toEqual({ id: 1, text: 'Friday works.', at: t0 + 1000 })
    sayInMeeting(hub, 'T1', 'And the docs too.', t0 + 2000)
    expect(() => sayInMeeting(hub, 'T1', 'x'.repeat(CHAT_MAX + 1))).toThrow(`at most ${CHAT_MAX} characters`)
    expect(() => sayInMeeting(hub, 'T1', '  ')).toThrow('empty')
    expect(readFileSync(m.file, 'utf8')).not.toContain('Friday works.')

    const go = (path: string, init?: RequestInit) => meetingRoutes(hub, new Request(`http://127.0.0.1:8789${path}`, init), new URL(`http://x${path}`), laya().f)
    expect(await (await go('/v1/meetings/abc-defg-hij/chat'))!.json()).toEqual({ messages: [{ id: 1, text: 'Friday works.' }, { id: 2, text: 'And the docs too.' }] })
    const fail = { method: 'POST', body: JSON.stringify({ failed: [{ id: 2, why: 'the host turned off chat for participants' }] }) }
    const done = await go('/v1/meetings/abc-defg-hij/chat', { method: 'POST', body: JSON.stringify({ sent: [1], failed: [{ id: 2, why: 'the host turned off chat for participants' }] }) })
    expect(await done!.json()).toEqual({ unsent: 1 })
    expect(readFileSync(m.file, 'utf8')).toContain('hubbot (chat): Friday works.')
    await go('/v1/meetings/abc-defg-hij/chat', fail)
    await go('/v1/meetings/abc-defg-hij/chat', fail)
    expect(delivered.filter(d => d.meta.kind === 'meeting_chat_failed')).toHaveLength(0)
    await go('/v1/meetings/abc-defg-hij/chat', fail)
    expect(getMeeting(hub, m.code)!.chat!.map(c => [c.id, c.sentAt !== undefined, c.failed])).toEqual([[1, true, undefined], [2, false, 'the host turned off chat for participants']])
    expect(delivered.at(-1)).toMatchObject({ key: 'r-t1', meta: { kind: 'meeting_chat_failed' } })
    expect(delivered.at(-1)!.content).toContain('- And the docs too.')
    expect(delivered.at(-1)!.content).toContain("Don't post them in this thread")
    expect(readFileSync(m.file, 'utf8')).not.toContain('And the docs too.')
    // Told once.
    await go('/v1/meetings/abc-defg-hij/chat', { method: 'POST', body: JSON.stringify({ failed: [{ id: 2, why: 'again' }] }) })
    expect(delivered.filter(d => d.meta.kind === 'meeting_chat_failed')).toHaveLength(1)
    expect(() => sayInMeeting(hub, 'T9', 'hi')).toThrow('no live meeting')
  })
})

describe('the lobby: the meeting or the thread decides who is let in', () => {
  test('the router hears of each new person waiting; meeting_admit queues the click; the outcome comes back', async () => {
    const { hub, thread, delivered } = fakeHub()
    const t0 = Date.parse('2026-12-11T09:00:00')
    const m = joinMeeting(hub, { url: 'abc-defg-hij', thread }, t0)
    expect(() => admitToMeeting(hub, 'T1', 'Ami')).toThrow("can't let people in")
    hub.store.set(`meeting:${m.code}`, JSON.stringify({ ...getMeeting(hub, m.code)!, capture: { starts: 1, startedAt: t0, state: 'captions_on', at: t0 } }))
    const go = (path: string, init?: RequestInit) => meetingRoutes(hub, new Request(`http://127.0.0.1:8789${path}`, init), new URL(`http://x${path}`), laya().f)
    const post = (path: string, body: unknown) => go(path, { method: 'POST', body: JSON.stringify(body) })

    await post('/v1/meetings/abc-defg-hij/lobby', { waiting: ['Ami'] })
    await post('/v1/meetings/abc-defg-hij/lobby', { waiting: ['Ami'] })
    expect(delivered.filter(d => d.meta.kind === 'meeting_lobby')).toHaveLength(1)
    expect(delivered.at(-1)!.content).toContain('Ami asks to join and waits in its lobby')
    expect(delivered.at(-1)!.content).toContain("Say so in the meeting's chat")
    await post('/v1/meetings/abc-defg-hij/lobby', { waiting: ['Ami', 'Budi'] })
    expect(delivered.at(-1)!.content).toContain('Budi asks to join')
    expect(delivered.at(-1)!.content).toContain('(waiting: Ami, Budi)')

    // Two wait: say which. Then the capture is handed the request and reports it.
    expect(() => admitToMeeting(hub, 'T1', undefined)).toThrow('2 people wait to join (Ami, Budi): say which')
    expect(admitToMeeting(hub, 'T1', 'Ami', t0 + 1000).req).toEqual({ id: 1, name: 'Ami', at: t0 + 1000 })
    expect(await (await go('/v1/meetings/abc-defg-hij/admit'))!.json()).toEqual({ requests: [{ id: 1, name: 'Ami' }] })
    expect(await (await post('/v1/meetings/abc-defg-hij/admit', { done: [{ id: 1, name: 'Ami' }] }))!.json()).toEqual({ pending: 0 })
    expect(delivered.at(-1)).toMatchObject({ meta: { kind: 'meeting_admit_done' } })
    expect(delivered.at(-1)!.content).toContain('let Ami in')
    await post('/v1/meetings/abc-defg-hij/lobby', { waiting: ['Budi'] })
    admitToMeeting(hub, 'T1', undefined, t0 + 2000)
    await post('/v1/meetings/abc-defg-hij/admit', { failed: [{ id: 2, why: 'nobody is waiting to join' }] })
    expect(delivered.at(-1)!.content).toContain("couldn't let anyone in: nobody is waiting to join")
    expect(await (await go('/v1/meetings/abc-defg-hij/admit'))!.json()).toEqual({ requests: [] })
  })
})

describe('call names', () => {
  test('a whole word, any case or script; not inside another word', () => {
    expect(calledBy('Asisten, jam berapa sekarang?', ['asisten', 'hubbot'])).toBe('asisten')
    expect(calledBy('tolong ya ASISTEN', ['asisten'])).toBe('asisten')
    expect(calledBy('asistennya sudah datang', ['asisten'])).toBeUndefined()
    expect(calledBy('kode ini error', ['asisten'])).toBeUndefined()
  })

  test('a line that says one goes to the router without the judge', async () => {
    const { hub, thread, delivered } = fakeHub()
    hub.cfg = { ...hub.cfg, meetings: { ...hub.cfg.meetings, callNames: ['asisten'] } }
    const t0 = Date.parse('2026-12-11T09:00:00')
    joinMeeting(hub, { url: 'abc-defg-hij', thread }, t0)
    const j = laya()
    await (await addLines(hub, 'abc-defg-hij', { user: 'Ami', text: 'Asisten, jam berapa sekarang?' }, j.f, t0 + 1000)).judged
    expect(j.asked).toEqual([])
    expect(delivered.at(-1)).toMatchObject({ meta: { kind: 'meeting' } })
    expect(delivered.at(-1)!.content).toContain('called by name ("asisten")')
  })
})

describe("the meeting's chat, read back", () => {
  test('a message written there is saved marked (chat) and judged like a caption', async () => {
    const { hub, thread, delivered } = fakeHub()
    hub.cfg = { ...hub.cfg, meetings: { ...hub.cfg.meetings, callNames: ['asisten'] } }
    const t0 = Date.parse('2026-12-11T09:00:00')
    const m = joinMeeting(hub, { url: 'abc-defg-hij', thread }, t0)
    hub.store.set(`meeting:${m.code}`, JSON.stringify({ ...getMeeting(hub, m.code)!, capture: { starts: 1, startedAt: t0, state: 'captions_on', at: t0 } }))
    const j = laya()
    await (await addLines(hub, 'abc-defg-hij', { lines: [{ user: 'Ami', text: 'asisten, share the roadmap', via: 'chat' }] }, j.f, t0 + 1000)).judged
    expect(readFileSync(m.file, 'utf8')).toContain('Ami (chat): asisten, share the roadmap')
    expect(getMeeting(hub, m.code)!.speakers).toEqual(['Ami'])
    expect(delivered.at(-1)).toMatchObject({ meta: { kind: 'meeting', user: 'Ami' } })
    expect(delivered.at(-1)!.content).toContain("Ami wrote the line marked >> in the meeting's chat")
    expect(delivered.at(-1)!.content).toContain('people of this thread')
  })
})

describe('looking at what someone presents', () => {
  test('the capture saves a frame next to the transcript, and the session gets its path', async () => {
    const { hub, thread } = fakeHub()
    const t0 = Date.parse('2026-12-11T09:00:00')
    const m = joinMeeting(hub, { url: 'abc-defg-hij', thread }, t0)
    expect(() => lookAtScreen(hub, 'T1', t0)).toThrow("can't see the screen")
    hub.store.set(`meeting:${m.code}`, JSON.stringify({ ...getMeeting(hub, m.code)!, capture: { starts: 1, startedAt: t0, state: 'captions_on', at: t0 } }))
    const go = (path: string, init?: RequestInit) => meetingRoutes(hub, new Request(`http://127.0.0.1:8789${path}`, init), new URL(`http://x${path}`), laya().f)
    const post = (body: unknown) => go('/v1/meetings/abc-defg-hij/screen', { method: 'POST', body: JSON.stringify(body) })

    const { req } = lookAtScreen(hub, 'T1', Date.now())
    expect(await (await go('/v1/meetings/abc-defg-hij/screen'))!.json()).toEqual({ requests: [{ id: 1 }] })
    const waited = waitForCapture(m.code, 'screen', req.id, 5000)
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
    await post({ id: 1, ok: true, how: 'video', presenter: 'Ami', data: jpeg.toString('base64') })
    const o = (await waited)!
    expect(o).toMatchObject({ ok: true, how: 'video', presenter: 'Ami' })
    expect(o.file).toBe(join(dirname(m.file), 'screens', `${m.code}-1.jpg`))
    expect(readFileSync(o.file!)).toEqual(jpeg)
    expect(screenText(m, o)).toBe(`What Ami presents in meeting ${m.code}: ${o.file}. Read that image to see it.`)
    expect(await (await go('/v1/meetings/abc-defg-hij/screen'))!.json()).toEqual({ requests: [] })

    // Nobody presents: the meeting view; and a failure goes to the session.
    lookAtScreen(hub, 'T1', Date.now())
    const w2 = waitForCapture(m.code, 'screen', 2, 5000)
    await post({ id: 2, ok: true, how: 'tab', data: jpeg.toString('base64') })
    expect(screenText(m, (await w2)!)).toContain('Nobody\'s presentation could be read')
    lookAtScreen(hub, 'T1', Date.now())
    const w3 = waitForCapture(m.code, 'screen', 3, 5000)
    await post({ id: 3, ok: false, why: 'the capture tab was closed' })
    expect(screenText(m, (await w3)!)).toBe(`couldn't see meeting ${m.code}'s screen: the capture tab was closed`)
    // A look nobody took within a minute is dropped.
    lookAtScreen(hub, 'T1', Date.now() - 61_000)
    expect(await (await go('/v1/meetings/abc-defg-hij/screen'))!.json()).toEqual({ requests: [] })
  })
})

describe("sharing the session's browser in the meeting", () => {
  afterEach(() => {
    shareProbe.marker = () => 'mmhub-share'
    forgetShareMarker()
  })

  test('without ego lite started for tab sharing, nothing is shared', () => {
    const { hub, thread } = fakeHub()
    const t0 = Date.parse('2026-12-11T09:00:00')
    const m = joinMeeting(hub, { url: 'abc-defg-hij', thread }, t0)
    hub.store.set(`meeting:${m.code}`, JSON.stringify({ ...getMeeting(hub, m.code)!, capture: { starts: 1, startedAt: t0, state: 'captions_on', at: t0 } }))
    forgetShareMarker()
    shareProbe.marker = () => null
    expect(() => presentInMeeting(hub, 'T1', 7, t0)).toThrow('mmhub ego restart')
  })

  test('one meeting at a time starts a share', () => {
    const t0 = Date.parse('2026-12-11T09:00:00')
    expect(takeShareLock('aaa-bbbb-ccc', false, t0)).toBe(true)
    expect(takeShareLock('ddd-eeee-fff', false, t0 + 1000)).toBe(false)
    expect(takeShareLock('aaa-bbbb-ccc', false, t0 + 1000)).toBe(true) // its own again
    expect(takeShareLock('ddd-eeee-fff', true, t0 + 2000)).toBe(true) // not its lock: nothing changes
    expect(takeShareLock('ddd-eeee-fff', false, t0 + 2000)).toBe(false)
    expect(takeShareLock('ddd-eeee-fff', false, t0 + 22_000)).toBe(true) // a stuck holder expires
    takeShareLock('ddd-eeee-fff', true)
    expect(takeShareLock('aaa-bbbb-ccc', false, t0 + 23_000)).toBe(true)
    takeShareLock('aaa-bbbb-ccc', true)
  })

  test('a browser space is queued for the capture; failures and stops reach the session', async () => {
    forgetShareMarker()
    shareProbe.marker = () => 'mmhub-share'
    const { hub, thread, delivered } = fakeHub()
    const t0 = Date.parse('2026-12-11T09:00:00')
    const m = joinMeeting(hub, { url: 'abc-defg-hij', thread }, t0)
    expect(() => presentInMeeting(hub, 'T1', 7)).toThrow("can't present")
    hub.store.set(`meeting:${m.code}`, JSON.stringify({ ...getMeeting(hub, m.code)!, capture: { starts: 1, startedAt: t0, state: 'captions_on', at: t0 } }))
    const go = (path: string, init?: RequestInit) => meetingRoutes(hub, new Request(`http://127.0.0.1:8789${path}`, init), new URL(`http://x${path}`), laya().f)
    const post = (body: unknown) => go('/v1/meetings/abc-defg-hij/present', { method: 'POST', body: JSON.stringify(body) })

    expect(await (await go('/v1/meetings/abc-defg-hij/present'))!.json()).toEqual({ id: 0, space: null, marker: 'mmhub-share' })
    expect(() => presentInMeeting(hub, 'T1', null)).toThrow('nothing is being shared')
    expect(() => presentInMeeting(hub, 'T1', 1.5)).toThrow('taskSpaceId')
    expect(() => presentInMeeting(hub, 'T1', 0)).toThrow('taskSpaceId')

    // The session waits for the capture: it hears what tab people see, and a failure goes to the tool.
    const p = presentInMeeting(hub, 'T1', 7, t0 + 1000).req
    expect(await (await go('/v1/meetings/abc-defg-hij/present'))!.json()).toEqual({ id: 1, space: 7, marker: 'mmhub-share' })
    const shown = { title: 'Perkenalan Claude Code', url: 'https://docs.google.com/presentation/d/x/edit' }
    const waited = waitForCapture(m.code, 'present', p.id, 5000)
    await post({ id: p.id, ok: true, shown })
    expect(await waited).toEqual({ ok: true, shown })
    expect(delivered.filter(d => d.meta.kind === 'meeting_present_done')).toHaveLength(0)
    expect(await waitForCapture(m.code, 'present', 99, 10)).toBeUndefined()

    // Nobody waits: a failure is a notice.
    presentInMeeting(hub, 'T1', 9, t0 + 2000)
    await post({ id: 2, ok: false, why: 'there is no browser space 9' })
    expect(delivered.at(-1)).toMatchObject({ meta: { kind: 'meeting_present_done' } })
    expect(delivered.at(-1)!.content).toContain("couldn't share browser space 9: there is no browser space 9")

    presentInMeeting(hub, 'T1', 7, t0 + 3000)
    await post({ id: 3, ok: true })
    await post({ id: 3, ok: false, stopped: true, why: 'browser space 7 was closed (finish() ends sharing)' })
    expect(delivered.at(-1)!.content).toContain('stopped sharing browser space 7: browser space 7 was closed')
    expect(await (await go('/v1/meetings/abc-defg-hij/present'))!.json()).toEqual({ id: 3, space: null, marker: 'mmhub-share' })
    expect(() => presentInMeeting(hub, 'T1', null)).toThrow('nothing is being shared')
  })
})

test("the judge sees the assistant's own chat lines as the assistant's", async () => {
  const { hub, thread } = fakeHub()
  const t0 = Date.parse('2026-12-11T09:00:00')
  const m = joinMeeting(hub, { url: 'abc-defg-hij', thread }, t0)
  writeFileSync(m.file, readFileSync(m.file, 'utf8') + formatLine({ user: 'hubbot', text: 'It is 10.28.', at: t0, via: 'chat' }) + '\n')
  const bodies: string[] = []
  const f = (async (_u: string | URL | Request, init?: RequestInit) => {
    bodies.push(String(init!.body))
    return Response.json({ answers: { who: { probabilities: { hubbot: 0.9, nobody: 0.1 } } } })
  }) as unknown as typeof fetch
  await (await addLines(hub, 'abc-defg-hij', { lines: [{ user: 'Ami', text: 'now share your screen', via: 'chat' }] }, f, t0 + 1000)).judged
  expect(bodies).toHaveLength(1)
  expect(bodies[0]).not.toContain('hubbot (chat)')
})

