// The ego-browser capture of a meeting: how captions become lines (tracker.ts), the
// script the hub writes, and how the hub starts, restarts and stops it.

import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ALIVE_WITHIN_MS, buildCaptureScript, captureFiles, captureUnavailable, egoProcess, egoShareMarker, keepCapture, KILL_AFTER_MS, MAX_STARTS, startCapture, type CaptureHub } from '../src/hub/capture'
import { createTracker, flushAll, observe, seed, sentState, unsent } from '../src/hub/capture/tracker'
import { DEFAULT_CONFIG, DEFAULT_MEETINGS, loadConfig, type HubConfig } from '../src/hub/config'
import { paths } from '../src/shared/paths'
import { writeFileSync } from 'fs'

describe('captions to lines', () => {
  test('a block is sent once it settles; when it grows again only the new part is', () => {
    const t = createTracker(3000)
    expect(observe(t, [{ id: '1', speaker: 'Ana', text: 'we ship' }], 0)).toEqual([])
    expect(observe(t, [{ id: '1', speaker: 'Ana', text: 'we ship on Friday' }], 1000)).toEqual([])
    expect(observe(t, [{ id: '1', speaker: 'Ana', text: 'we ship on Friday' }], 3999)).toEqual([])
    expect(observe(t, [{ id: '1', speaker: 'Ana', text: 'we ship on Friday' }], 4000)).toEqual([{ user: 'Ana', text: 'we ship on Friday', at: 0 }])
    expect(observe(t, [{ id: '1', speaker: 'Ana', text: 'we ship on Friday' }], 9000)).toEqual([]) // sent once
    expect(observe(t, [{ id: '1', speaker: 'Ana', text: 'we ship on Friday. Claude, note that.' }], 10_000)).toEqual([])
    expect(observe(t, [{ id: '1', speaker: 'Ana', text: 'we ship on Friday. Claude, note that.' }], 13_000)).toEqual([{ user: 'Ana', text: '. Claude, note that.', at: 10_000 }])
  })

  test('a block that leaves the page is sent at once; flushAll sends the rest', () => {
    const t = createTracker(3000)
    observe(t, [{ id: '1', speaker: 'Ana', text: 'hello' }, { id: '2', speaker: 'Budi', text: 'hi Ana' }], 0)
    expect(observe(t, [{ id: '2', speaker: 'Budi', text: 'hi Ana, how' }], 500)).toEqual([{ user: 'Ana', text: 'hello', at: 0 }])
    expect(flushAll(t)).toEqual([{ user: 'Budi', text: 'hi Ana, how', at: 0 }])
    expect(flushAll(t)).toEqual([])
  })

  test('a run taking over the page sends only what came after the last run, and what was said in between', () => {
    const old = createTracker(3000)
    observe(old, [{ id: '1', speaker: 'Ana', text: 'we ship Friday' }, { id: '2', speaker: 'Budi', text: 'ok' }], 0)
    expect(observe(old, [{ id: '1', speaker: 'Ana', text: 'we ship Friday' }, { id: '2', speaker: 'Budi', text: 'ok and' }], 3000)).toEqual([{ user: 'Ana', text: 'we ship Friday', at: 0 }])
    // Kept in the page; the old run dies. Block 2 had nothing sent yet.
    const kept = JSON.parse(JSON.stringify(sentState(old)))
    expect(kept).toEqual({ 1: { speaker: 'Ana', sent: 'we ship Friday' } })

    const t = createTracker(3000)
    seed(t, kept, 60_000)
    const page = [{ id: '1', speaker: 'Ana', text: 'we ship Friday, and Claude writes the notes' }, { id: '2', speaker: 'Budi', text: 'ok and the docs' }]
    observe(t, page, 60_000)
    expect(observe(t, page, 63_000)).toEqual([
      { user: 'Ana', text: ', and Claude writes the notes', at: 60_000 },
      { user: 'Budi', text: 'ok and the docs', at: 60_000 },
    ])
  })

  test('revised or trimmed text sends what is new, not the whole block again', () => {
    expect(unsent('', 'abc')).toBe('abc')
    expect(unsent('we ship on Friday', 'we ship on Friday at noon')).toBe(' at noon')
    expect(unsent('we ship on Friday at noon', 'we ship on Friday')).toBe('')
    // Meet dropped the start of a long block.
    expect(unsent('one two three four five six seven eight', 'four five six seven eight nine ten')).toBe(' nine ten')
    // The last word was revised: from that word on.
    expect(unsent('we ship on Fry', 'we ship on Friday, then')).toBe('Friday, then')
  })
})

function hubWith(cfg: Partial<HubConfig> = {}, meetings: Partial<HubConfig['meetings']> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mmhub-cap-'))
  const bin = join(dir, 'ego-browser')
  writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 })
  const tmux = {
    alive: new Set<string>(),
    started: [] as { name: string; cwd: string; argv: string[] }[],
    async newSession(o: { name: string; cwd: string; argv: string[] }) { this.alive.add(o.name); this.started.push(o) },
    async has(n: string) { return this.alive.has(n) },
    async kill(n: string) { return this.alive.delete(n) },
  }
  const hub: CaptureHub = {
    cfg: { ...DEFAULT_CONFIG, decideApi: { port: 8789 }, ...cfg, meetings: { ...DEFAULT_MEETINGS, capture: 'ego-browser', egoBrowserBin: bin, ...meetings } },
    p: paths(join(dir, 'state')),
    tmux,
  }
  return { hub, tmux, bin }
}

describe('the script', () => {
  test('the tracker and main.js, with the config filled in, as one valid script', () => {
    const s = buildCaptureScript({ code: 'abc-defg-hij', url: 'https://meet.google.com/abc-defg-hij', api: 'http://127.0.0.1:8789', key: 'k$&3y', space: 'mmhub meeting abc-defg-hij', pollMs: 700, settleMs: 3000, joinWaitMs: 60_000, selectors: {}, debug: false, run: 1 })
    expect(s).toContain('function observe(')
    expect(s).not.toMatch(/^export /m)
    expect(s).toContain('const CFG = {"code":"abc-defg-hij"')
    expect(s).toContain('"key":"k$&3y"') // a key with $& is put in as it is
    // It parses (top-level await is fine in ego-browser's ESM runtime).
    expect(() => new Bun.Transpiler({ loader: 'js' }).transformSync(s)).not.toThrow()
  })
})

describe('starting and stopping', () => {
  test("what's missing is said: capture off, the local API off, no ego-browser", () => {
    expect(captureUnavailable(hubWith({}, { capture: 'off' }).hub)).toContain('capture is off')
    expect(captureUnavailable(hubWith({ decideApi: undefined }).hub)).toContain('local API is off')
    expect(captureUnavailable(hubWith({}, { egoBrowserBin: '/nope/ego-browser' }).hub)).toContain('ego-browser was not found')
    expect(captureUnavailable(hubWith().hub)).toBeUndefined()
  })

  test('a tmux session runs ego-browser on the script (0600, the key only in the file)', async () => {
    const { hub, tmux, bin } = hubWith()
    expect(await startCapture(hub, { code: 'abc-defg-hij', url: 'https://meet.google.com/abc-defg-hij' })).toBe('started')
    expect(await startCapture(hub, { code: 'abc-defg-hij', url: 'https://meet.google.com/abc-defg-hij' })).toBe('running')
    const f = captureFiles(hub.p, 'abc-defg-hij')
    expect(tmux.started).toHaveLength(1)
    expect(tmux.started[0]!.name).toBe('mmhub-meet-abc-defg-hij')
    expect(tmux.started[0]!.argv).toEqual(['/bin/sh', '-c', 'exec "$1" nodejs < "$2" >> "$3" 2>&1', 'mmhub-meet', bin, f.script, f.log])
    expect(statSync(f.script).mode & 0o777).toBe(0o600)
    const key = readFileSync(join(hub.p.dir, 'decide-key'), 'utf8').trim()
    expect(readFileSync(f.script, 'utf8')).toContain(`"key":"${key}"`)
    expect(tmux.started[0]!.argv.join(' ')).not.toContain(key)
  })

  test('restarted when it died with the meeting still live (at most 3 starts); stopped after the meeting ended', async () => {
    const { hub, tmux } = hubWith()
    const m = { code: 'abc-defg-hij', url: 'https://meet.google.com/abc-defg-hij', status: 'live' as const, capture: { starts: 1, startedAt: 0, state: 'captions_on', at: 0 } }
    expect(await keepCapture(hub, m, 30_000)).toBeUndefined() // died young: wait
    expect(await keepCapture(hub, m, 61_000)).toBe('started')
    expect(await keepCapture(hub, m, 200_000)).toBeUndefined() // running
    tmux.alive.clear()
    expect(await keepCapture(hub, { ...m, capture: { ...m.capture, starts: MAX_STARTS } }, 200_000)).toBe('gave up')
    expect(await keepCapture(hub, { ...m, capture: undefined }, 200_000)).toBeUndefined() // another source captures it
    // The tmux session is gone but ego still runs the script: it calls in, so it is left alone.
    expect(await keepCapture(hub, m, 300_000, 300_000 - ALIVE_WITHIN_MS + 1)).toBeUndefined()
    expect(tmux.alive.size).toBe(0)

    tmux.alive.add('mmhub-meet-abc-defg-hij')
    const ended = { ...m, status: 'ended' as const, endedAt: 1_000_000 }
    expect(await keepCapture(hub, ended, 1_000_000 + KILL_AFTER_MS - 1)).toBeUndefined() // it leaves the call by itself first
    expect(await keepCapture(hub, ended, 1_000_000 + KILL_AFTER_MS)).toBe('stopped')
    expect(tmux.alive.size).toBe(0)
  })
})

describe('config', () => {
  test('meetings.capture, egoBrowserBin and caption selectors', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mmhub-cap-cfg-'))
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ meetings: { capture: 'ego-browser', egoBrowserBin: '~/bin/ego-browser', captionSelectors: { region: '.caps', bogus: 'x', text: '' }, idleEndMinutes: 5 } }))
    const m = loadConfig(join(dir, 'config.json')).meetings
    expect(m.capture).toBe('ego-browser')
    expect(m.egoBrowserBin).toMatch(/\/bin\/ego-browser$/)
    expect(m.egoBrowserBin!.startsWith('~')).toBe(false)
    expect(m.captionSelectors).toEqual({ region: '.caps' })
    expect(m.idleEndMinutes).toBe(5)
    expect(loadConfig(join(dir, 'missing.json')).meetings.capture).toBe('off')
  })
})

test("ego lite's share marker comes from the switch it was started with", () => {
  const app = '/Applications/ego lite.app/Contents/MacOS/ego lite'
  expect(egoShareMarker(`${app} --auto-select-tab-capture-source-by-title=mmhub-share`)).toBe('mmhub-share')
  expect(egoShareMarker(app)).toBeNull()
  expect(egoShareMarker(egoProcess(() => '/usr/bin/foo'))).toBeNull()
  const ps = () => [`/usr/bin/foo`, `${app} --auto-select-tab-capture-source-by-title=x1`, `${app.replace('MacOS/ego lite', 'Frameworks/ego Helper')} --type=gpu`].join('\n')
  expect(egoShareMarker(egoProcess(ps))).toBe('x1')
})
