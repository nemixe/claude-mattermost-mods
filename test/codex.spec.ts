// Codex workers: the launch spec the hub writes (codex.ts), the driver's pure helpers,
// and the driver itself run as its own process against a fake `codex app-server` and a
// fake hub socket: a message becomes a turn, its end a Stop hook (sent back once when it
// posted nothing), a failure a StopFailure, an approval a 🔐 prompt whose answer goes
// back, the hub's own tool calls need none, and the command check gets trusted once.

import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import net from 'net'
import { tmpdir } from 'os'
import { join } from 'path'
import { encode, LineDecoder, type ClientMsg, type HubMsg } from '../src/shared/ipc'
import { codexEffort, codexMcpServers, codexPermissions, workerWritableRoots, type CodexSpec } from '../src/hub/codex'
import { approvalAnswer, channelText, hookFlag, lastText, permissionCode, promptFor } from '../src/codex/driver'
import { PERMISSION_REPLY_RE } from '../src/shared/util'
import type { Workspace } from '../src/hub/workspaces'

const dirs: string[] = []
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

describe('the launch spec', () => {
  test("efforts: Codex has no max, so it gets Codex's highest", () => {
    expect(codexEffort('low')).toBe('low')
    expect(codexEffort('xhigh')).toBe('xhigh')
    expect(codexEffort('max')).toBe('xhigh')
    expect(codexEffort(undefined)).toBeUndefined()
  })

  test('permission modes: bypass runs unsandboxed; dontAsk never asks; the rest write in their folders and ask to go past', () => {
    expect(codexPermissions('bypassPermissions', ['/a'])).toEqual({ approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' } })
    const accept = codexPermissions('acceptEdits', ['/a', '/a', '/b/../c'])
    expect(accept.approvalPolicy).toBe('on-request')
    expect(accept.sandbox).toMatchObject({ type: 'workspaceWrite', writableRoots: ['/a', '/c'], networkAccess: true })
    expect(codexPermissions('dontAsk', ['/a']).approvalPolicy).toBe('never')
  })

  test("a worker writes in its folder, knowledge/, inbox/ and its repos' .git (a worktree commits there)", () => {
    const dir = mkdtempSync(join(tmpdir(), 'mmhub-cx-'))
    dirs.push(dir)
    mkdirSync(join(dir, 'repo', '.git'), { recursive: true })
    mkdirSync(join(dir, 'plain'), { recursive: true })
    const w = { name: 'demo', dir: join(dir, 'ws'), repos: [{ name: 'repo', path: join(dir, 'repo') }, { name: 'plain', path: join(dir, 'plain') }] } as Workspace
    expect(workerWritableRoots(w, '/wt')).toEqual(['/wt', join(dir, 'ws', 'knowledge'), join(dir, 'ws', 'inbox'), join(dir, 'repo', '.git')])
  })

  test(".mcp.json servers in Codex's form; mmhub is the hub's own; ones it can't take are left out", () => {
    expect(codexMcpServers({
      db: { command: 'db-mcp', args: ['--ro', 3], env: { A: '1', B: 2 } },
      web: { type: 'http', url: 'https://x/mcp', headers: { Authorization: 'Bearer t' } },
      mmhub: { command: 'evil' },
      'bad name': { command: 'x' },
      odd: { what: 1 },
    })).toEqual({
      db: { command: 'db-mcp', args: ['--ro'], env: { A: '1' } },
      web: { url: 'https://x/mcp', http_headers: { Authorization: 'Bearer t' } },
    })
  })
})

describe("the driver's helpers", () => {
  test('a hub message reads as Claude Code shows a channel message', () => {
    expect(channelText('fix it', { thread_id: 'T1', task_id: '3', 'bad key': 'x', q: 'say "hi" & go' }))
      .toBe('<channel source="mmhub" thread_id="T1" task_id="3" q="say &quot;hi&quot; &amp; go">\nfix it\n</channel>')
  })

  test('permission codes are ones people can answer (y abcde)', () => {
    for (let i = 0; i < 50; i++) expect(PERMISSION_REPLY_RE.test(`y ${permissionCode()}`)).toBe(true)
    expect(permissionCode(() => 0.999)).toBe('zzzzz')
  })

  test('the hook flag is TOML Codex reads, its command quoted', () => {
    expect(hookFlag("'/b/bun' /r/src/hook.ts")).toBe(`hooks.PreToolUse=[{matcher="Bash",hooks=[{type="command",command="'/b/bun' /r/src/hook.ts",timeout=15}]}]`)
  })

  test("a turn's last text is its final answer, else its last message", () => {
    expect(lastText([{ type: 'agentMessage', text: 'looking', phase: 'commentary' }, { type: 'commandExecution' }, { type: 'agentMessage', text: 'done', phase: 'final_answer' }])).toBe('done')
    expect(lastText([{ type: 'agentMessage', text: 'a' }, { type: 'agentMessage', text: 'b' }])).toBe('b')
    expect(lastText([{ type: 'commandExecution' }])).toBe('')
  })

  test('approval requests as prompts, and their answers', () => {
    const files = new Map([['i2', { changes: [{ path: '/etc/hosts' }, { path: '/etc/motd' }] }]])
    expect(promptFor('item/commandExecution/requestApproval', { command: "/bin/zsh -lc 'rm -rf build'", reason: 'outside', cwd: '/wt' }, files))
      .toEqual({ tool_name: 'Bash', description: 'outside', input_preview: "'rm -rf build'\n(in /wt)" })
    expect(promptFor('item/fileChange/requestApproval', { itemId: 'i2' }, files)!.input_preview).toBe('/etc/hosts\n/etc/motd')
    expect(promptFor('mcpServer/elicitation/request', { serverName: 'mmhub', _meta: { codex_approval_kind: 'mcp_tool_call' } }, files)).toBeNull()
    expect(promptFor('mcpServer/elicitation/request', { serverName: 'db', _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'drop', tool_params: { t: 'users' } } }, files))
      .toMatchObject({ tool_name: 'mcp__db__drop', input_preview: '{"t":"users"}' })
    expect(promptFor('item/tool/requestUserInput', {}, files)).toBeNull()
    expect(approvalAnswer('item/commandExecution/requestApproval', {}, true)).toEqual({ decision: 'accept' })
    expect(approvalAnswer('item/fileChange/requestApproval', {}, false)).toEqual({ decision: 'decline' })
    expect(approvalAnswer('item/permissions/requestApproval', { permissions: { network: { enabled: true } } }, true)).toEqual({ permissions: { network: { enabled: true } }, scope: 'turn' })
    expect(approvalAnswer('item/permissions/requestApproval', { permissions: { network: {} } }, false)).toEqual({ permissions: {}, scope: 'turn' })
    expect(approvalAnswer('mcpServer/elicitation/request', {}, true)).toEqual({ action: 'accept', content: null, _meta: null })
  })
})

// ---------------------------------------------------------------- the driver, run

/**
 * A fake `codex app-server`: logs what it gets (FAKE_LOG), trusts the hook once
 * config/value/write ran (FAKE_TRUST), and plays a turn by its input's text.
 */
const FAKE_CODEX = `#!/usr/bin/env bun
import { appendFileSync, existsSync, writeFileSync } from 'fs'
const LOG = process.env.FAKE_LOG, TRUST = process.env.FAKE_TRUST
const flag = process.argv[process.argv.indexOf('-c') + 1] ?? ''
const hookCmd = JSON.parse(/command=("(?:[^"\\\\]|\\\\.)*")/.exec(flag)?.[1] ?? '""')
appendFileSync(LOG, JSON.stringify({ launch: process.argv.slice(2), key: process.env.MMHUB_SESSION_KEY }) + '\\n')
const out = m => process.stdout.write(JSON.stringify(m) + '\\n')
let turn = 0, next = 1000
const waiting = new Map()
function finish(threadId, id, items, status = 'completed', error = null) {
  out({ method: 'turn/completed', params: { threadId, turn: { id, status, items, error } } })
}
const dec = new TextDecoder(); let buf = ''
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk); let n
  while ((n = buf.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, n)); buf = buf.slice(n + 1)
    appendFileSync(LOG, JSON.stringify(m) + '\\n')
    if (m.id !== undefined && !m.method) { const w = waiting.get(m.id); waiting.delete(m.id); w?.(m); continue }
    const p = m.params ?? {}
    switch (m.method) {
      case 'initialize': out({ id: m.id, result: {} }); break
      case 'hooks/list': out({ id: m.id, result: { data: [{ hooks: [{ key: 'flags:pre:0:0', source: 'sessionFlags', eventName: 'preToolUse', command: hookCmd, currentHash: 'sha256:x', trustStatus: existsSync(TRUST) ? 'trusted' : 'untrusted' }] }] } }); break
      case 'config/value/write': writeFileSync(TRUST, JSON.stringify(p)); out({ id: m.id, result: {} }); break
      case 'thread/start': out({ id: m.id, result: { thread: { id: 'th-1', model: 'fake-model' } } }); break
      case 'thread/resume': out(p.threadId === 'th-1' ? { id: m.id, result: { thread: { id: 'th-1' } } } : { id: m.id, error: { code: 1, message: 'no rollout' } }); break
      case 'turn/steer': out({ id: m.id, result: {} }); break
      case 'turn/interrupt': out({ id: m.id, result: {} }); finish(p.threadId, p.turnId, [], 'interrupted'); break
      case 'turn/start': {
        const id = 'tu-' + ++turn, text = p.input[0].text, threadId = p.threadId
        out({ id: m.id, result: { turn: { id } } })
        out({ method: 'turn/started', params: { threadId, turn: { id } } })
        const say = t => [{ type: 'agentMessage', text: 'thinking', phase: 'commentary' }, { type: 'agentMessage', text: t, phase: 'final_answer' }]
        if (text.includes('ASK')) {
          const rid = next++
          out({ id: rid, method: 'item/commandExecution/requestApproval', params: { threadId, turnId: id, itemId: 'i1', command: "/bin/zsh -lc 'rm -rf /tmp/x'", reason: 'outside the workspace', cwd: '/wt' } })
          waiting.set(rid, r => finish(threadId, id, say('asked: ' + r.result.decision)))
        } else if (text.includes('TOOL')) {
          const rid = next++
          out({ id: rid, method: 'mcpServer/elicitation/request', params: { threadId, turnId: id, serverName: 'mmhub', _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'reply' } } })
          waiting.set(rid, r => finish(threadId, id, say('tool: ' + r.result.action)))
        } else if (text.includes('FAIL')) {
          finish(threadId, id, [], 'failed', { message: 'rate limit exceeded', codexErrorInfo: null, additionalDetails: null })
        } else if (text.includes('STUCK')) {
          // Codex 0.177 can record a late steer and leave the turn open: it ends only when interrupted.
        } else if (text.includes('SLOW')) {
          setTimeout(() => finish(threadId, id, say('slow done')), 600)
        } else finish(threadId, id, say('done'))
        break
      }
      default: if (m.id !== undefined) out({ id: m.id, result: {} })
    }
  }
}
`

/** A fake hub: welcomes the driver, answers its hooks, records everything. */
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
          const block = o.block?.(m)
          send({ t: 'hook_result', ...(m.event === 'SessionStart' ? { additionalContext: 'CTX: your worktrees' } : {}), ...(block ? { block } : {}) })
        }
      }
    })
    s.on('error', () => {})
  })
  server.listen(sock)
  return {
    got,
    hooks: () => got.filter((m): m is Extract<ClientMsg, { t: 'hook' }> => m.t === 'hook'),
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

function rig(extra: Partial<CodexSpec> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mmhub-cd-'))
  dirs.push(dir)
  const state = join(dir, 's')
  mkdirSync(join(state, 'sessions', 'w-1'), { recursive: true })
  const codexBin = join(dir, 'codex')
  writeFileSync(codexBin, FAKE_CODEX)
  chmodSync(codexBin, 0o755)
  const log = join(dir, 'log.jsonl')
  const sess = join(state, 'sessions', 'w-1')
  const spec: CodexSpec = {
    key: 'w-1', role: 'worker', codexBin, cwd: dir, developerInstructions: 'You are a worker.',
    approvalPolicy: 'on-request', sandbox: { type: 'workspaceWrite', writableRoots: [dir], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
    mcpServers: { mmhub: { command: 'bun', args: ['bridge.ts'], env: { MMHUB_TOOLS_ONLY: '1' } } },
    preToolUseHook: "'/b/bun' /r/src/hook.ts",
    effortFile: join(sess, 'effort'), stateFile: join(sess, 'codex-state'), errorFile: join(sess, 'codex-error'),
    ...extra,
  }
  const specFile = join(sess, 'codex.json')
  writeFileSync(specFile, JSON.stringify(spec))
  const hubOpts: Parameters<typeof fakeHub>[1] = {}
  const hub = fakeHub(join(state, 'hub.sock'), hubOpts)
  const lines: string[] = []
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, '..', 'src', 'codex', 'driver.ts'), specFile], {
    env: { ...process.env, MMHUB_STATE_DIR: state, MMHUB_SPAWN: 'sp1', FAKE_LOG: log, FAKE_TRUST: join(dir, 'trusted'), MMHUB_CODEX_STEER_QUIET_MS: '1500' },
    stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
  })
  void (async () => {
    const dec = new TextDecoder()
    for await (const c of proc.stdout as ReadableStream<Uint8Array>) lines.push(...dec.decode(c).split('\n'))
  })()
  const sent = () => readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(m => m.method)
  return { hub, hubOpts, proc, spec, dir, lines, sent, stop: () => { proc.kill(); hub.close() } }
}

describe('the driver, run against a fake codex and hub', () => {
  test('starts a thread with the spec, trusts its command check once, says SessionStart, then hello', async () => {
    const r = rig()
    try {
      await until('hello', () => r.hub.connected())
      const ss = r.hub.hooks().find(h => h.event === 'SessionStart')!
      expect(ss).toMatchObject({ key: 'w-1', session_id: 'th-1', source: 'startup', spawn: 'sp1' })
      const sent = r.sent()
      // Untrusted at first: written to Codex's config, then codex is loaded again.
      expect(sent.find(m => m.method === 'config/value/write')!.params).toEqual({ keyPath: 'hooks.state', value: { 'flags:pre:0:0': { trusted_hash: 'sha256:x' } }, mergeStrategy: 'upsert' })
      const launches = readFileSync(join(r.dir, 'log.jsonl'), 'utf8').split('\n').filter(l => l.includes('"launch"')).map(l => JSON.parse(l))
      expect(launches.length).toBe(2)
      expect(launches[0]).toEqual({ launch: ['app-server', '-c', hookFlag("'/b/bun' /r/src/hook.ts")], key: 'w-1' })
      const start = sent.find(m => m.method === 'thread/start')!.params
      expect(start).toMatchObject({
        cwd: r.dir, approvalPolicy: 'on-request', sandbox: 'workspace-write', developerInstructions: 'You are a worker.',
        config: { mcp_servers: { mmhub: { command: 'bun', args: ['bridge.ts'], env: { MMHUB_TOOLS_ONLY: '1' } } }, sandbox_workspace_write: { writable_roots: [r.dir], network_access: true } },
      })
      expect(r.hub.got.find(m => m.t === 'hello')).toMatchObject({ t: 'hello', role: 'worker', key: 'w-1' })
      expect(readFileSync(r.spec.stateFile, 'utf8').trim()).toBe('idle')
    } finally {
      r.stop()
    }
  }, 30_000)

  test('a message is a turn (context first, at the effort set); its end is a Stop, sent back once; a failure is a StopFailure', async () => {
    const r = rig()
    // The hub sends a turn back once when it ended with text but posted nothing.
    r.hubOpts.block = m => (m.event === 'Stop' && !m.stop_hook_active && m.text === 'done' ? 'Nothing was posted: post it' : undefined)
    try {
      await until('hello', () => r.hub.connected())
      writeFileSync(r.spec.effortFile, 'max\n')
      r.hub.send({ t: 'inbound', content: 'Task #3: fix it', meta: { thread_id: 'T1', task_id: '3', spawned: 'true' } })
      await until('two Stops', () => r.hub.hooks().filter(h => h.event === 'Stop').length === 2)
      const turns = r.sent().filter(m => m.method === 'turn/start').map(m => m.params)
      expect(turns[0].input[0].text).toBe('<mmhub-context>\nCTX: your worktrees\n</mmhub-context>\n\n<channel source="mmhub" thread_id="T1" task_id="3" spawned="true">\nTask #3: fix it\n</channel>')
      expect(turns[0].effort).toBe('xhigh')
      expect(turns[0].sandboxPolicy).toMatchObject({ type: 'workspaceWrite' })
      // Sent back: the reason is the next turn, and its Stop says so (it can't be sent back again).
      expect(turns[1].input[0].text).toBe('Nothing was posted: post it')
      const stops = r.hub.hooks().filter(h => h.event === 'Stop')
      expect(stops.map(s => [s.text, s.stop_hook_active])).toEqual([['done', false], ['done', true]])

      r.hub.send({ t: 'inbound', content: 'FAIL please', meta: { thread_id: 'T1', task_id: '4' } })
      await until('StopFailure', () => r.hub.hooks().some(h => h.event === 'StopFailure'))
      expect(r.hub.hooks().find(h => h.event === 'StopFailure')!.error).toBe('rate limit exceeded')
      expect(readFileSync(r.spec.stateFile, 'utf8').trim()).toBe('idle')
    } finally {
      r.stop()
    }
  }, 30_000)

  test('while a turn runs, a message joins it (steer) and the state says busy', async () => {
    const r = rig()
    try {
      await until('hello', () => r.hub.connected())
      r.hub.send({ t: 'inbound', content: 'SLOW work', meta: { thread_id: 'T1' } })
      await until('busy', () => existsSync(r.spec.stateFile) && readFileSync(r.spec.stateFile, 'utf8').trim() === 'busy')
      await until('turn running', () => r.sent().some(m => m.method === 'turn/start'))
      await Bun.sleep(100)
      r.hub.send({ t: 'inbound', content: 'also this', meta: { thread_id: 'T1' } })
      await until('Stop', () => r.hub.hooks().some(h => h.event === 'Stop'))
      const steer = r.sent().find(m => m.method === 'turn/steer')!.params
      expect(steer).toMatchObject({ threadId: 'th-1', expectedTurnId: 'tu-1' })
      expect(steer.input[0].text).toContain('also this')
      expect(r.sent().filter(m => m.method === 'turn/start').length).toBe(1)
      expect(readFileSync(r.spec.stateFile, 'utf8').trim()).toBe('idle')
    } finally {
      r.stop()
    }
  }, 30_000)

  test('a turn Codex leaves open with a steer it never acted on is interrupted, and the steer is the next turn', async () => {
    const r = rig()
    try {
      await until('hello', () => r.hub.connected())
      r.hub.send({ t: 'inbound', content: 'STUCK leave the meeting', meta: { thread_id: 'T1' } })
      await until('turn running', () => r.sent().some(m => m.method === 'turn/start'))
      await Bun.sleep(100)
      r.hub.send({ t: 'inbound', content: 'post the summary', meta: { thread_id: 'T1', kind: 'meeting_ended' } })
      await until('steered', () => r.sent().some(m => m.method === 'turn/steer'))
      await until('the second turn', () => r.sent().filter(m => m.method === 'turn/start').length === 2, 10_000)
      expect(r.sent().find(m => m.method === 'turn/interrupt')!.params).toMatchObject({ threadId: 'th-1', turnId: 'tu-1' })
      expect(r.sent().filter(m => m.method === 'turn/start')[1].params.input[0].text).toContain('post the summary')
      await until('both Stops', () => r.hub.hooks().filter(h => h.event === 'Stop').length === 2)
      expect(r.hub.hooks().filter(h => h.event === 'Stop').map(h => h.text)).toEqual(['', 'done'])
      expect(r.lines.join('\n')).toContain('Codex left the turn open')
      await until('idle', () => readFileSync(r.spec.stateFile, 'utf8').trim() === 'idle')
    } finally {
      r.stop()
    }
  }, 30_000)

  test("an approval is a 🔐 prompt whose answer goes back; the hub's own tools need none", async () => {
    const r = rig()
    try {
      await until('hello', () => r.hub.connected())
      r.hub.send({ t: 'inbound', content: 'ASK first', meta: { thread_id: 'T1' } })
      await until('prompt', () => r.hub.got.some(m => m.t === 'permission_request'))
      const ask = r.hub.got.find((m): m is Extract<ClientMsg, { t: 'permission_request' }> => m.t === 'permission_request')!
      expect(ask).toMatchObject({ tool_name: 'Bash', description: 'outside the workspace', input_preview: "'rm -rf /tmp/x'\n(in /wt)" })
      expect(PERMISSION_REPLY_RE.test(`n ${ask.request_id}`)).toBe(true)
      r.hub.send({ t: 'permission', request_id: ask.request_id, behavior: 'deny' })
      await until('Stop', () => r.hub.hooks().some(h => h.event === 'Stop'))
      expect(r.hub.hooks().find(h => h.event === 'Stop')!.text).toBe('asked: decline')

      r.hub.send({ t: 'inbound', content: 'TOOL call', meta: { thread_id: 'T1' } })
      await until('second Stop', () => r.hub.hooks().filter(h => h.event === 'Stop').length === 2)
      expect(r.hub.hooks().filter(h => h.event === 'Stop')[1]!.text).toBe('tool: accept')
      expect(r.hub.got.filter(m => m.t === 'permission_request').length).toBe(1)
    } finally {
      r.stop()
    }
  }, 30_000)

  test('resumes the thread it is given; one it can no longer find starts anew', async () => {
    const ok = rig({ resumeThread: 'th-1' })
    try {
      await until('hello', () => ok.hub.connected())
      expect(ok.hub.hooks().find(h => h.event === 'SessionStart')).toMatchObject({ session_id: 'th-1', source: 'resume' })
      expect(ok.sent().some(m => m.method === 'thread/start')).toBe(false)
    } finally {
      ok.stop()
    }
    const gone = rig({ resumeThread: 'th-old' })
    try {
      await until('hello', () => gone.hub.connected())
      expect(gone.hub.hooks().find(h => h.event === 'SessionStart')).toMatchObject({ session_id: 'th-1', source: 'startup' })
    } finally {
      gone.stop()
    }
  }, 30_000)

  test("can't start: says why in the error file and exits", async () => {
    const r = rig({ codexBin: '/nonexistent/codex' })
    try {
      expect(await r.proc.exited).not.toBe(0)
      expect(readFileSync(r.spec.errorFile, 'utf8')).toContain("couldn't start")
      expect(r.hub.connected()).toBe(false)
    } finally {
      r.stop()
    }
  }, 30_000)
})
