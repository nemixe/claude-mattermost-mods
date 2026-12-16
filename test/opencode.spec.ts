// OpenCode sessions: the launch spec the hub writes (opencode.ts), the driver's pure
// helpers, and the driver itself run as its own process against a fake `opencode acp` (and
// `opencode serve`) and a fake hub socket: a message becomes a prompt, a message while one
// runs steers it through OpenCode's server API (what the turn didn't take goes in when it
// ends), as one turn to the hub, its end is a Stop hook (sent back once
// when it posted nothing), a failure a StopFailure, a permission request a 🔐 prompt whose
// answer goes back, the hub's own tools need none, and a command that runs another agent
// goes to the hub's check first.

import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'fs'
import net from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { encode, LineDecoder, type ClientMsg, type HubMsg } from '../src/shared/ipc'
import { paths } from '../src/shared/paths'
import { classifyFailure } from '../src/hub/lifecycle'
import { opencodeEffort, opencodePermissions, opencodeReadsAgentsMd, ROUTER_PERMISSIONS, writeOpencodeSpec, type OpencodeSpec } from '../src/hub/opencode'
import type { Workspace } from '../src/hub/workspaces'
import { channelText } from '../src/codex/driver'
import { acpEnv, commandOf, isHubTool, modelValue, promptFor, serverAddress, sessionParams, steerEnv, toolsInCode } from '../src/opencode/driver'

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})
const tmp = (prefix: string) => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  dirs.push(d)
  return d
}

describe('the launch spec', () => {
  test('efforts: the same level when the model has it, else the highest below it, else its default', () => {
    expect(opencodeEffort('max', ['none', 'high', 'default'])).toBe('high')
    expect(opencodeEffort('high', ['none', 'high', 'default'])).toBe('high')
    expect(opencodeEffort('low', ['none', 'high', 'default'])).toBe('default')
    expect(opencodeEffort('xhigh', ['low', 'medium', 'high'])).toBe('high')
    expect(opencodeEffort('medium', ['low', 'medium', 'high'])).toBe('medium')
    expect(opencodeEffort('low', ['high'])).toBeUndefined()
    expect(opencodeEffort('max', [])).toBeUndefined()
    expect(opencodeEffort(undefined, ['high'])).toBeUndefined()
  })

  test('permission modes: every session asks before a command and has no question tool; edits ask only in default', () => {
    const base = { question: 'deny', shell: 'ask' } as const
    expect(opencodePermissions('bypassPermissions')).toEqual({ mode: 'build', asks: 'allow', permission: { ...base, edit: 'allow' } })
    expect(opencodePermissions('dontAsk')).toEqual({ mode: 'build', asks: 'deny', permission: { ...base, edit: 'allow' } })
    expect(opencodePermissions('acceptEdits')).toEqual({ mode: 'build', asks: 'ask', permission: { ...base, edit: 'allow' } })
    expect(opencodePermissions('auto')).toEqual({ mode: 'build', asks: 'ask', permission: { ...base, edit: 'allow' } })
    expect(opencodePermissions('default')).toEqual({ mode: 'build', asks: 'ask', permission: { ...base, edit: 'ask' } })
    expect(opencodePermissions('plan')).toEqual({ mode: 'plan', asks: 'ask', permission: base })
    expect(ROUTER_PERMISSIONS).toEqual({ mode: 'build', asks: 'deny', permission: { question: 'deny', shell: 'deny', edit: 'deny' } })
  })

  test("OpenCode reads the workspace's AGENTS.md in its folder, and from a worktree in it when the workspace is in the home folder", () => {
    const home = tmp('mmhub-oc-home-')
    const ws = join(home, 'ws'), wt = join(ws, '.worktrees', 'w1')
    mkdirSync(wt, { recursive: true })
    expect(opencodeReadsAgentsMd(ws, ws, home)).toBe(false) // it has none
    writeFileSync(join(ws, 'AGENTS.md'), 'x')
    expect(opencodeReadsAgentsMd(ws, ws, home)).toBe(true)
    expect(opencodeReadsAgentsMd(ws, wt, home)).toBe(true)
    expect(opencodeReadsAgentsMd(ws, wt, tmp('mmhub-oc-elsewhere-'))).toBe(false)
    expect(opencodeReadsAgentsMd(ws, home, home)).toBe(false)
  })

  test("the spec: the session's prompt goes to OpenCode as the mmhub server's instructions; its folders; the servers OpenCode takes", () => {
    const home = tmp('mmhub-oc-spec-')
    const wsDir = join(home, 'ws'), repo = join(home, 'repo'), wt = join(wsDir, '.worktrees', 'w1')
    mkdirSync(join(repo, '.git'), { recursive: true })
    mkdirSync(wt, { recursive: true })
    writeFileSync(join(wsDir, 'CLAUDE.md'), 'Be terse.')
    writeFileSync(join(wsDir, '.mcp.json'), JSON.stringify({ mcpServers: { db: { command: 'db-mcp' }, web: { type: 'http', url: 'https://x/mcp' }, old: { type: 'sse', url: 'https://x/sse' } } }))
    const workspace = { name: 'demo', dir: wsDir, repos: [{ name: 'repo', path: repo }] } as Workspace
    const base = { paths: paths(join(home, 'state')), workspace, opencodeBin: '/bin/opencode', bunBin: '/bin/bun', root: '/root', permissionMode: 'acceptEdits', reports: 'router' as const, home }

    const w = writeOpencodeSpec({ ...base, key: 'w-1', role: 'worker', cwd: wt, prompt: 'You fix things.', model: 'opencode-go/kimi-k3', defaultEffort: 'high' })
    expect(w.spec).toMatchObject({
      key: 'w-1', role: 'worker', opencodeBin: '/bin/opencode', cwd: wt, model: 'opencode-go/kimi-k3', mode: 'build', asks: 'ask', defaultEffort: 'high',
      config: { permission: { question: 'deny', shell: 'ask', edit: 'allow' } },
      additionalDirectories: [join(wsDir, 'knowledge'), join(wsDir, 'inbox'), join(repo, '.git')],
    })
    expect(w.spec.resumeSession).toBeUndefined()
    // OpenCode takes no SSE servers; mmhub's bridge is the hub's.
    expect(w.spec.mcpServers.map(s => s.name)).toEqual(['db', 'web', 'mmhub'])
    const mmhub = w.spec.mcpServers.at(-1) as { command: string; args: string[]; env: { name: string; value: string }[] }
    expect(mmhub).toMatchObject({ command: '/bin/bun', args: ['/root/src/bridge/server.ts'] })
    expect(Object.fromEntries(mmhub.env.map(e => [e.name, e.value]))).toMatchObject({ MMHUB_SESSION_KEY: 'w-1', MMHUB_ROLE: 'worker', MMHUB_TOOLS_ONLY: '1', MMHUB_REPORTS: 'router', MMHUB_INSTRUCTIONS_FILE: w.files.prompt })
    expect(JSON.parse(readFileSync(w.specFile, 'utf8'))).toEqual(w.spec)
    expect(statSync(w.specFile).mode & 0o777).toBe(0o600)
    // No AGENTS.md for OpenCode to find: the workspace's CLAUDE.md comes with the instructions.
    const prompt = readFileSync(w.files.prompt, 'utf8')
    expect(prompt).toContain('You fix things.')
    expect(prompt).toContain('Be terse.')
    // Like Claude's system prompt, fixed when the session is made.
    writeOpencodeSpec({ ...base, key: 'w-1', role: 'worker', cwd: wt, prompt: 'Something else.', resumeSession: 'ses_1' })
    expect(readFileSync(w.files.prompt, 'utf8')).toBe(prompt)

    // A router in the workspace folder reads AGENTS.md (a link to CLAUDE.md) itself, and only reads the repos.
    writeFileSync(join(wsDir, 'AGENTS.md'), 'Be terse.')
    const r = writeOpencodeSpec({ ...base, key: 'r-1', role: 'router', cwd: wsDir, prompt: 'You route.', readOnly: true, permissionMode: 'bypassPermissions' })
    expect(r.spec).toMatchObject({ mode: 'build', asks: 'deny', config: { permission: ROUTER_PERMISSIONS.permission }, additionalDirectories: [repo] })
    expect(readFileSync(r.files.prompt, 'utf8')).not.toContain('## Workspace instructions')
  })
})

describe("the driver's helpers", () => {
  const shell = { toolCallId: 't1', name: 'shell', title: 'rm -rf /tmp/x', kind: 'execute', status: 'pending', rawInput: { command: 'rm -rf /tmp/x', cwd: '/wt' } }
  const hubCode = { toolCallId: 't2', name: 'execute', kind: 'other', rawInput: { code: 'const r = await tools.mmhub.reply({ text: "x" }); return r;' } }
  const mixed = { name: 'execute', kind: 'other', rawInput: { code: 'await tools.mmhub.reply({}); return await tools["db"].query({ sql: "select 1" })' } }
  const dbCode = { name: 'execute', kind: 'other', rawInput: { code: 'return await tools.db.query({ sql: "select 1" })' } }

  test('the MCP tools code calls', () => {
    expect(toolsInCode(hubCode.rawInput.code)).toEqual(['mmhub.reply'])
    expect(toolsInCode(mixed.rawInput.code)).toEqual(['mmhub.reply', 'db.query'])
    expect(toolsInCode('const x = 1')).toEqual([])
  })

  test("the hub's own tools are mmhub's: by name, or from code that calls only them", () => {
    expect(isHubTool(hubCode)).toBe(true)
    expect(isHubTool({ name: 'mmhub_reply' })).toBe(true)
    expect(isHubTool(mixed)).toBe(false)
    expect(isHubTool(dbCode)).toBe(false)
    expect(isHubTool({ name: 'execute', rawInput: { code: 'const x = 1' } })).toBe(false)
    expect(isHubTool(shell)).toBe(false)
  })

  test('requests as hub permission prompts', () => {
    expect(commandOf(shell)).toBe('rm -rf /tmp/x')
    expect(commandOf(hubCode)).toBeUndefined()
    expect(promptFor(shell, '/wt')).toEqual({ tool_name: 'Bash', description: 'Run a command', input_preview: 'rm -rf /tmp/x' })
    expect(promptFor({ ...shell, rawInput: { ...shell.rawInput, description: 'Clean up' } }, '/elsewhere')).toEqual({ tool_name: 'Bash', description: 'Clean up', input_preview: 'rm -rf /tmp/x\n(in /wt)' })
    expect(promptFor(dbCode)).toMatchObject({ tool_name: 'mcp__db__query', description: 'Call db.query' })
    expect(promptFor(mixed)).toMatchObject({ tool_name: 'execute', description: 'Call mmhub.reply, db.query' })
    expect(promptFor({ name: 'edit', kind: 'edit', title: 'Edit a.ts', locations: [{ path: '/x/a.ts' }] })).toMatchObject({ tool_name: 'Edit', input_preview: '/x/a.ts' })
  })

  test('a bare model name is the one provider/model that ends in it', () => {
    const offered = ['opencode-go/hy4', 'opencode-go/kimi-k3', 'anthropic/claude-x', 'openrouter/claude-x']
    expect(modelValue('kimi-k3', offered)).toBe('opencode-go/kimi-k3')
    expect(modelValue('claude-x', offered)).toBe('claude-x') // two of them: as given
    expect(modelValue('anthropic/claude-x', offered)).toBe('anthropic/claude-x')
    expect(modelValue('nope', offered)).toBe('nope')
  })

  test("opencode acp's env carries the session's config", () => {
    expect(acpEnv({ key: 'w-1', config: { permission: { shell: 'ask' } } }, { PATH: '/bin' })).toEqual({ PATH: '/bin', MMHUB_SESSION_KEY: 'w-1', OPENCODE_CONFIG_CONTENT: '{"permission":{"shell":"ask"}}' })
  })

  test("the steering server's env: its password, none of OpenCode's config, the same data folder", () => {
    const env = { PATH: '/bin', HOME: '/h', XDG_DATA_HOME: '/d', OPENCODE_CONFIG: '/c.json', OPENCODE_CONFIG_DIR: '/c', OPENCODE_CONFIG_CONTENT: '{"mcp":{}}', GONE: undefined }
    expect(steerEnv('pw', '/s/cfg', env)).toEqual({
      PATH: '/bin', HOME: '/h', XDG_DATA_HOME: '/d',
      OPENCODE_PASSWORD: 'pw', XDG_CONFIG_HOME: '/s/cfg', OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_CONFIG_CONTENT: '{}',
    })
  })

  test('where opencode serve listens: its first line', () => {
    expect(serverAddress('{"url":"http://127.0.0.1:60912"}')).toBe('http://127.0.0.1:60912')
    expect(serverAddress('{"url":"http://127.0.0.1:60912/"}')).toBe('http://127.0.0.1:60912')
    expect(serverAddress('{"url":"/tmp/x.sock"}')).toBeUndefined()
    expect(serverAddress('listening')).toBeUndefined()
  })
})

// ---------------------------------------------------------------- the driver, run

/**
 * A fake `opencode acp`: logs what it gets (FAKE_LOG) and plays a prompt by its text. As
 * `opencode serve --stdio`, OpenCode's server API for steering: a prompt goes in the session's
 * inbox (FAKE_INBOX, a file both share), which a STEP turn takes in; FAKE_NOSERVE: it exits at
 * once; FAKE_NOAPI: it has no such route.
 */
const FAKE_OPENCODE = `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'fs'
const LOG = process.env.FAKE_LOG, INBOX = process.env.FAKE_INBOX
const inbox = () => existsSync(INBOX) ? JSON.parse(readFileSync(INBOX, 'utf8')) : []
const setInbox = items => writeFileSync(INBOX, JSON.stringify(items))
if (process.argv[2] === 'serve') {
  const e = process.env
  appendFileSync(LOG, JSON.stringify({ serve: process.argv.slice(2), cwd: process.cwd(), configHome: e.XDG_CONFIG_HOME, noProject: e.OPENCODE_DISABLE_PROJECT_CONFIG, config: e.OPENCODE_CONFIG_CONTENT, password: !!e.OPENCODE_PASSWORD }) + '\\n')
  if (e.FAKE_NOSERVE) process.exit(3)
  const auth = 'Basic ' + btoa('opencode:' + e.OPENCODE_PASSWORD)
  let n = 0
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    if (req.headers.get('authorization') !== auth) return new Response('unauthorized', { status: 401 })
    if (e.FAKE_NOAPI) return Response.json({ message: 'Not Found' }, { status: 404 })
    const [, api, sess, sid, what, item] = new URL(req.url).pathname.split('/')
    if (api !== 'api' || sess !== 'session' || sid !== 'ses_1') return Response.json({ _tag: 'SessionNotFoundError', message: 'Session not found: ' + sid }, { status: 404 })
    if (req.method === 'POST' && what === 'prompt') {
      const body = await req.json()
      appendFileSync(LOG, JSON.stringify({ steer: sid, body }) + '\\n')
      const it = { id: 'msg_' + ++n, sessionID: sid, type: 'user', payload: { text: body.text }, delivery: body.delivery }
      setInbox([...inbox(), it])
      return Response.json({ data: it })
    }
    if (req.method === 'GET' && what === 'inbox' && !item) return Response.json({ data: inbox() })
    if (req.method === 'DELETE' && what === 'inbox' && item) {
      appendFileSync(LOG, JSON.stringify({ takeBack: item }) + '\\n')
      setInbox(inbox().filter(i => i.id !== item))
      return new Response(null, { status: 204 })
    }
    return Response.json({ _tag: 'RouteNotFound' }, { status: 404 })
  } })
  process.on('SIGTERM', () => { appendFileSync(LOG, JSON.stringify({ serveExit: 'SIGTERM' }) + '\\n'); process.exit(0) })
  process.stdout.write(JSON.stringify({ url: 'http://127.0.0.1:' + server.port }) + '\\n')
  for await (const _ of Bun.stdin.stream()) {}
  appendFileSync(LOG, JSON.stringify({ serveExit: 'stdin' }) + '\\n')
  process.exit(0)
}
appendFileSync(LOG, JSON.stringify({ launch: process.argv.slice(2), key: process.env.MMHUB_SESSION_KEY, config: process.env.OPENCODE_CONFIG_CONTENT }) + '\\n')
const out = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n')
const opts = [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'opencode-go/hy4', options: [{ value: 'opencode-go/hy4' }, { value: 'opencode-go/kimi-k3' }] },
  { id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'default', options: [{ value: 'none' }, { value: 'high' }, { value: 'default' }] },
  { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'build', options: [{ value: 'build' }, { value: 'plan' }] },
]
const waiting = new Map()
let next = 0, running
const chunk = (sessionId, messageId, text) => out({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } } } })
function ask(sessionId, toolCall, then) {
  const rid = 'r' + ++next
  waiting.set(rid, then)
  out({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call', ...toolCall } } })
  out({ id: rid, method: 'session/request_permission', params: { sessionId, toolCall, options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'always', name: 'Always allow', kind: 'allow_always' }, { optionId: 'reject', name: 'Reject', kind: 'reject_once' }] } })
}
const sh = command => ({ name: 'shell', title: command, kind: 'execute', status: 'pending', rawInput: { command, cwd: process.cwd() } })
const dec = new TextDecoder(); let buf = ''
for await (const c of Bun.stdin.stream()) {
  buf += dec.decode(c); let n
  while ((n = buf.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, n)); buf = buf.slice(n + 1)
    appendFileSync(LOG, JSON.stringify(m) + '\\n')
    if (m.id !== undefined && !m.method) { const w = waiting.get(m.id); waiting.delete(m.id); w?.(m.result.outcome.optionId); continue }
    const p = m.params ?? {}
    switch (m.method) {
      case 'initialize': out({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }); break
      case 'session/new':
        if (process.env.FAKE_NOAUTH) { out({ id: m.id, error: { code: -32000, message: 'Authentication required', data: 'provider authentication required' } }); break }
        out({ id: m.id, result: { sessionId: 'ses_1', configOptions: opts } }); break
      case 'session/resume': out(p.sessionId === 'ses_1' ? { id: m.id, result: { configOptions: opts } } : { id: m.id, error: { code: -32002, message: 'Resource not found', data: 'no session ' + p.sessionId } }); break
      case 'session/set_config_option': {
        const o = opts.find(x => x.id === p.configId)
        if (!o || !o.options.some(v => v.value === p.value)) { out({ id: m.id, error: { code: -32602, message: 'Invalid params', data: 'no ' + p.configId + ' ' + p.value } }); break }
        o.currentValue = p.value
        out({ id: m.id, result: { configOptions: opts } }); break
      }
      case 'session/cancel': if (running) { out({ id: running, result: { stopReason: 'cancelled' } }); running = undefined } break
      case 'session/prompt': {
        // OpenCode takes no prompt while one runs.
        if (running) { out({ id: m.id, error: { code: -32603, message: 'Internal error: Session already has an active ACP prompt' } }); break }
        const s = p.sessionId, text = p.prompt[0].text
        const end = t => { chunk(s, 'm1', 'thinking'); chunk(s, 'm2', t); out({ id: m.id, result: { stopReason: 'end_turn' } }); running = undefined }
        if (text.includes('SLOWFAIL')) { running = m.id; setTimeout(() => { running = undefined; out({ id: m.id, error: { code: -32603, message: 'Internal error', data: 'overloaded' } }) }, 700) }
        else if (text.includes('FAIL')) out({ id: m.id, error: { code: -32603, message: 'Internal error: Upstream request failed: Model is unavailable.', data: { service: 'session', errorName: 'provider.invalid-request' } } })
        else if (text.includes('SLOW')) { running = m.id; setTimeout(() => running === m.id && end('slow done'), 700) }
        else if (text.includes('STEP')) {
          // A turn that, at each step, takes in what steered it (OpenCode's inbox), and ends with it.
          running = m.id
          const t0 = Date.now()
          const step = () => {
            if (running !== m.id) return
            const items = inbox()
            if (items.length) { setInbox([]); return end('took: ' + items.map(i => i.payload.text).join(' | ')) }
            if (Date.now() - t0 > 8000) return end('nothing came')
            setTimeout(step, 30)
          }
          step()
        }
        else if (text.includes('ASK')) ask(s, { toolCallId: 't1', ...sh('rm -rf /tmp/x') }, o => end('asked: ' + o))
        else if (text.includes('AGENT')) ask(s, { toolCallId: 't2', ...sh('hermes chat -q "do it"') }, o => end('agent: ' + o))
        else if (text.includes('TOOL')) ask(s, { toolCallId: 't3', name: 'execute', title: 'execute', kind: 'other', status: 'pending', rawInput: { code: 'const r = await tools.mmhub.reply({ text: "x" }); return r;' } }, o => end('tool: ' + o))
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
    stops: () => got.filter((m): m is Extract<ClientMsg, { t: 'hook' }> => m.t === 'hook' && m.event === 'Stop'),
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

function rig(extra: Partial<OpencodeSpec> = {}, env: Record<string, string> = {}) {
  const dir = tmp('mmhub-oc-')
  const state = join(dir, 's')
  const sess = join(state, 'sessions', 'w-1')
  mkdirSync(sess, { recursive: true })
  const opencodeBin = join(dir, 'opencode')
  writeFileSync(opencodeBin, FAKE_OPENCODE)
  chmodSync(opencodeBin, 0o755)
  const log = join(dir, 'log.jsonl')
  const inboxFile = join(dir, 'inbox.json')
  const spec: OpencodeSpec = {
    key: 'w-1', role: 'worker', opencodeBin, cwd: dir, mode: 'build', asks: 'ask',
    config: { permission: { question: 'deny', shell: 'ask', edit: 'allow' } },
    additionalDirectories: [join(dir, 'knowledge')],
    mcpServers: [{ name: 'mmhub', command: 'bun', args: ['bridge.ts'], env: [{ name: 'MMHUB_TOOLS_ONLY', value: '1' }] }],
    effortFile: join(sess, 'effort'), stateFile: join(sess, 'opencode-state'), errorFile: join(sess, 'opencode-error'),
    ...extra,
  }
  const specFile = join(sess, 'opencode.json')
  writeFileSync(specFile, JSON.stringify(spec))
  const hubOpts: Parameters<typeof fakeHub>[1] = {}
  const hub = fakeHub(join(state, 'hub.sock'), hubOpts)
  const lines: string[] = []
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'src', 'opencode', 'driver.ts'), specFile], {
    env: { ...process.env, MMHUB_STATE_DIR: state, MMHUB_SPAWN: 'sp1', FAKE_LOG: log, FAKE_INBOX: inboxFile, ...env },
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
  })
  void (async () => {
    const dec = new TextDecoder()
    for await (const c of proc.stdout as ReadableStream<Uint8Array>) lines.push(...dec.decode(c).split('\n'))
  })()
  const sent = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l)) : [])
  const calls = (method: string) => sent().filter(m => m.method === method)
  const state_ = () => (existsSync(spec.stateFile) ? readFileSync(spec.stateFile, 'utf8').trim() : '')
  const launches = () => sent().filter(m => m.launch)
  const inbox = () => (existsSync(inboxFile) ? JSON.parse(readFileSync(inboxFile, 'utf8')) : [])
  return { hub, hubOpts, proc, spec, dir, sess, lines, sent, calls, launches, inbox, state: state_, stop: () => { proc.kill(); hub.close() } }
}

const deliver = (r: ReturnType<typeof rig>, content: string) => r.hub.send({ t: 'inbound', content, meta: { chat_id: 'C1', thread_id: 'T1', message_id: 'M1' } })
/** A delivered message as the session gets it. */
const asGot = (content: string) => channelText(content, { chat_id: 'C1', thread_id: 'T1', message_id: 'M1' })

describe('the driver, run against a fake opencode and hub', () => {
  test("opens a session with the spec (its tools, folders, permission config, model, mode), says SessionStart, then hello", async () => {
    const r = rig({ model: 'kimi-k3', mode: 'plan' })
    try {
      await until('hello', () => r.hub.connected())
      expect(r.launches()).toEqual([{ launch: ['acp'], key: 'w-1', config: JSON.stringify(r.spec.config) }])
      const [n] = r.calls('session/new')
      expect(n.params).toEqual({ cwd: r.dir, additionalDirectories: [join(r.dir, 'knowledge')], mcpServers: r.spec.mcpServers })
      expect(sessionParams(r.spec)).toEqual(n.params)
      // A bare model name is the provider/model the session offers.
      expect(r.calls('session/set_config_option').map(c => c.params)).toEqual([
        { sessionId: 'ses_1', configId: 'model', value: 'opencode-go/kimi-k3' },
        { sessionId: 'ses_1', configId: 'mode', value: 'plan' },
      ])
      expect(r.hub.hooks()[0]).toMatchObject({ event: 'SessionStart', key: 'w-1', session_id: 'ses_1', source: 'startup', spawn: 'sp1' })
      expect(r.state()).toBe('idle')
    } finally {
      r.stop()
    }
  })

  test("a model the session doesn't offer: it says so and goes on with OpenCode's default", async () => {
    const r = rig({ model: 'nope' })
    try {
      await until('hello', () => r.hub.connected())
      expect(r.calls('session/set_config_option').map(c => c.params.value)).toEqual(['nope'])
      expect(r.lines.join('\n')).toContain("couldn't use model nope")
    } finally {
      r.stop()
    }
  })

  test('a message is a turn (context first, at the nearest effort); its end is a Stop, sent back once; a failure is a StopFailure', async () => {
    const r = rig()
    let blocked = 0
    r.hubOpts.block = m => (m.event === 'Stop' && !m.stop_hook_active && blocked++ === 0 ? 'post your answer with reply' : undefined)
    writeFileSync(r.spec.effortFile, 'max\n')
    try {
      await until('hello', () => r.hub.connected())
      deliver(r, 'please fix it')
      await until('two Stops', () => r.hub.stops().length === 2)
      const prompts = r.calls('session/prompt')
      expect(prompts[0].params.prompt[0].text).toStartWith('<mmhub-context>\nCTX: your worktrees\n</mmhub-context>\n\n<channel source="mmhub"')
      expect(prompts[0].params.prompt[0].text).toContain('please fix it')
      expect(prompts[1].params.prompt[0].text).toBe('post your answer with reply')
      // max → high, the highest the model has; set once.
      expect(r.calls('session/set_config_option').map(c => c.params)).toEqual([{ sessionId: 'ses_1', configId: 'effort', value: 'high' }])
      expect(r.hub.stops().map(s => [s.stop_hook_active, s.text])).toEqual([[false, 'done'], [true, 'done']])
      await until('idle', () => r.state() === 'idle')

      deliver(r, 'FAIL now')
      await until('StopFailure', () => r.hub.hooks().some(h => h.event === 'StopFailure'))
      const err = r.hub.hooks().find(h => h.event === 'StopFailure')!.error!
      expect(err).toBe('Internal error: Upstream request failed: Model is unavailable. — {"service":"session","errorName":"provider.invalid-request"}')
      // The hub doesn't retry it: asking again won't make the model available.
      expect(classifyFailure(err)).toBe('fatal')
      await until('idle', () => r.state() === 'idle')
    } finally {
      r.stop()
    }
  })

  test("a message during a turn steers it through OpenCode's server API: the turn takes it at its next step; one turn, one Stop", async () => {
    const r = rig()
    try {
      await until('hello', () => r.hub.connected())
      deliver(r, 'STEP work')
      await until('busy', () => r.state() === 'busy')
      deliver(r, 'and one more thing')
      await until('Stop', () => r.hub.stops().length === 1)
      // One prompt: the message went into the running turn, not a turn of its own.
      expect(r.calls('session/prompt').length).toBe(1)
      expect(r.hub.stops().map(h => [h.stop_hook_active, h.text])).toEqual([[false, `took: ${asGot('and one more thing')}`]])
      expect(r.sent().filter(m => m.steer).map(m => [m.steer, m.body])).toEqual([['ses_1', { text: asGot('and one more thing'), delivery: 'steer', resume: false }]])
      // Its own server, with a password and none of OpenCode's config (no MCP servers), in the session's folder.
      const serve = r.sent().find(m => m.serve)
      expect(serve).toEqual({ serve: ['serve', '--stdio', '--port', '0'], cwd: r.dir, configHome: join(r.sess, 'opencode-steer-config'), noProject: '1', config: '{}', password: true })
      expect(r.lines.join('\n')).toContain('(into the running turn, at its next step)')
      // Idle: the server goes, and nothing was taken back.
      await until('idle', () => r.state() === 'idle')
      await until('server gone', () => r.sent().some(m => m.serveExit))
      expect(r.sent().some(m => m.takeBack)).toBe(false)
      // The next turn's first steer starts one again.
      deliver(r, 'STEP again')
      await until('busy', () => r.state() === 'busy')
      deliver(r, 'last thing')
      await until('second Stop', () => r.hub.stops().length === 2)
      expect(r.hub.stops()[1]!.text).toBe(`took: ${asGot('last thing')}`.slice(0, 200))
      expect(r.sent().filter(m => m.serve).length).toBe(2)
    } finally {
      r.stop()
    }
  })

  test("what the turn didn't take (it came after its last step) is taken back, and the turn goes on with it: one Stop", async () => {
    const r = rig()
    try {
      await until('hello', () => r.hub.connected())
      deliver(r, 'SLOW work')
      await until('busy', () => r.state() === 'busy')
      deliver(r, 'and one more thing')
      deliver(r, 'and another')
      await until('Stop', () => r.hub.stops().length === 1)
      expect(r.sent().filter(m => m.steer).length).toBe(2)
      expect(r.sent().filter(m => m.takeBack).length).toBe(2)
      expect(r.inbox()).toEqual([])
      const prompts = r.calls('session/prompt')
      expect(prompts.length).toBe(2)
      expect(prompts[1].params.prompt[0].text).toBe(`${asGot('and one more thing')}\n\n${asGot('and another')}`)
      expect(r.hub.stops().map(h => [h.stop_hook_active, h.text])).toEqual([[false, 'done']])
      expect(r.hub.hooks().some(h => h.event === 'StopFailure')).toBe(false)
      await until('idle', () => r.state() === 'idle')
      await Bun.sleep(200)
      expect(r.hub.stops().length).toBe(1)
    } finally {
      r.stop()
    }
  })

  test('a turn that fails takes back what steered it and drops it: the hub sends that again with its retry', async () => {
    const r = rig()
    try {
      await until('hello', () => r.hub.connected())
      deliver(r, 'SLOWFAIL work')
      await until('busy', () => r.state() === 'busy')
      deliver(r, 'and one more thing')
      await until('StopFailure', () => r.hub.hooks().some(h => h.event === 'StopFailure'))
      await until('idle', () => r.state() === 'idle')
      await Bun.sleep(300)
      expect(r.sent().filter(m => m.takeBack).length).toBe(1)
      expect(r.inbox()).toEqual([])
      expect(r.calls('session/prompt').length).toBe(1)
      expect(r.hub.stops().length).toBe(0)
      expect(r.hub.hooks().find(h => h.event === 'StopFailure')!.error).toBe('Internal error — overloaded')
    } finally {
      r.stop()
    }
  })

  for (const [what, env] of [["its server doesn't start", { FAKE_NOSERVE: '1' }], ['its server has no session prompt API', { FAKE_NOAPI: '1' }]] as const) {
    test(`an OpenCode that can't be steered (${what}): what comes in during a turn goes in when it ends; it stops trying`, async () => {
      const r = rig({}, env)
      try {
        await until('hello', () => r.hub.connected())
        deliver(r, 'SLOW work')
        await until('busy', () => r.state() === 'busy')
        deliver(r, 'and one more thing')
        await until('the steer failed', () => r.lines.join('\n').includes("can't steer this session"))
        deliver(r, 'and another')
        await until('Stop', () => r.hub.stops().length === 1)
        const prompts = r.calls('session/prompt')
        expect(prompts.length).toBe(2)
        expect(prompts[1].params.prompt[0].text).toBe(`${asGot('and one more thing')}\n\n${asGot('and another')}`)
        expect(r.hub.stops().map(h => h.text)).toEqual(['done'])
        // It tried once: a server once, no steer the server took.
        expect(r.sent().filter(m => m.serve).length).toBe(1)
        expect(r.sent().some(m => m.steer)).toBe(false)
      } finally {
        r.stop()
      }
    })
  }

  test('Ctrl-C in the pane cancels the running turn', async () => {
    const r = rig()
    try {
      await until('hello', () => r.hub.connected())
      deliver(r, 'SLOW work')
      await until('busy', () => r.state() === 'busy')
      r.proc.kill('SIGINT')
      await until('Stop', () => r.hub.stops().length === 1)
      expect(r.calls('session/cancel')[0].params).toEqual({ sessionId: 'ses_1' })
      expect(r.lines.join('\n')).toContain('(turn ended: cancelled)')
    } finally {
      r.stop()
    }
  })

  test("a command is a 🔐 prompt whose answer goes back; the hub's own tools need none; another agent's command is denied by the hub", async () => {
    const r = rig()
    try {
      await until('hello', () => r.hub.connected())
      deliver(r, 'TOOL call')
      await until('tool turn', () => r.hub.stops().some(h => h.text === 'tool: once'))
      expect(r.hub.asks().length).toBe(0)

      deliver(r, 'AGENT run')
      await until('agent turn', () => r.hub.stops().some(h => h.text === 'agent: reject'))
      expect(r.hub.hooks().find(h => h.event === 'PreToolUse')).toMatchObject({ tool: 'Bash', command: 'hermes chat -q "do it"' })
      expect(r.hub.asks().length).toBe(0)

      deliver(r, 'ASK first')
      await until('the 🔐 prompt', () => r.hub.asks().length === 1)
      const ask = r.hub.asks()[0]!
      expect(ask).toMatchObject({ tool_name: 'Bash', description: 'Run a command', input_preview: 'rm -rf /tmp/x' })
      r.hub.send({ t: 'permission', request_id: ask.request_id, behavior: 'allow' })
      await until('asked turn', () => r.hub.stops().some(h => h.text === 'asked: once'))

      deliver(r, 'ASK again')
      await until('a second 🔐 prompt', () => r.hub.asks().length === 2)
      r.hub.send({ t: 'permission', request_id: r.hub.asks()[1]!.request_id, behavior: 'deny' })
      await until('denied turn', () => r.hub.stops().some(h => h.text === 'asked: reject'))
    } finally {
      r.stop()
    }
  })

  test('a session whose policy is deny (a router, dontAsk) answers without asking anyone; its own tools still work', async () => {
    const r = rig({ role: 'router', asks: 'deny', config: { permission: ROUTER_PERMISSIONS.permission } })
    try {
      await until('hello', () => r.hub.connected())
      deliver(r, 'ASK first')
      await until('asked turn', () => r.hub.stops().some(h => h.text === 'asked: reject'))
      deliver(r, 'TOOL call')
      await until('tool turn', () => r.hub.stops().some(h => h.text === 'tool: once'))
      expect(r.hub.asks().length).toBe(0)
      expect(r.launches()[0].config).toBe('{"permission":{"question":"deny","shell":"deny","edit":"deny"}}')
    } finally {
      r.stop()
    }
  })

  test("bypassPermissions allows what OpenCode asks, but not another agent's command", async () => {
    const r = rig({ asks: 'allow' })
    try {
      await until('hello', () => r.hub.connected())
      deliver(r, 'ASK first')
      await until('asked turn', () => r.hub.stops().some(h => h.text === 'asked: once'))
      deliver(r, 'AGENT run')
      await until('agent turn', () => r.hub.stops().some(h => h.text === 'agent: reject'))
      expect(r.hub.asks().length).toBe(0)
    } finally {
      r.stop()
    }
  })

  test('resumes the session it is given; one OpenCode can no longer find starts anew', async () => {
    const a = rig({ resumeSession: 'ses_1' })
    try {
      await until('hello', () => a.hub.connected())
      expect(a.calls('session/resume')[0].params).toMatchObject({ sessionId: 'ses_1', cwd: a.dir, mcpServers: a.spec.mcpServers })
      expect(a.calls('session/new').length).toBe(0)
      expect(a.hub.hooks()[0]).toMatchObject({ event: 'SessionStart', session_id: 'ses_1', source: 'resume' })
    } finally {
      a.stop()
    }
    const b = rig({ resumeSession: 'gone' })
    try {
      await until('hello', () => b.hub.connected())
      expect(b.calls('session/new').length).toBe(1)
      expect(b.hub.hooks()[0]).toMatchObject({ event: 'SessionStart', session_id: 'ses_1', source: 'startup' })
    } finally {
      b.stop()
    }
  })

  test("can't start: says why in the error file (with how to sign in) and exits", async () => {
    const r = rig({}, { FAKE_NOAUTH: '1' })
    try {
      expect(await r.proc.exited).toBe(1)
      expect(readFileSync(r.spec.errorFile, 'utf8')).toContain("opencode couldn't start a session: Authentication required — provider authentication required (sign in on the hub's machine with `opencode auth login`)")
      expect(r.hub.connected()).toBe(false)
    } finally {
      r.stop()
    }
  })
})
