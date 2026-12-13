#!/usr/bin/env bun
/**
 * The Antigravity driver: what runs in an Antigravity session's tmux pane (`bun driver.ts
 * <antigravity.json>`, src/hub/antigravity.ts writes the spec). Like the Codex driver, it
 * is the session's connection to the hub, and runs Google's Antigravity CLI as an Agent
 * Client Protocol server (`agy acp`, JSON-RPC over stdio):
 *
 * - a message from the hub starts a turn (session/prompt), or joins the running one: agy
 *   steers a running turn with another prompt (the earlier prompt then returns, and the
 *   turn ends when the last one does). One that comes while agy waits for a permission
 *   answer waits for the turn to end;
 * - agy's permission requests: the hub's own tools are allowed; a command first goes to
 *   the hub's check for another agent nobody asked for (what hook.ts does for Claude);
 *   then the spec's policy: allow, deny, or ask in the thread as a 🔐 prompt;
 * - it tells the hub what Claude Code's hooks would: SessionStart (whose context goes in
 *   front of the next message), Stop with the turn's last text (the hub may send the turn
 *   back), StopFailure with the error, SessionEnd;
 * - each turn goes at the thinking level the hub set (the effort file session-mod reads
 *   for Claude).
 *
 * The pane shows what the session does. Typing a line sends it to the session; `/exit`
 * (what the hub types to close a session) ends it. Exits non-zero, with the reason in the
 * spec's errorFile, when it can't start.
 */

import { readFileSync, rmSync, writeFileSync } from 'fs'
import net from 'net'
import { encode, isEffort, LineDecoder, PROTO, roundTrip, type ClientMsg, type HookEvent, type HubMsg } from '../shared/ipc'
import { paths } from '../shared/paths'
import { META_KEY_RE } from '../shared/util'
import { antigravityEffort, type AntigravitySpec } from '../hub/antigravity'
import { channelText, permissionCode } from '../codex/driver'

// ---------------------------------------------------------------- pure helpers (tested)

/** A tool call as ACP describes it (agy adds name and args). */
export type ToolCall = { toolCallId?: string; name?: string; title?: string; kind?: string; status?: string; rawInput?: Record<string, any>; locations?: { path: string }[] }
export type PermissionOption = { optionId: string; name?: string; kind: string }

/** The hub's own tools (the mmhub server's): what they do is the hub's to check, so they need no prompt. */
export function isHubTool(tc: ToolCall): boolean {
  return tc.name === 'call_mcp_tool' ? tc.rawInput?.ServerName === 'mmhub' : /^mcp_+mmhub_+/.test(tc.name ?? '')
}

/** The shell command a tool call runs, if it runs one. */
export function commandOf(tc: ToolCall): string | undefined {
  const c = tc.rawInput?.CommandLine ?? tc.rawInput?.command
  return tc.name === 'run_command' || (tc.kind === 'execute' && typeof c === 'string') ? (typeof c === 'string' ? c : undefined) : undefined
}

/** What a permission request asks, as a hub permission prompt. */
export function promptFor(tc: ToolCall): { tool_name: string; description: string; input_preview: string } {
  const cmd = commandOf(tc)
  if (cmd !== undefined) {
    const cwd = tc.rawInput?.Cwd ?? tc.rawInput?.cwd
    return { tool_name: 'Bash', description: String(tc.rawInput?.toolSummary ?? tc.title ?? 'Run a command'), input_preview: `${cmd}${cwd ? `\n(in ${cwd})` : ''}`.slice(0, 2000) }
  }
  if (tc.name === 'call_mcp_tool') {
    const r = tc.rawInput ?? {}
    return { tool_name: `mcp__${r.ServerName ?? '?'}__${r.ToolName ?? '?'}`, description: String(tc.title ?? 'Call a tool'), input_preview: JSON.stringify(r.Arguments ?? {}).slice(0, 2000) }
  }
  const files = (tc.locations ?? []).map(l => l.path).join('\n')
  const tool = tc.kind === 'edit' || tc.kind === 'delete' || tc.kind === 'move' ? 'Edit' : tc.kind === 'read' ? 'Read' : tc.kind === 'fetch' ? 'WebFetch' : tc.name ?? 'Tool'
  return { tool_name: tool, description: String(tc.title ?? tc.name ?? 'Use a tool'), input_preview: (files || JSON.stringify(tc.rawInput ?? {})).slice(0, 2000) }
}

/** The answer agy wants for a permission request: the option of the kind wanted (once, else always), or cancelled. */
export function permissionAnswer(options: PermissionOption[], allow: boolean): { outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } } {
  const kinds = allow ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always']
  for (const k of kinds) {
    const o = options.find(x => x.kind === k)
    if (o) return { outcome: { outcome: 'selected', optionId: o.optionId } }
  }
  return { outcome: { outcome: 'cancelled' } }
}

/** The session's parameters for session/new and session/resume. */
export function sessionParams(s: AntigravitySpec): Record<string, unknown> {
  return {
    cwd: s.cwd,
    mcpServers: s.mcpServers,
    ...(s.additionalDirectories.length ? { additionalDirectories: s.additionalDirectories } : {}),
    // The hub's tools load with the session: lazily, agy reads their schemas from a folder every session shares.
    _meta: { antigravity: { systemPrompt: { append: s.systemPrompt }, eagerMcpServers: ['mmhub'] } },
  }
}

/** A JSON-RPC error as one line: its message, and its data when that says more. */
export function errorText(e: { message?: string; data?: unknown } | undefined): string {
  if (!e) return 'unknown error'
  const data = e.data === undefined || e.data === null ? '' : typeof e.data === 'string' ? e.data : JSON.stringify(e.data)
  return [e.message, data && data !== e.message ? data : ''].filter(Boolean).join(' — ') || 'unknown error'
}

// ---------------------------------------------------------------- the driver

type Rpc = { jsonrpc?: string; id?: number | string; method?: string; params?: any; result?: any; error?: { code?: number; message?: string; data?: unknown } }

const DIM = '\x1b[2m', OFF = '\x1b[0m', BOLD = '\x1b[1m', RED = '\x1b[31m', YEL = '\x1b[33m'

export class Driver {
  private app!: ReturnType<typeof Bun.spawn>
  private nextId = 1
  private calls = new Map<number, (r: Rpc) => void>()
  private session = ''
  /** The prompts of the running turn that haven't returned (a steer adds one): it ends when the last returns. */
  private prompts = new Set<number>()
  private nextPrompt = 1
  /** Input that waits for the running turn to end (one agy couldn't take into it). */
  private waiting: string[] = []
  /** The turn's agent messages, by message id, in order: the last is what it ended with. */
  private messages = new Map<string, string>()
  private shownUpTo = new Map<string, number>()
  /** Context from SessionStart, in front of the next message. */
  private context: string | undefined
  /** The running turn is one the hub sent back (Stop's block): its Stop may not be sent back again. */
  private sentBack = false
  private effortSet: string | undefined
  private sock: net.Socket | null = null
  private welcomed = false
  /** Permission requests waiting for a person: code → the request. */
  private asks = new Map<string, { rpcId: number | string; options: PermissionOption[]; msg: Extract<ClientMsg, { t: 'permission_request' }> }>()
  private stopping = false
  private readonly sockPath = paths().sock
  private readonly spawnId = process.env.MMHUB_SPAWN

  constructor(private readonly spec: AntigravitySpec, private readonly out: (line: string) => void = l => process.stdout.write(l + '\n')) {}

  async start(): Promise<void> {
    rmSync(this.spec.errorFile, { force: true })
    this.state('idle')
    await this.launch()
    await this.openSession()
    const ctx = await this.hook('SessionStart', { session_id: this.session, source: this.spec.resumeSession ? 'resume' : 'startup' })
    if (ctx.t === 'hook_result' && ctx.additionalContext) this.context = ctx.additionalContext
    this.connect(0)
    this.readTerminal()
  }

  // ------------------------------------------------------------ agy acp

  private async launch(): Promise<void> {
    const app = Bun.spawn([this.spec.agyBin, 'acp'], {
      cwd: this.spec.cwd, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, MMHUB_SESSION_KEY: this.spec.key },
    })
    this.app = app
    void this.readLines(app.stdout as ReadableStream<Uint8Array>, line => this.onApp(line))
    void this.readLines(app.stderr as ReadableStream<Uint8Array>, line => {
      if (/\b(error|fatal|panic)/i.test(line)) this.out(`${DIM}agy: ${line.replace(/\x1b\[[0-9;]*m/g, '').slice(0, 300)}${OFF}`)
    })
    void app.exited.then(code => {
      if (!this.stopping) void this.fail(`agy acp exited (${code})`)
    })
    const init = await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'mmhub', title: 'Mattermost hub', version: '1' },
    })
    if (init.error) await this.fatal(`agy acp: ${errorText(init.error)}`)
  }

  private async openSession(): Promise<void> {
    const s = this.spec
    let r: Rpc | undefined
    if (s.resumeSession) {
      r = await this.request('session/resume', { sessionId: s.resumeSession, ...sessionParams(s) })
      if (!r.error) {
        this.session = s.resumeSession
        this.out(`${DIM}resumed Antigravity session ${this.session}${OFF}`)
      } else {
        this.out(`${YEL}couldn't resume Antigravity session ${s.resumeSession} (${errorText(r.error)}) — starting a new one${OFF}`)
        s.resumeSession = undefined
      }
    }
    if (!this.session) {
      r = await this.request('session/new', sessionParams(s))
      if (!r.result?.sessionId) {
        const why = errorText(r.error)
        await this.fatal(`agy couldn't start a session: ${why}${/auth|sign|log ?in/i.test(why) ? ' (sign in on the hub\'s machine with `agy login`)' : ''}`)
      }
      this.session = r.result.sessionId
    }
    if (s.model) await this.setModel(s.model, r?.result)
    if (s.mode !== 'default') {
      const m = await this.request('session/set_mode', { sessionId: this.session, modeId: s.mode })
      if (m.error) this.out(`${YEL}⚠ couldn't set mode ${s.mode}: ${errorText(m.error)}${OFF}`)
    }
    const model = r?.result?.models?.currentModelId
    this.out(`${DIM}Antigravity session ${this.session} (${s.model ?? model ?? 'default model'}, ${s.mode}) in ${s.cwd}${OFF}`)
  }

  /** A model by its option value (gemini-4-neon) or its id (gemini-4-neon-high). */
  private async setModel(model: string, opened: any): Promise<void> {
    const option = (opened?.configOptions as { id: string; options?: { value: string }[] }[] | undefined)?.find(o => o.id === 'model')
    const r = option?.options?.some(o => o.value === model)
      ? await this.request('session/set_config_option', { sessionId: this.session, configId: 'model', value: model })
      : await this.request('session/set_model', { sessionId: this.session, modelId: model })
    if (r.error) this.out(`${YEL}⚠ couldn't use model ${model}: ${errorText(r.error)} — on agy's default${OFF}`)
  }

  private send(m: Rpc): void {
    ;(this.app.stdin as import('bun').FileSink).write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
    ;(this.app.stdin as import('bun').FileSink).flush()
  }

  private request(method: string, params: unknown, timeoutMs = 120_000): Promise<Rpc> {
    const id = this.nextId++
    return new Promise(resolve => {
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.calls.delete(id)
        resolve({ id, error: { message: `${method}: no answer from agy` } })
      }, timeoutMs) : undefined
      this.calls.set(id, r => {
        if (timer) clearTimeout(timer)
        resolve(r)
      })
      this.send({ id, method, params })
    })
  }

  private async readLines(stream: ReadableStream<Uint8Array>, on: (line: string) => void): Promise<void> {
    const dec = new TextDecoder()
    let buf = ''
    for await (const chunk of stream) {
      buf += dec.decode(chunk, { stream: true })
      let n: number
      while ((n = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, n).trim()
        buf = buf.slice(n + 1)
        if (line) on(line)
      }
    }
  }

  private onApp(line: string): void {
    let m: Rpc
    try {
      m = JSON.parse(line)
    } catch {
      return
    }
    if (m.id !== undefined && m.method) return void this.onAgentRequest(m)
    if (m.id !== undefined) {
      const c = this.calls.get(Number(m.id))
      if (c) {
        this.calls.delete(Number(m.id))
        c(m)
      }
      return
    }
    if (m.method === 'session/update' && m.params?.sessionId === this.session) this.onUpdate(m.params.update ?? {})
  }

  private onUpdate(u: any): void {
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': {
        if (u.content?.type !== 'text' || typeof u.content.text !== 'string') return
        // Chunks of one message come in a row, messages in order: the map's last entry is the latest.
        const id = String(u.messageId ?? 'msg')
        this.messages.set(id, (this.messages.get(id) ?? '') + u.content.text)
        return
      }
      case 'tool_call': {
        this.showMessages()
        const tc: ToolCall = u
        const cmd = commandOf(tc)
        if (cmd !== undefined) this.out(`${DIM}$ ${cmd.slice(0, 200)}${OFF}`)
        else if (tc.name === 'call_mcp_tool') this.out(`${DIM}→ ${tc.rawInput?.ServerName}.${tc.rawInput?.ToolName}${OFF}`)
        else if (/^mcp_/.test(tc.name ?? '')) this.out(`${DIM}→ ${tc.name}${OFF}`) // an eagerly loaded server's tool (mcp_mmhub_reply)
        else if (tc.kind === 'edit') this.out(`${DIM}✎ ${(tc.locations ?? []).map(l => l.path).join(', ').slice(0, 200) || tc.title}${OFF}`)
        else this.out(`${DIM}· ${String(tc.title ?? tc.name ?? 'tool').slice(0, 200)}${OFF}`)
        return
      }
      case 'tool_call_update':
        if (u.status === 'failed') this.out(`${YEL}✗ ${String(u.title ?? u.name ?? 'tool').slice(0, 200)} failed${OFF}`)
        return
    }
  }

  /** Print what the turn's messages said since last shown; the turn's last message in bold at its end. */
  private showMessages(final = false): void {
    const entries = [...this.messages]
    entries.forEach(([id, text], i) => {
      const from = this.shownUpTo.get(id) ?? 0
      if (text.length <= from) return
      const piece = text.slice(from).trim()
      this.shownUpTo.set(id, text.length)
      if (piece) this.out(final && i === entries.length - 1 ? `${BOLD}${piece}${OFF}` : piece)
    })
  }

  /** The text the turn ended with: its last agent message. */
  lastText(): string {
    return [...this.messages.values()].at(-1) ?? ''
  }

  private async onAgentRequest(m: Rpc): Promise<void> {
    if (m.method !== 'session/request_permission') {
      return this.send({ id: m.id, error: { code: -32601, message: `${m.method} is not supported in a hub session: nobody reads this terminal` } })
    }
    const tc: ToolCall = m.params?.toolCall ?? {}
    const options: PermissionOption[] = Array.isArray(m.params?.options) ? m.params.options : []
    const answer = (allow: boolean) => this.send({ id: m.id, result: permissionAnswer(options, allow) })
    if (isHubTool(tc)) return answer(true)
    // A command: the hub denies one that runs another agent nobody asked for (Claude sessions' PreToolUse hook).
    const cmd = commandOf(tc)
    if (cmd) {
      const res = await this.hook('PreToolUse', { tool: 'Bash', command: cmd.slice(0, 8000) })
      if (res.t === 'hook_result' && res.deny) {
        this.out(`${YEL}✗ denied by the hub: ${res.deny}${OFF}`)
        return answer(false)
      }
    }
    if (this.spec.asks !== 'ask') return answer(this.spec.asks === 'allow')
    let code = permissionCode()
    while (this.asks.has(code)) code = permissionCode()
    const msg: Extract<ClientMsg, { t: 'permission_request' }> = { t: 'permission_request', request_id: code, ...promptFor(tc) }
    this.asks.set(code, { rpcId: m.id!, options, msg })
    this.out(`${YEL}🔐 ${msg.tool_name}: ${msg.description} — waiting for an answer in Mattermost (${code})${OFF}`)
    this.toHub(msg)
  }

  // ------------------------------------------------------------ turns

  private effort(): string | undefined {
    try {
      const level = readFileSync(this.spec.effortFile, 'utf8').trim()
      return antigravityEffort(isEffort(level) ? level : undefined) ?? this.spec.defaultEffort
    } catch {
      return this.spec.defaultEffort
    }
  }

  private input(text: string): unknown[] {
    const ctx = this.context
    this.context = undefined
    return [{ type: 'text', text: ctx ? `<mmhub-context>\n${ctx}\n</mmhub-context>\n\n${text}` : text }]
  }

  /** Something for the session: a new turn, or into the running one. */
  private async give(text: string): Promise<void> {
    if (this.prompts.size) {
      // agy refuses a prompt while one waits for a permission answer: that waits for the turn's end.
      if (this.asks.size) return void this.waiting.push(text)
      return void this.prompt(text)
    }
    await this.startTurn(text, false)
  }

  private async startTurn(text: string, sentBack: boolean): Promise<void> {
    this.sentBack = sentBack
    this.messages.clear()
    this.shownUpTo.clear()
    this.state('busy')
    const effort = this.effort()
    if (effort && effort !== this.effortSet) {
      const r = await this.request('session/set_config_option', { sessionId: this.session, configId: 'thought_level', value: effort })
      if (r.error) this.out(`${DIM}(thinking level ${effort}: ${errorText(r.error)})${OFF}`)
      else this.effortSet = effort
    }
    void this.prompt(text)
  }

  /** Send a prompt: the turn's first, or one that steers it. */
  private async prompt(text: string): Promise<void> {
    const steer = this.prompts.size > 0
    const token = this.nextPrompt++
    this.prompts.add(token)
    const r = await this.request('session/prompt', { sessionId: this.session, prompt: this.input(text) }, 0)
    this.prompts.delete(token)
    if (r.error && steer && this.prompts.size) {
      // Not taken into the running turn: it is the next one.
      this.waiting.push(text)
      return
    }
    if (this.prompts.size) return // steered: the turn goes on under a later prompt
    await this.turnEnded(r)
  }

  private async turnEnded(r: Rpc): Promise<void> {
    this.showMessages(true)
    // agy closes what a turn asked when it ends.
    for (const a of this.asks.values()) this.out(`${DIM}🔐 ${a.msg.request_id}: no longer asked${OFF}`)
    this.asks.clear()
    if (this.stopping) return
    if (r.error) {
      const err = errorText(r.error)
      this.out(`${RED}⚠ turn failed: ${err}${OFF}`)
      this.state('idle')
      await this.hook('StopFailure', { error: err.slice(0, 500) })
    } else {
      const reason = r.result?.stopReason
      if (reason && reason !== 'end_turn') this.out(`${DIM}(turn ended: ${reason})${OFF}`)
      const res = await this.hook('Stop', { stop_hook_active: this.sentBack, text: this.lastText().trim().slice(0, 200) })
      if (res.t === 'hook_result' && res.block) {
        this.out(`${DIM}(sent back by the hub)${OFF}`)
        await this.startTurn(res.block, true)
        return
      }
      this.state('idle')
    }
    const next = this.waiting.splice(0)
    if (next.length) await this.startTurn(next.join('\n\n'), false)
  }

  // ------------------------------------------------------------ hub

  private hook(event: HookEvent, extra: Partial<Extract<ClientMsg, { t: 'hook' }>>): Promise<HubMsg> {
    const m: ClientMsg = { t: 'hook', key: this.spec.key, event, ...(this.spawnId ? { spawn: this.spawnId } : {}), ...extra }
    return roundTrip(this.sockPath, m, event === 'PreToolUse' ? 3000 : 5000).catch(() => ({ t: 'hook_result' }) as HubMsg)
  }

  private toHub(m: ClientMsg): boolean {
    if (!this.sock || this.sock.destroyed || !this.welcomed) return false
    this.sock.write(encode(m))
    return true
  }

  private connect(delay: number): void {
    setTimeout(() => {
      if (this.stopping) return
      const s = net.createConnection(this.sockPath)
      const dec = new LineDecoder<HubMsg>()
      this.sock = s
      this.welcomed = false
      s.on('connect', () => s.write(encode({ t: 'hello', proto: PROTO, role: this.spec.role, key: this.spec.key, pid: process.pid })))
      s.on('data', d => {
        for (const m of dec.push(d)) this.onHub(m)
      })
      s.on('error', () => {})
      s.on('close', () => {
        const was = this.welcomed
        this.welcomed = false
        if (this.sock === s) this.sock = null
        if (was) this.out(`${DIM}hub connection closed — reconnecting${OFF}`)
        this.connect(was ? 1000 : 3000)
      })
    }, delay)
  }

  private onHub(m: HubMsg): void {
    switch (m.t) {
      case 'welcome':
        if (!m.ok) {
          this.out(`${RED}hub refused: ${m.reason ?? '?'}${OFF}`)
          this.sock?.destroy()
          return
        }
        this.welcomed = true
        for (const a of this.asks.values()) this.toHub(a.msg)
        return
      case 'inbound': {
        const meta: Record<string, string> = {}
        for (const [k, v] of Object.entries(m.meta)) if (META_KEY_RE.test(k)) meta[k] = String(v)
        this.out(`\n${BOLD}▶ ${meta.task_id ? `task #${meta.task_id}` : meta.kind ?? 'message'}${OFF} ${DIM}${m.content.split('\n')[0]!.slice(0, 160)}${OFF}`)
        void this.give(channelText(m.content, meta))
        return
      }
      case 'permission': {
        const a = this.asks.get(m.request_id)
        if (!a) return
        this.asks.delete(m.request_id)
        this.out(`${DIM}🔐 ${m.request_id}: ${m.behavior === 'allow' ? 'allowed' : 'denied'}${OFF}`)
        this.send({ id: a.rpcId, result: permissionAnswer(a.options, m.behavior === 'allow') })
        // What waited for the answer can join the turn now.
        if (!this.asks.size && this.prompts.size && this.waiting.length) void this.prompt(this.waiting.splice(0).join('\n\n'))
        return
      }
    }
  }

  // ------------------------------------------------------------ terminal, ending

  private readTerminal(): void {
    if (!process.stdin.isTTY) return
    void this.readLines(Bun.stdin.stream(), raw => {
      // The hub closes a session by typing Escape, then /exit.
      const line = raw.replace(/[\x00-\x1f\x7f]/g, '').trim()
      if (line === '/exit') return void this.shutdown(0)
      if (line === '/interrupt') return this.interrupt()
      if (line) void this.give(line)
    })
  }

  interrupt(): void {
    if (this.prompts.size) this.send({ method: 'session/cancel', params: { sessionId: this.session } })
  }

  private state(s: 'busy' | 'idle'): void {
    try {
      writeFileSync(this.spec.stateFile, s + '\n')
    } catch {}
  }

  /** Can't start: say why where the hub reads it, and go. */
  private async fatal(reason: string): Promise<never> {
    this.out(`${RED}${reason}${OFF}`)
    try {
      writeFileSync(this.spec.errorFile, reason + '\n', { mode: 0o600 })
    } catch {}
    this.stopping = true
    try {
      this.app?.kill()
    } catch {}
    process.exit(1)
  }

  /** agy went away while running: the hub restarts the session and re-delivers its work. */
  private async fail(reason: string): Promise<void> {
    if (this.stopping) return
    this.out(`${RED}${reason}${OFF}`)
    if (!this.session) return this.fatal(reason)
    this.stopping = true
    await this.hook('SessionEnd', { source: 'other' })
    process.exit(1)
  }

  async shutdown(code: number): Promise<void> {
    if (this.stopping) return
    this.stopping = true
    if (this.prompts.size) this.send({ method: 'session/cancel', params: { sessionId: this.session } })
    this.state('idle')
    await this.hook('SessionEnd', { source: 'exit' })
    try {
      this.app.kill()
    } catch {}
    process.exit(code)
  }
}

if (import.meta.main) {
  const specFile = process.argv[2]
  if (!specFile) {
    console.error('usage: driver.ts <antigravity.json>')
    process.exit(2)
  }
  const spec = JSON.parse(readFileSync(specFile, 'utf8')) as AntigravitySpec
  const d = new Driver(spec)
  for (const sig of ['SIGHUP', 'SIGTERM'] as const) process.on(sig, () => void d.shutdown(0))
  // Ctrl-C in the pane stops the running turn, as Esc does in Claude Code; /exit ends the session.
  process.on('SIGINT', () => d.interrupt())
  try {
    await d.start()
  } catch (err) {
    const reason = `couldn't start: ${err instanceof Error ? err.message : String(err)}`
    console.error(reason)
    try {
      writeFileSync(spec.errorFile, reason + '\n', { mode: 0o600 })
    } catch {}
    process.exit(1)
  }
}
