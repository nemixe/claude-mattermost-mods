// The decide endpoint: the hub's judge (Laya or OpenRouter) asked about a conversation
// outside Mattermost, over the control socket or HTTP on 127.0.0.1.

import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { DEFAULT_CONFIG, decideApiOf, loadConfig, type HubConfig } from '../src/hub/config'
import { DecideApi, decideKeyFile, ensureDecideKey, handleDecideRequest, InputError, judgeFor, judgeLines, parseDecideInput, type JudgeHub } from '../src/hub/decideapi'
import type { Workspace } from '../src/hub/workspaces'
import { paths } from '../src/shared/paths'

function fakeFetch(reply: (url: string, body: Record<string, unknown>) => Response) {
  const calls: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = []
  const f = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'))
    calls.push({ url: String(url), body, headers: (init?.headers ?? {}) as Record<string, string> })
    return reply(String(url), body)
  }) as unknown as typeof fetch
  return { f, calls }
}
const layaSays = (who: Record<string, number>) => Response.json({ answers: { who: { probabilities: who } } })

function hubWith(o: { cfg?: Partial<HubConfig>; ws?: Workspace[] } = {}): JudgeHub {
  const dir = mkdtempSync(join(tmpdir(), 'mmhub-decide-'))
  return {
    cfg: { ...DEFAULT_CONFIG, ...o.cfg },
    p: paths(dir),
    bot: { username: 'hubbot' },
    ws: name => o.ws?.find(w => w.name === name),
  }
}

const meeting = {
  newest: { user: 'Ana', text: 'Claude, can you write down the action items?' },
  earlier: [{ user: 'Budi', text: 'we ship on Friday' }, { user: 'Ana', text: 'agreed' }],
  people: ['Ana', 'Budi', { user: 'claude', bot: true }],
  bot: 'claude',
}

describe('the request', () => {
  test('names may be strings or {user, bot}; lists keep their last entries; rules may be TRIGGER.md text', () => {
    const i = parseDecideInput({ ...meeting, rules: '## Answer\n- action items\n## Don\'t answer\n- small talk' })
    expect(i.people).toEqual([{ user: 'Ana' }, { user: 'Budi' }, { user: 'claude', bot: true }])
    expect(i.rules).toEqual({ answer: ['action items'], ignore: ['small talk'] })
    expect(parseDecideInput({ newest: { user: 'a', text: 'x' }, earlier: Array.from({ length: 150 }, (_, n) => ({ user: 'b', text: String(n) })) }).earlier).toHaveLength(100)
  })
  test('what is wrong is said', () => {
    expect(() => parseDecideInput([])).toThrow(InputError)
    expect(() => parseDecideInput({})).toThrow('newest is missing')
    expect(() => parseDecideInput({ newest: { user: 'a', text: '  ' } })).toThrow('newest.text is empty')
    expect(() => parseDecideInput({ newest: { text: 'hi' } })).toThrow('newest.user must be a string')
    expect(() => parseDecideInput({ newest: { user: 'a', text: 'x' }, judge: 'gpt' })).toThrow('judge must be laya or openrouter')
    expect(() => parseDecideInput({ newest: { user: 'a', text: 'x' }, earlier: 'no' })).toThrow('earlier must be a list')
  })
})

describe('the judge', () => {
  test("which: the request's, the workspace's trigger, decideApi.judge, the hub's trigger, else Laya", () => {
    const w = { name: 'w', dir: '/x', repos: [], trigger: 'openrouter' } as Workspace
    const cfg = { ...DEFAULT_CONFIG }
    expect(judgeFor(cfg, undefined)).toBe('laya')
    expect(judgeFor(cfg, w)).toBe('openrouter')
    expect(judgeFor(cfg, w, 'laya')).toBe('laya')
    expect(judgeFor({ ...cfg, decideApi: { port: 1, judge: 'openrouter' } }, undefined)).toBe('openrouter')
    expect(judgeFor({ ...cfg, trigger: 'openrouter' }, { ...w, trigger: 'mention' })).toBe('openrouter')
  })

  test("Laya reads the meeting as it reads a thread: the assistant by its name, the people in it, the built-in rules", async () => {
    const { f, calls } = fakeFetch(() => layaSays({ claude: 0.81, nobody: 0.1 }))
    const v = await judgeLines(hubWith(), meeting, f)
    expect(v).toMatchObject({ yes: true, p: 0.81, why: 'its own reading', judge: 'laya', model: 'laya' })
    expect(calls[0]!.url).toBe('http://127.0.0.1:11434/v1/systemone')
    const state = calls[0]!.body.state as string
    expect(state).toContain('People in this thread: @Ana, @Budi, @claude (AI assistant).')
    expect(state).toContain('>> @Ana: Claude, can you write down the action items?')
    const q = calls[0]!.body.questions as Record<string, unknown>
    expect(Object.keys(q)).toEqual(['who', 'greeting', 'thanks', 'no0', 'yes0'])
  })

  test("a workspace's TRIGGER.md rules; an @name is asked about; only two people need no judge", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mmhub-decide-ws-'))
    writeFileSync(join(dir, 'TRIGGER.md'), "## Answer\n- action items\n## Don't answer\n- lunch\n")
    const hub = hubWith({ ws: [{ name: 'team', dir, repos: [] } as Workspace] })
    const { f, calls } = fakeFetch(() => layaSays({ hubbot: 0.2, nobody: 0.8 }))
    const v = await judgeLines(hub, { workspace: 'team', newest: { user: 'ana', text: '@budi lunch?' }, earlier: [{ user: 'budi', text: 'hm' }] }, f)
    expect(v.yes).toBe(false)
    const q = calls[0]!.body.questions as Record<string, { criteria: Record<string, string> }>
    expect(Object.keys(q)).toEqual(['who', 'to0', 'greeting', 'thanks', 'no0', 'yes0'])
    expect(q.no0!.criteria.a).toBe('lunch')
    await expect(judgeLines(hub, { workspace: 'nope', newest: { user: 'a', text: 'x' } }, f)).rejects.toThrow('no workspace nope')
    const two = await judgeLines(hub, { newest: { user: 'ana', text: 'and the next one?' }, people: ['ana', 'hubbot'] }, f)
    expect(two).toMatchObject({ yes: true, p: 1 })
    expect(calls).toHaveLength(1)
  })

  test('OpenRouter, with the key from .env; a judge that fails throws', async () => {
    const hub = hubWith()
    const { f } = fakeFetch(() => layaSays({}))
    await expect(judgeLines(hub, { ...meeting, judge: 'openrouter' }, f)).rejects.toThrow('no OPENROUTER_API_KEY')
    writeFileSync(hub.p.env, 'OPENROUTER_API_KEY=sk-or-v1-test\n')
    const ok = fakeFetch(() => Response.json({ answers: { who: { probabilities: { claude: 0.7, nobody: 0.3 } } } }))
    const v = await judgeLines({ ...hub, cfg: { ...hub.cfg, openrouter: { ...hub.cfg.openrouter, api: 'decisions' } } }, { ...meeting, judge: 'openrouter' }, ok.f)
    expect(v).toMatchObject({ yes: true, judge: 'openrouter', model: 'google/gemini-decision-1' })
    expect(ok.calls[0]!.headers.Authorization).toBe('Bearer sk-or-v1-test')
  })
})

describe('HTTP', () => {
  const req = (path: string, init: RequestInit = {}) => new Request(`http://127.0.0.1:8789${path}`, init)
  const post = (body: string, key = 'k3y') => req('/v1/decide', { method: 'POST', body, headers: { Authorization: `Bearer ${key}` } })

  test('health needs no key; everything else does', async () => {
    const hub = hubWith()
    expect((await handleDecideRequest(req('/health'), hub, 'k3y')).status).toBe(200)
    expect((await handleDecideRequest(post('{}', 'wrong'), hub, 'k3y')).status).toBe(401)
    expect((await handleDecideRequest(req('/v1/decide', { method: 'POST', body: '{}' }), hub, 'k3y')).status).toBe(401)
    expect((await handleDecideRequest(req('/v1/other', { headers: { Authorization: 'Bearer k3y' } }), hub, 'k3y')).status).toBe(404)
    expect((await handleDecideRequest(req('/v1/decide', { headers: { Authorization: 'Bearer k3y' } }), hub, 'k3y')).status).toBe(405)
  })

  test('a verdict (200), a bad request (400), a failed judge (502)', async () => {
    const hub = hubWith()
    const good = fakeFetch(() => layaSays({ claude: 0.9, nobody: 0.1 }))
    const r = await handleDecideRequest(post(JSON.stringify(meeting)), hub, 'k3y', good.f)
    expect(r.status).toBe(200)
    expect(await r.json()).toMatchObject({ yes: true, p: 0.9, judge: 'laya' })
    const bad = await handleDecideRequest(post('not json'), hub, 'k3y', good.f)
    expect(bad.status).toBe(400)
    expect((await handleDecideRequest(post('{"newest":{}}'), hub, 'k3y', good.f)).status).toBe(400)
    const down = fakeFetch(() => Response.json({ error: 'model not found' }, { status: 404 }))
    const failed = await handleDecideRequest(post(JSON.stringify(meeting)), hub, 'k3y', down.f)
    expect(failed.status).toBe(502)
    expect(((await failed.json()) as { error: string }).error).toContain('Laya: HTTP 404')
    expect((await handleDecideRequest(post('x'.repeat(70_000)), hub, 'k3y', good.f)).status).toBe(413)
  })

  test('the endpoint listens on 127.0.0.1 while decideApi is set, follows a new port, and stops', async () => {
    const hub = hubWith()
    const api = new DecideApi()
    const port = 20000 + Math.floor(Math.random() * 20000)
    hub.cfg = { ...hub.cfg, decideApi: { port } }
    api.keep(hub)
    expect(api.listening).toBe(port)
    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200)
    const key = ensureDecideKey(hub.p)
    const r = await fetch(`http://127.0.0.1:${port}/v1/decide`, { method: 'POST', headers: { Authorization: `Bearer ${key}` }, body: '{}' })
    expect(r.status).toBe(400)
    hub.cfg = { ...hub.cfg, decideApi: { port: port + 1 } }
    api.keep(hub)
    expect(api.listening).toBe(port + 1)
    expect(await fetch(`http://127.0.0.1:${port}/health`).then(() => 'up', () => 'down')).toBe('down')
    hub.cfg = { ...hub.cfg, decideApi: undefined }
    api.keep(hub)
    expect(api.listening).toBeUndefined()
  })

  test('the key is made once, 0600', () => {
    const p = paths(mkdtempSync(join(tmpdir(), 'mmhub-decide-key-')))
    const k = ensureDecideKey(p)
    expect(k).toMatch(/^[0-9a-f]{64}$/)
    expect(ensureDecideKey(p)).toBe(k)
    expect(statSync(decideKeyFile(p)).mode & 0o777).toBe(0o600)
  })
})

describe('config', () => {
  test('decideApi: off when unset or unusable; the port defaults to 8789', () => {
    expect(decideApiOf(undefined)).toBeUndefined()
    expect(decideApiOf({})).toEqual({ port: 8789 })
    expect(decideApiOf({ port: 9000, judge: 'openrouter' })).toEqual({ port: 9000, judge: 'openrouter' })
    expect(decideApiOf({ port: 70000 })).toBeUndefined()
    expect(decideApiOf({ port: 9000, judge: 'gpt' })).toEqual({ port: 9000 })
    const dir = mkdtempSync(join(tmpdir(), 'mmhub-decide-cfg-'))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ decideApi: { port: 9100 } }))
    expect(loadConfig(join(dir, 'config.json')).decideApi).toEqual({ port: 9100 })
  })
})
