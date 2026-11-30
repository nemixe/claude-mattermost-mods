import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import { transcriptPath } from '../src/hub/spawn'
import { Store, type SessionRow } from '../src/hub/store'
import { buildReport, costOf, parseSince, priceOf, readCalls, reportText, transcriptFiles } from '../src/hub/usage'

const tmp = () => mkdtempSync(join(tmpdir(), 'mmhub-usage-'))
const CLI = join(import.meta.dir, '..', 'src', 'cli.ts')
const DAY = 86_400_000

type U = Record<string, unknown>
/** A transcript line for one content block of an assistant message. */
const line = (id: string, at: number, model: string, usage: U, extra: U = {}) =>
  JSON.stringify({ type: 'assistant', timestamp: new Date(at).toISOString(), uuid: `u-${id}-${Math.random()}`, message: { id, model, usage, content: [] }, ...extra })

function write(file: string, lines: string[]): void {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, lines.join('\n') + '\n')
}

describe('usage prices', () => {
  test('a model id in any provider\'s spelling finds its price; an unknown one finds none', () => {
    expect(priceOf('claude-opus-5-5')).toEqual({ input: 4, output: 20, cacheRead: 0.2 })
    expect(priceOf('us.anthropic.claude-opus-5-5-v1:0')?.input).toBe(4)
    expect(priceOf('claude-opus-5-5[1m]')?.input).toBe(4)
    expect(priceOf('claude-sonnet-4-5-20250929')?.input).toBe(3)
    expect(priceOf('claude-sonnet-4-20250514')?.input).toBe(3)
    expect(priceOf('claude-haiku-4-5@20251001')?.input).toBe(1)
    expect(priceOf('claude-opus-5')?.input).toBe(5)
    expect(priceOf('claude-fable-5-2')?.cacheRead).toBe(0.2)
    expect(priceOf('claude-3-5-sonnet-20241022')).toBeUndefined()
    expect(priceOf('gpt-5')).toBeUndefined()
  })

  test('cache writes by duration, cache reads, output, fast mode and Haiku 5.5\'s long prompts', () => {
    const u = { input_tokens: 10, cache_creation_input_tokens: 1000, cache_creation: { ephemeral_5m_input_tokens: 600, ephemeral_1h_input_tokens: 400 }, cache_read_input_tokens: 100_000, output_tokens: 2000 }
    // 10×$4 + 600×$5 + 400×$8 + 100k×$0.20 + 2000×$20, per million
    expect(costOf('claude-opus-5-5', u)).toBeCloseTo(0.06624, 8)
    expect(costOf('claude-opus-5-5', { ...u, speed: 'fast' })).toBeCloseTo(0.13248, 8)
    // no breakdown: all of it a 5-minute write
    expect(costOf('claude-sonnet-5-5', { cache_creation_input_tokens: 1_000_000 })).toBeCloseTo(2.5, 8)
    expect(costOf('claude-haiku-5-5', { input_tokens: 50_000, output_tokens: 1000 })).toBeCloseTo(0.0055, 8)
    expect(costOf('claude-haiku-5-5', { input_tokens: 50_000, cache_read_input_tokens: 60_000, output_tokens: 1000 })).toBeCloseTo(0.0305, 8)
    expect(costOf('claude-3-opus', { input_tokens: 5 })).toBeUndefined()
  })

  test('--since: a length of time back, or a date at local midnight', () => {
    const now = Date.parse('2026-11-30T12:00:00Z')
    expect(parseSince('7d', now)).toBe(now - 7 * DAY)
    expect(parseSince('24h', now)).toBe(now - DAY)
    expect(parseSince('90m', now)).toBe(now - 90 * 60_000)
    expect(parseSince('2w', now)).toBe(now - 14 * DAY)
    expect(parseSince('2026-11-01', now)).toBe(new Date(2026, 10, 1).getTime())
    expect(parseSince('2026-11-01T08:00:00Z', now)).toBe(Date.parse('2026-11-01T08:00:00Z'))
    expect(parseSince('soon', now)).toBeUndefined()
    expect(parseSince('7', now)).toBeUndefined()
  })
})

describe('usage transcripts', () => {
  test('one request counted once: per content block, across copies, and only inside the window', () => {
    const dir = tmp()
    const now = Date.now()
    const u = { input_tokens: 1, output_tokens: 2 }
    write(join(dir, 'a.jsonl'), [
      line('m1', now - 1000, 'claude-opus-5-5', u),
      line('m1', now - 1000, 'claude-opus-5-5', u), // the same request's next content block
      line('m2', now - 2 * DAY, 'claude-opus-5-5', u), // before the window
      line('m3', now - 500, '<synthetic>', u), // an error Claude Code wrote itself
      JSON.stringify({ type: 'user', timestamp: new Date(now).toISOString(), message: { content: 'usage' } }),
      '{"type":"assistant","message":{"id":"half', // still being written
      line('m4', now - 100, 'claude-sonnet-5-5', u),
    ])
    write(join(dir, 'b.jsonl'), [line('m1', now - 1000, 'claude-opus-5-5', u), line('m5', now - 50, 'claude-opus-5-5', u)])
    const seen = new Set<string>()
    const since = now - DAY
    expect(readCalls(join(dir, 'a.jsonl'), since, now, seen).map(c => c.id)).toEqual(['m1', 'm4'])
    expect(readCalls(join(dir, 'b.jsonl'), since, now, seen).map(c => c.id)).toEqual(['m5'])
    expect(readCalls(join(dir, 'missing.jsonl'), since, now, seen)).toEqual([])
    // a file not written since the window began isn't read
    expect(readCalls(join(dir, 'a.jsonl'), now + DAY, now + 2 * DAY, new Set())).toEqual([])
  })

  test('a session\'s transcript and its subagents\', under every config dir that has them', () => {
    const [a, b] = [tmp(), tmp()]
    const main = transcriptPath('/ws/demo', 'S1', a)
    write(main, [])
    write(join(dirname(main), 'S1', 'subagents', 'agent-x.jsonl'), [])
    write(join(dirname(main), 'S1', 'subagents', 'notes.txt'), [])
    write(transcriptPath('/ws/demo', 'S1', b), [])
    write(transcriptPath('/ws/demo', 'S2', b), [])
    expect(transcriptFiles('/ws/demo', 'S1', [a, b])).toEqual([main, join(dirname(main), 'S1', 'subagents', 'agent-x.jsonl'), transcriptPath('/ws/demo', 'S1', b)])
  })
})

describe('usage report', () => {
  const session = (key: string, o: Partial<SessionRow> & { sessionId: string; cwd: string }): SessionRow => ({
    key, role: key.startsWith('r-') ? 'router' : 'worker', workspace: 'demo', status: 'stopped', pinned: false, model: 'm',
    createdAt: 0, lastActiveAt: 0, turns: 1, ...o,
  })

  function fixture() {
    const state = tmp()
    const [a, b] = [tmp(), tmp()]
    const store = new Store(join(state, 'hub.db'))
    const now = Date.now()
    const since = now - 3 * DAY
    const at = now - DAY
    const sonnet = { input_tokens: 1_000_000 } // $2
    const opus = { input_tokens: 1_000_000 } // $4

    // A router thread: it ran as S0 before S1 (a fresh start), its transcript copied to a second config dir, with a subagent.
    store.insertSession(session('r-a', { sessionId: 'S0', cwd: '/ws/demo' }))
    store.patchSession('r-a', { sessionId: 'S1' })
    write(transcriptPath('/ws/demo', 'S0', a), [line('r0', at, 'claude-sonnet-5-5', sonnet)])
    write(transcriptPath('/ws/demo', 'S1', a), [line('r1', at, 'claude-sonnet-5-5', sonnet), line('r1', at, 'claude-sonnet-5-5', sonnet)])
    write(transcriptPath('/ws/demo', 'S1', b), [line('r1', at, 'claude-sonnet-5-5', sonnet)])
    write(join(dirname(transcriptPath('/ws/demo', 'S1', a)), 'S1', 'subagents', 'agent-1.jsonl'), [line('r2', at, 'claude-sonnet-5-5', sonnet, { isSidechain: true })])
    // Its worker.
    store.insertSession(session('w-a', { sessionId: 'W1', cwd: '/ws/demo/.worktrees/w-a' }))
    store.insertWorker({ key: 'w-a', workspace: 'demo', title: 't', summary: '', threads: [], repos: {} })
    write(transcriptPath('/ws/demo/.worktrees/w-a', 'W1', b), [line('w1', at, 'claude-opus-5-5', opus)])
    // A solo thread.
    store.insertSession(session('r-s', { sessionId: 'X1', cwd: '/ws/demo', solo: true }))
    write(transcriptPath('/ws/demo', 'X1', a), [line('s1', at, 'claude-opus-5-5', opus), line('s2', at, 'some-new-model', { input_tokens: 5 })])
    // A direct session: not in the test.
    store.insertSession(session('w-d', { sessionId: 'D1', cwd: '/ws/demo' }))
    store.insertWorker({ key: 'w-d', workspace: 'demo', title: 'direct', summary: '', threads: [], repos: {}, direct: true })
    write(transcriptPath('/ws/demo', 'D1', a), [line('d1', at, 'claude-opus-5-5', { output_tokens: 50_000 })]) // $1
    // A router thread that did nothing in the window, in another workspace.
    store.insertSession(session('r-old', { sessionId: 'O1', cwd: '/ws/other', workspace: 'other' }))
    write(transcriptPath('/ws/other', 'O1', a), [line('o1', now - 10 * DAY, 'claude-sonnet-5-5', sonnet)])

    const msg = (key: string, meta: Record<string, string>, createdAt = at) => store.insertMessage({ sessionKey: key, content: 'x', meta, state: 'ended', createdAt })
    msg('r-a', { user_id: 'u1' })
    msg('r-a', { user_id: 'u2' })
    msg('r-a', { user_id: 'u1', kind: 'job' }) // the hub's own
    msg('r-a', { user_id: 'u1' }, now - 10 * DAY) // before the window
    msg('r-s', { user_id: 'u1' })
    return { store, state, dirs: [a, b], since, now }
  }

  test('router threads (routers + workers) against solo threads, with the routers\' share', () => {
    const { store, dirs, since, now } = fixture()
    expect(store.pastSessions('r-a')).toEqual([{ id: 'S0', cwd: '/ws/demo' }])
    const r = buildReport({ store, configDirs: dirs, since, until: now, modeOf: w => (w === 'demo' ? 'solo' : undefined) })

    expect(r.arms.router.threads).toBe(1)
    expect(r.arms.router.messages).toBe(2)
    expect(r.arms.router.routers.requests).toBe(3) // r0, r1 once, r2
    expect(r.arms.router.routers.cost).toBeCloseTo(6, 8)
    expect(r.arms.router.workers.cost).toBeCloseTo(4, 8)
    expect(r.arms.router.total.cost).toBeCloseTo(10, 8)
    expect(r.arms.solo).toMatchObject({ threads: 1, messages: 1 })
    expect(r.arms.solo.total.cost).toBeCloseTo(4, 8)
    expect(r.arms.solo.total.unpriced).toBe(1)
    expect(r.direct.cost).toBeCloseTo(1, 8)
    expect(r.unpriced).toEqual(['some-new-model'])
    expect(r.workspaces.map(w => [w.name, w.mode])).toEqual([['demo', 'solo']]) // "other" did nothing in the window
    expect(r.sessions.map(s => [s.key, s.part])).toEqual([['r-a', 'router'], ['r-s', 'solo'], ['w-a', 'worker'], ['w-d', 'direct']])
    expect(r.messagesCut).toBe(false)

    const text = reportText(r)
    expect(text).toContain('router threads: $10.00 · 1 thread ($10.00 each) · 2 messages ($5.00 each)')
    expect(text).toContain('routers $6.00 (60%) · workers $4.00')
    expect(text).toContain('solo threads  : $4.00 · 1 thread ($4.00 each) · 1 message ($4.00 each)')
    expect(text).toContain('a solo thread costs 40% of a router thread')
    expect(text).toContain('direct sessions (not in the test): $1.00')
    expect(text).toContain('demo (threads: solo now)')
    expect(text).toContain('no price for some-new-model')

    // One workspace only.
    expect(buildReport({ store, configDirs: dirs, since: now - 30 * DAY, until: now, workspace: 'other' }).arms.router).toMatchObject({ threads: 1, messages: 0 })
  })

  test('an empty window says so', () => {
    const { store, dirs, now } = fixture()
    const r = buildReport({ store, configDirs: dirs, since: now - 60 * DAY, until: now - 30 * DAY })
    expect(r.workspaces).toEqual([])
    expect(reportText(r)).toContain('No hub session made a request in this window.')
  })

  test('the store keeps every session id a session leaves, with its folder', () => {
    const store = new Store(join(tmp(), 'hub.db'))
    store.insertSession(session('w-1', { sessionId: 'A', cwd: '/one' }))
    store.patchSession('w-1', { sessionId: 'A', turns: 3 }) // not a change
    expect(store.pastSessions('w-1')).toEqual([])
    store.patchSession('w-1', { sessionId: 'B', turns: 0 })
    store.patchSession('w-1', { cwd: '/two' })
    store.patchSession('w-1', { sessionId: 'C' })
    expect(store.pastSessions('w-1')).toEqual([{ id: 'A', cwd: '/one' }, { id: 'B', cwd: '/one' }, { id: 'B', cwd: '/two' }])
    expect(store.session('w-1')).toMatchObject({ sessionId: 'C', cwd: '/two' })
    store.insertWorker({ key: 'w-1', workspace: 'demo', title: 't', summary: '', threads: [], repos: {} })
    store.deleteWorker('w-1')
    expect(store.pastSessions('w-1')).toEqual([])
  })

  test('mmhub usage reads hub.db without the hub, and leaves it as it was', async () => {
    const { state, dirs, store } = fixture()
    store.close()
    const cli = async (...argv: string[]) => {
      const pr = Bun.spawn([process.execPath, CLI, 'usage', ...argv], {
        env: { PATH: '/usr/bin:/bin', HOME: tmp(), MMHUB_STATE_DIR: state, CLAUDE_CONFIG_DIR: dirs[0]! }, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore',
      })
      const [so, se, code] = await Promise.all([new Response(pr.stdout).text(), new Response(pr.stderr).text(), pr.exited])
      return { code, out: (so + se).trim() }
    }
    // Only the base config dir here (no providers): the worker's transcript, under the second dir, isn't found.
    const plain = await cli('--since', '3d')
    expect(plain.code).toBe(0)
    expect(plain.out).toContain('router threads: $6.00 · 1 thread')
    const j = await cli('--since', '3d', '--json')
    const parsed = JSON.parse(j.out) as { ok: boolean; message: string; report: { arms: { solo: { threads: number } } } }
    expect(parsed.ok).toBe(true)
    expect(parsed.report.arms.solo.threads).toBe(1)
    expect((await cli('--since', 'later')).code).toBe(1)
    expect((await cli('nowhere')).out).toContain('no workspace "nowhere"')
  })
})
