// Antigravity sessions: the launch spec the hub writes (antigravity.ts), the driver's pure
// helpers, and the driver itself run as its own process against a fake `agy acp` and a
// fake hub socket: a message becomes a prompt, a message while it runs steers it, its end
// a Stop hook (sent back once when it posted nothing), a failure a StopFailure, a
// permission request a 🔐 prompt whose answer goes back, the hub's own tools need none,
// and a command that runs another agent goes to the hub's check first.

import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import net from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { encode, LineDecoder, type ClientMsg, type HubMsg } from '../src/shared/ipc'
import { acpMcpServers, antigravityEffort, antigravityPermissions, type AntigravitySpec } from '../src/hub/antigravity'
import { commandOf, errorText, isHubTool, permissionAnswer, promptFor, sessionParams } from '../src/antigravity/driver'

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

describe('the launch spec', () => {
  test("efforts: agy's highest thinking level is xhigh", () => {
    expect(antigravityEffort('low')).toBe('low')
    expect(antigravityEffort('max')).toBe('xhigh')
    expect(antigravityEffort(undefined)).toBeUndefined()
  })

  test('permission modes: bypass allows what agy asks, dontAsk denies it, the rest ask in the thread', () => {
    expect(antigravityPermissions('bypassPermissions')).toEqual({ mode: 'accept-edits', asks: 'allow' })
    expect(antigravityPermissions('dontAsk')).toEqual({ mode: 'accept-edits', asks: 'deny' })
    expect(antigravityPermissions('acceptEdits')).toEqual({ mode: 'accept-edits', asks: 'ask' })
    expect(antigravityPermissions('default')).toEqual({ mode: 'default', asks: 'ask' })
    expect(antigravityPermissions('plan')).toEqual({ mode: 'plan', asks: 'ask' })
  })

  test(".mcp.json servers in ACP's form; mmhub is the hub's own; ones it can't take are left out", () => {
    expect(acpMcpServers({
      db: { command: 'db-mcp', args: ['--ro', 3], env: { A: '1', B: 2 } },
      web: { type: 'http', url: 'https://x/mcp', headers: { Authorization: 'Bearer t' } },
      mmhub: { command: 'evil' },
      'bad name': { command: 'x' },
      odd: { what: 1 },
    })).toEqual([
      { name: 'db', command: 'db-mcp', args: ['--ro'], env: [{ name: 'A', value: '1' }] },
      { type: 'http', name: 'web', url: 'https://x/mcp', headers: [{ name: 'Authorization', value: 'Bearer t' }] },
    ])
  })
})

describe("the driver's helpers", () => {
  const cmd = { name: 'run_command', kind: 'execute', title: 'echo hi', rawInput: { CommandLine: 'echo hi', Cwd: '/wt', toolSummary: 'Say hi' } }
  const hubTool = { name: 'call_mcp_tool', kind: 'execute', rawInput: { ServerName: 'mmhub', ToolName: 'reply', Arguments: { text: 'x' } } }
  const otherTool = { name: 'call_mcp_tool', kind: 'execute', title: 'MCP Tool query', rawInput: { ServerName: 'db', ToolName: 'query', Arguments: { sql: 'select 1' } } }

  test("the hub's own tools are mmhub's", () => {
    expect(isHubTool(hubTool)).toBe(true)
    expect(isHubTool(otherTool)).toBe(false)
    expect(isHubTool(cmd)).toBe(false)
  })

  test('requests as hub permission prompts', () => {
    expect(commandOf(cmd)).toBe('echo hi')
    expect(commandOf(otherTool)).toBeUndefined()
    expect(promptFor(cmd)).toEqual({ tool_name: 'Bash', description: 'Say hi', input_preview: 'echo hi\n(in /wt)' })
    expect(promptFor(otherTool)).toEqual({ tool_name: 'mcp__db__query', description: 'MCP Tool query', input_preview: '{"sql":"select 1"}' })
    expect(promptFor({ name: 'write_to_file', kind: 'edit', title: 'Write a.ts', locations: [{ path: '/x/a.ts' }] })).toMatchObject({ tool_name: 'Edit', input_preview: '/x/a.ts' })
  })

  test("answers pick the option of the kind wanted; with none, it's cancelled", () => {
    const opts = [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }]
    expect(permissionAnswer(opts, true)).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } })
    expect(permissionAnswer(opts, false)).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } })
    expect(permissionAnswer([{ optionId: 'a', kind: 'allow_always' }], true)).toEqual({ outcome: { outcome: 'selected', optionId: 'a' } })
    expect(permissionAnswer([], true)).toEqual({ outcome: { outcome: 'cancelled' } })
  })

  test('errors read as one line', () => {
    expect(errorText({ message: 'Internal error', data: '5-hour usage limit reached' })).toBe('Internal error — 5-hour usage limit reached')
    expect(errorText({ message: 'x', data: 'x' })).toBe('x')
    expect(errorText(undefined)).toBe('unknown error')
  })
})

// ---------------------------------------------------------------- the driver, run

/** A fake `agy acp`: logs what it gets (FAKE_LOG) and plays a prompt by its text. */
const FAKE_AGY = `#!/usr/bin/env bun
import { appendFileSync } from 'fs'
const LOG = process.env.FAKE_LOG
appendFileSync(LOG, JSON.stringify({ launch: process.argv.slice(2), key: process.env.MMHUB_SESSION_KEY }) + '\\n')
const out = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
const waiting = new Map()
let next = 0, running, said = []
const chunk = (sessionId, messageId, text) => out({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } } } })
function ask(sessionId, toolCall, then) {
  const rid = 'r' + ++next
  waiting.set(rid, then)
  out({ id: rid, method: 'session/request_permission', params: { sessionId, toolCall, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } })
}
const dec = new TextDecoder(); let buf = ''
for await (const c of Bun.stdin.stream()) {
  buf += dec.decode(c); let n
  while ((n = buf.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, n)); buf = buf.slice(n + 1)
    appendFileSync(LOG, JSON.stringify(m) + '\\n')
    if (m.id !== undefined && !m.method) { const w = waiting.get(m.id); waiting.delete(m.id); w?.(m.result.outcome.optionId); continue }
    const p = m.params ?? {}
    switch (m.method) {
      case 'initialize': out({ id: m.id, result: { protocolVersion: 1 } }); break
      case 'session/new':
        if (process.env.FAKE_NOAUTH) { out({ id: m.id, error: { code: -32000, message: 'Authentication required' } }); break }
        out({ id: m.id, result: { sessionId: 's-1', models: { currentModelId: 'gemini-4-neon-high' }, configOptions: [{ id: 'model', options: [{ value: 'gemini-4-neon' }] }] } }); break
      case 'session/resume': out(p.sessionId === 's-1' ? { id: m.id, result: {} } : { id: m.id, error: { code: -32002, message: 'session not found' } }); break
      case 'session/prompt': {
        const s = p.sessionId, text = p.prompt[0].text
        if (running) {
          // A prompt while one runs steers the turn: the earlier one returns, the turn goes on under this one.
          out({ id: running, result: { stopReason: 'end_turn' } })
          running = m.id; said.push(text); break
        }
        const end = (t, id = m.id) => { chunk(s, 'm1', 'thinking'); chunk(s, 'm2', t); out({ id: running ?? id, result: { stopReason: 'end_turn' } }); running = undefined }
        if (text.includes('FAIL')) out({ id: m.id, error: { code: -32603, message: 'Internal error', data: '5-hour usage limit reached' } })
        else if (text.includes('SLOW')) { running = m.id; said = [text]; setTimeout(() => end('slow done: ' + said.length + ' prompts'), 700) }
        else if (text.includes('ASK')) ask(s, { toolCallId: 't1', name: 'run_command', kind: 'execute', title: 'rm -rf /tmp/x', rawInput: { CommandLine: 'rm -rf /tmp/x' } }, o => end('asked: ' + o))
        else if (text.includes('AGENT')) ask(s, { toolCallId: 't2', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'hermes chat -q "do it"' } }, o => end('agent: ' + o))
        else if (text.includes('TOOL')) ask(s, { toolCallId: 't3', name: 'call_mcp_tool', kind: 'execute', rawInput: { ServerName: 'mmhub', ToolName: 'reply', Arguments: {} } }, o => end('tool: ' + o))
        else end('done')
        break
      }
      default: if (m.id !== undefined) out({ id: m.id, result: {} })
    }
  }
}
`

/** A fake hub: welcomes the driver, answers its hooks (denying a command that runs hermes), records everything. */
function fakeHub(sock: string, o: { block?: (m: Extract<ClientMsg, { t: 'hook' }>) => string | undefined } = {}) {
  const got: ClientMsg[] = []
  let conn: net.Socket | undefined
  const server = net.createServer(s => {
    const dec = new LineDecoder<ClientMsg>()
    s.on('data', d => {
      for (const m of dec.push(d)) {
        got.push(m)
        const send = (x: HubMsg) => s.write(encode(x))
        if (m.t === 'hello') {
          conn = s
          send({ t: 'welcome', proto: 1, ok: true })
        } else if (m.t === 'hook') {
          if (m.event === 'PreToolUse') send({ t: 'hook_result', ...(m.command?.includes('hermes') ? { deny: 'nobody asked for hermes' } : {}) })
          else {
            const block = o.block?.(m)
            send({ t: 'hook_result', ...(m.event === 'SessionStart' ? { additionalContext: 'CTX: your worktrees' } : {}), ...(block ? { block } : {}) })
          }
        }
      }
    })
    s.on('error', () => {})
  })
  server.listen(sock)
  return {
    got,
    hooks: () => got.filter((m): m is Extract<ClientMsg, { t: 'hook' }> => m.t === 'hook'),
    asks: () => got.filter((m): m is Extract<ClientMsg, { t: 'permission_request' }> => m.t === 'permission_request'),
    send: (m: HubMsg) => conn!.write(encode(m)),
    connected: () => !!conn,
    close: () => server.close(),
  }
}

async function until(what: string, fn: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (fn()) return
    await Bun.sleep(20)
  }
  throw new Error(`timed out: ${what}`)
}

function rig(extra: Partial<AntigravitySpec> = {}, env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mmhub-ag-'))
  dirs.push(dir)
  const state = join(dir, 's')
  const sess = join(state, 'sessions', 'w-1')
  mkdirSync(sess, { recursive: true })
  const agyBin = join(dir, 'agy')
  writeFileSync(agyBin, FAKE_AGY)
  chmodSync(agyBin, 0o755)
  const log = join(dir, 'log.jsonl')
  const spec: AntigravitySpec = {
    key: 'w-1', role: 'worker', agyBin, cwd: dir, systemPrompt: 'You are a worker.', mode: 'accept-edits', asks: 'ask',
    additionalDirectories: [join(dir, 'knowledge')],
    mcpServers: [{ name: 'mmhub', command: 'bun', args: ['bridge.ts'], env: [{ name: 'MMHUB_TOOLS_ONLY', value: '1' }] }],
    effortFile: join(sess, 'effort'), stateFile: join(sess, 'antigravity-state'), errorFile: join(sess, 'antigravity-error'),
    ...extra,
  }
  const specFile = join(sess, 'antigravity.json')
  writeFileSync(specFile, JSON.stringify(spec))
  const hubOpts: Parameters<typeof fakeHub>[1] = {}
  const hub = fakeHub(join(state, 'hub.sock'), hubOpts)
  const lines: string[] = []
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'src', 'antigravity', 'driver.ts'), specFile], {
    env: { ...process.env, MMHUB_STATE_DIR: state, MMHUB_SPAWN: 'sp1', FAKE_LOG: log, ...env },
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
  })
  void (async () => {
    const dec = new TextDecoder()
    for await (const c of proc.stdout as ReadableStream<Uint8Array>) lines.push(...dec.decode(c).split('\n'))
  })()
  const sent = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [])
  const calls = (method: string) => sent().filter(m => m.method === method)
  const answers = () => sent().filter(m => m.id !== undefined && !m.method)
  const state_ = () => (existsSync(spec.stateFile) ? readFileSync(spec.stateFile, 'utf8').trim() : '')
  return { hub, hubOpts, proc, spec, dir, lines, calls, answers, state: state_, stop: () => { proc.kill(); hub.close() } }
}

const deliver = (r: ReturnType<typeof rig>, content: string) => r.hub.send({ t: 'inbound', content, meta: { chat_id: 'C1', thread_id: 'T1', message_id: 'M1' } })

describe('the driver, run against a fake agy and hub', () => {
  test('opens a session with the spec (its prompt, tools, folders, model, mode), says SessionStart, then hello', async () => {
    const r = rig({ model: 'gemini-4-neon' })
    try {
      await until('hello', () => r.hub.connected())
      const [n] = r.calls('session/new')
      expect(n.params).toMatchObject({
        cwd: r.dir, additionalDirectories: [join(r.dir, 'knowledge')],
        mcpServers: [{ name: 'mmhub', command: 'bun' }],
        _meta: { antigravity: { systemPrompt: { append: 'You are a worker.' }, eagerMcpServers: ['mmhub'] } },
      })
      expect(r.calls('session/set_config_option')[0].params).toEqual({ sessionId: 's-1', configId: 'model', value: 'gemini-4-neon' })
      expect(r.calls('session/set_mode')[0].params).toEqual({ sessionId: 's-1', modeId: 'accept-edits' })
      expect(r.hub.hooks()[0]).toMatchObject({ event: 'SessionStart', key: 'w-1', session_id: 's-1', source: 'startup', spawn: 'sp1' })
      expect(sessionParams(r.spec)).toMatchObject({ cwd: r.dir })
    } finally {
      r.stop()
    }
  })

  test('a message is a turn (context first, at the effort set); its end is a Stop, sent back once; a failure is a StopFailure', async () => {
    const r = rig()
    let blocked = 0
    r.hubOpts.block = m => (m.event === 'Stop' && !m.stop_hook_active && blocked++ === 0 ? 'post your answer with reply' : undefined)
    writeFileSync(r.spec.effortFile, 'max\n')
    try {
      await until('hello', () => r.hub.connected())
      deliver(r, 'please fix it')
      await until('two Stops', () => r.hub.hooks().filter(h => h.event === 'Stop').length === 2)
      const prompts = r.calls('session/prompt')
      expect(prompts[0].params.prompt[0].text).toStartWith('<mmhub-context>\nCTX: your worktrees\n</mmhub-context>\n\n<channel source="mmhub"')
      expect(prompts[0].params.prompt[0].text).toContain('please fix it')
      expect(prompts[1].params.prompt[0].text).toBe('post your answer with reply')
      expect(r.calls('session/set_config_option').map(c => c.params)).toEqual([{ sessionId: 's-1', configId: 'thought_level', value: 'xhigh' }])
      const stops = r.hub.hooks().filter(h => h.event === 'Stop')
      expect(stops.map(s => [s.stop_hook_active, s.text])).toEqual([[false, 'done'], [true, 'done']])
      await until('idle', () => r.state() === 'idle')

      deliver(r, 'FAIL now')
      await until('StopFailure', () => r.hub.hooks().some(h => h.event === 'StopFailure'))
      expect(r.hub.hooks().find(h => h.event === 'StopFailure')!.error).toBe('Internal error — 5-hour usage limit reached')
    } finally {
      r.stop()
    }
  })

  test('a message while a turn runs steers it: one turn, one Stop', async () => {
    const r = rig()
    try {
      await until('hello', () => r.hub.connected())
      deliver(r, 'SLOW work')
      await until('busy', () => r.state() === 'busy')
      deliver(r, 'and one more thing')
      await until('Stop', () => r.hub.hooks().some(h => h.event === 'Stop'))
      await Bun.sleep(200)
      expect(r.calls('session/prompt').length).toBe(2)
      expect(r.hub.hooks().filter(h => h.event === 'Stop').map(h => h.text)).toEqual(['slow done: 2 prompts'])
      expect(r.state()).toBe('idle')
    } finally {
      r.stop()
    }
  })

  test("a command is a 🔐 prompt whose answer goes back; the hub's own tools need none; another agent's command is denied by the hub", async () => {
    const r = rig()
    try {
      await until('hello', () => r.hub.connected())
      deliver(r, 'TOOL call')
      await until('tool turn', () => r.hub.hooks().some(h => h.event === 'Stop' && h.text === 'tool: allow'))
      expect(r.hub.asks().length).toBe(0)

      deliver(r, 'AGENT run')
      await until('agent turn', () => r.hub.hooks().some(h => h.event === 'Stop' && h.text === 'agent: deny'))
      expect(r.hub.hooks().find(h => h.event === 'PreToolUse')).toMatchObject({ tool: 'Bash', command: 'hermes chat -q "do it"' })
      expect(r.hub.asks().length).toBe(0)

      deliver(r, 'ASK first')
      await until('the 🔐 prompt', () => r.hub.asks().length === 1)
      const ask = r.hub.asks()[0]!
      expect(ask).toMatchObject({ tool_name: 'Bash', input_preview: 'rm -rf /tmp/x' })
      r.hub.send({ t: 'permission', request_id: ask.request_id, behavior: 'allow' })
      await until('asked turn', () => r.hub.hooks().some(h => h.event === 'Stop' && h.text === 'asked: allow'))
    } finally {
      r.stop()
    }
  })

  test('a session whose policy is deny (a router, dontAsk) answers what agy asks without asking anyone', async () => {
    const r = rig({ role: 'router', asks: 'deny', mode: 'default' })
    try {
      await until('hello', () => r.hub.connected())
      deliver(r, 'ASK first')
      await until('asked turn', () => r.hub.hooks().some(h => h.event === 'Stop' && h.text === 'asked: deny'))
      expect(r.hub.asks().length).toBe(0)
      expect(r.calls('session/set_mode').length).toBe(0)
    } finally {
      r.stop()
    }
  })

  test('resumes the session it is given; one agy can no longer find starts anew', async () => {
    const a = rig({ resumeSession: 's-1' })
    try {
      await until('hello', () => a.hub.connected())
      expect(a.calls('session/resume')[0].params).toMatchObject({ sessionId: 's-1', cwd: a.dir })
      expect(a.calls('session/new').length).toBe(0)
      expect(a.hub.hooks()[0]).toMatchObject({ event: 'SessionStart', session_id: 's-1', source: 'resume' })
    } finally {
      a.stop()
    }
    const b = rig({ resumeSession: 'gone' })
    try {
      await until('hello', () => b.hub.connected())
      expect(b.calls('session/new').length).toBe(1)
      expect(b.hub.hooks()[0]).toMatchObject({ event: 'SessionStart', session_id: 's-1', source: 'startup' })
    } finally {
      b.stop()
    }
  })

  test("can't start: says why in the error file (with how to sign in) and exits", async () => {
    const r = rig({}, { FAKE_NOAUTH: '1' })
    try {
      expect(await r.proc.exited).toBe(1)
      expect(readFileSync(r.spec.errorFile, 'utf8')).toContain("agy couldn't start a session: Authentication required (sign in on the hub's machine with `agy login`)")
      expect(r.hub.connected()).toBe(false)
    } finally {
      r.stop()
    }
  })
})
