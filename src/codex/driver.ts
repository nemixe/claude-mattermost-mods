#!/usr/bin/env bun
/**
 * The Codex driver: what runs in a Codex session's tmux pane (`bun driver.ts <codex.json>`,
 * src/hub/codex.ts writes the spec). Codex has no channels, so instead of a bridge pushing
 * messages into a terminal UI, the driver runs `codex app-server` and talks to it:
 *
 * - it is the session's connection to the hub (hello, like a bridge): a message from the
 *   hub starts a turn (turn/start), or joins the running one (turn/steer);
 * - Codex's approval requests become permission prompts (🔐 posts in the thread), and
 *   the answers go back; calls to the hub's own tools need none;
 * - it tells the hub what Claude Code's hooks would: SessionStart (whose context goes in
 *   front of the next message), Stop with the turn's last text (the hub may send the turn
 *   back), StopFailure with the error, SessionEnd;
 * - each turn goes at the effort the hub set (the effort file session-mod reads for Claude);
 * - the hub's tools are the mmhub MCP server, a bridge in tools-only mode, and the hook that
 *   denies running another agent nobody asked for is hook.ts, as a Codex PreToolUse hook.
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
import { codexEffort, type CodexSpec } from '../hub/codex'

// ---------------------------------------------------------------- pure helpers (tested)

/** A hub message as Claude Code shows a channel message, so the prompts' words fit. */
export function channelText(content: string, meta: Record<string, string>): string {
  const attrs = Object.entries(meta)
    .filter(([k]) => META_KEY_RE.test(k))
    .map(([k, v]) => ` ${k}="${String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`)
    .join('')
  return `<channel source="mmhub"${attrs}>\n${content}\n</channel>`
}

/** A permission code as Claude Code makes them: 5 letters, no "l" (PERMISSION_REPLY_RE). */
export function permissionCode(rand = Math.random): string {
  const letters = 'abcdefghijkmnopqrstuvwxyz'
  let s = ''
  for (let i = 0; i < 5; i++) s += letters[Math.floor(rand() * letters.length)]
  return s
}

/** The hook the spec names, as a Codex `-c` flag (TOML inline). */
export function hookFlag(command: string): string {
  return `hooks.PreToolUse=[{matcher="Bash",hooks=[{type="command",command=${JSON.stringify(command)},timeout=15}]}]`
}

type Item = { type?: string; id?: string; text?: string; phase?: string; command?: string; server?: string; tool?: string; changes?: { path: string; kind?: unknown }[]; status?: string }

/** The text a turn ended with: its final agent messages (what Claude Code's last_assistant_message is). */
export function lastText(items: Item[]): string {
  const msgs = items.filter(i => i.type === 'agentMessage' && i.text)
  const final = msgs.filter(i => i.phase === 'final_answer')
  return (final.length ? final : msgs.slice(-1)).map(i => i.text).join('\n')
}

/** What a Codex approval request asks, as a hub permission prompt (null: answered here, or not one). */
export function promptFor(method: string, params: Record<string, any>, fileChanges: Map<string, Item>): { tool_name: string; description: string; input_preview: string } | null {
  if (method === 'item/commandExecution/requestApproval') {
    const cmd = String(params.command ?? '').replace(/^\/bin\/(?:ba|z)?sh -lc /, '')
    return { tool_name: 'Bash', description: String(params.reason ?? 'Run a command outside the sandbox'), input_preview: `${cmd}${params.cwd ? `\n(in ${params.cwd})` : ''}`.slice(0, 2000) }
  }
  if (method === 'item/fileChange/requestApproval') {
    const changes = fileChanges.get(String(params.itemId))?.changes ?? []
    const files = changes.map(c => c.path).join('\n')
    return { tool_name: 'Edit', description: String(params.reason ?? 'Change files outside the sandbox'), input_preview: (files || (params.grantRoot ? `write access to ${params.grantRoot}` : '')).slice(0, 2000) }
  }
  if (method === 'item/permissions/requestApproval') {
    return { tool_name: 'Permissions', description: String(params.reason ?? 'More access'), input_preview: JSON.stringify(params.permissions ?? {}).slice(0, 2000) }
  }
  if (method === 'mcpServer/elicitation/request') {
    const meta = (params._meta ?? {}) as Record<string, unknown>
    if (params.serverName === 'mmhub' || meta.codex_approval_kind !== 'mcp_tool_call') return null
    return { tool_name: `mcp__${params.serverName}__${meta.tool_name ?? '?'}`, description: String(meta.tool_description ?? params.message ?? 'Call a tool'), input_preview: JSON.stringify(meta.tool_params ?? {}).slice(0, 2000) }
  }
  return null
}

/** The answer Codex wants for an approval request. */
export function approvalAnswer(method: string, params: Record<string, any>, allow: boolean): unknown {
  if (method === 'item/permissions/requestApproval') return { permissions: allow ? params.permissions ?? {} : {}, scope: 'turn' }
  if (method === 'mcpServer/elicitation/request') return { action: allow ? 'accept' : 'decline', content: null, _meta: null }
  return { decision: allow ? 'accept' : 'decline' }
}

// ---------------------------------------------------------------- the driver

type Rpc = { id?: number | string; method?: string; params?: any; result?: any; error?: { message?: string } }

/** How long a turn may stay silent with steered input Codex hasn't acted on before it counts as stuck. */
export const STEER_QUIET_MS = Number(process.env.MMHUB_CODEX_STEER_QUIET_MS) || 45_000

const DIM = '\x1b[2m', OFF = '\x1b[0m', BOLD = '\x1b[1m', RED = '\x1b[31m', YEL = '\x1b[33m'

export class Driver {
  private app!: ReturnType<typeof Bun.spawn>
  private nextId = 1
  private calls = new Map<number, { resolve: (r: Rpc) => void }>()
  private thread = ''
  private turn: string | undefined
  /** Input that waits for the running turn to end (a steer that came too late). */
  private waiting: string[] = []
  /**
   * Input steered into the running turn that Codex hasn't acted on yet. A steer that lands
   * as the turn ends can be recorded and never acted on, the turn left open (Codex 0.177):
   * the watchdog then interrupts the turn and sends it again as the next one.
   */
  private steered: string[] = []
  /** When Codex last said anything about the thread (a notification). */
  private lastEvent = 0
  /** Items Codex runs now (a command, a tool call): a long silence is no hang while one runs. */
  private running = new Set<string>()
  /** The watchdog interrupted the turn: when, so a turn that won't end can be dropped. */
  private rescued = 0
  /** Context from SessionStart, in front of the next message. */
  private context: string | undefined
  /** The running turn is one the hub sent back (Stop's block): its Stop may not be sent back again. */
  private sentBack = false
  private sock: net.Socket | null = null
  private welcomed = false
  /** Approval requests waiting for a person: code → the request. */
  private asks = new Map<string, { rpcId: number | string; method: string; params: any; msg: Extract<ClientMsg, { t: 'permission_request' }> }>()
  private fileChanges = new Map<string, Item>()
  /** App-servers stopped on purpose (loaded again): their exit is no crash. */
  private retired = new Set<ReturnType<typeof Bun.spawn>>()
  private stopping = false
  private readonly sockPath = paths().sock
  private readonly spawnId = process.env.MMHUB_SPAWN

  constructor(private readonly spec: CodexSpec, private readonly out: (line: string) => void = l => process.stdout.write(l + '\n')) {}

  async start(): Promise<void> {
    rmSync(this.spec.errorFile, { force: true })
    this.state('idle')
    await this.launch()
    if (await this.trustHook()) {
      // A hook Codex didn't trust yet only runs once it is loaded again.
      const old = this.app
      this.retired.add(old)
      old.kill()
      await old.exited
      await this.launch()
    }
    await this.openThread()
    const ctx = await this.hook('SessionStart', { session_id: this.thread, source: this.spec.resumeThread ? 'resume' : 'startup' })
    if (ctx.t === 'hook_result' && ctx.additionalContext) this.context = ctx.additionalContext
    this.connect(0)
    this.readTerminal()
  }

  // ------------------------------------------------------------ app-server

  private async launch(): Promise<void> {
    const app = Bun.spawn([this.spec.codexBin, 'app-server', '-c', hookFlag(this.spec.preToolUseHook)], {
      cwd: this.spec.cwd, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: { ...process.env, MMHUB_SESSION_KEY: this.spec.key },
    })
    this.app = app
    void this.readLines(app.stdout as ReadableStream<Uint8Array>, line => this.onApp(line))
    void this.readLines(app.stderr as ReadableStream<Uint8Array>, line => {
      if (/\bERROR\b|panicked/.test(line) && !/unrecognized configuration|is ignored/.test(line)) this.out(`${DIM}codex: ${line.replace(/\x1b\[[0-9;]*m/g, '').slice(0, 300)}${OFF}`)
    })
    void app.exited.then(code => {
      if (this.retired.has(app) || this.stopping) return
      void this.fail(`codex app-server exited (${code})`)
    })
    const init = await this.request('initialize', { clientInfo: { name: 'mmhub', title: 'Mattermost hub', version: '1' }, capabilities: null })
    if (init.error) await this.fatal(`codex app-server: ${init.error.message ?? 'initialize failed'}`)
    this.notify('initialized', undefined)
  }

  /**
   * Codex runs a hook given at launch only once it is trusted, by its command's hash.
   * Trust ours in the user's Codex config (what a person does in Codex's /hooks), once:
   * the command has no session in it. Returns whether it had to (Codex loads it anew).
   */
  private async trustHook(): Promise<boolean> {
    const r = await this.request('hooks/list', { cwds: [this.spec.cwd] })
    const hooks: any[] = r.result?.data?.flatMap((e: any) => e.hooks ?? []) ?? []
    const ours = hooks.find(h => h.source === 'sessionFlags' && h.eventName === 'preToolUse' && h.command === this.spec.preToolUseHook)
    if (!ours) {
      this.out(`${YEL}⚠ Codex didn't load the hub's command check: running another agent isn't checked in this session${OFF}`)
      return false
    }
    if (ours.trustStatus === 'trusted' || ours.trustStatus === 'managed') return false
    const w = await this.request('config/value/write', { keyPath: 'hooks.state', value: { [ours.key]: { trusted_hash: ours.currentHash } }, mergeStrategy: 'upsert' })
    if (w.error) {
      this.out(`${YEL}⚠ couldn't trust the hub's command check in Codex's config (${w.error.message}): running another agent isn't checked${OFF}`)
      return false
    }
    this.out(`${DIM}trusted the hub's command check in Codex's config${OFF}`)
    return true
  }

  private threadParams(): Record<string, unknown> {
    const s = this.spec
    const ws = s.sandbox.type === 'workspaceWrite'
      ? { sandbox: 'workspace-write', config: { mcp_servers: s.mcpServers, sandbox_workspace_write: { writable_roots: s.sandbox.writableRoots, network_access: s.sandbox.networkAccess } } }
      : { sandbox: s.sandbox.type === 'readOnly' ? 'read-only' : 'danger-full-access', config: { mcp_servers: s.mcpServers } }
    return { cwd: s.cwd, approvalPolicy: s.approvalPolicy, developerInstructions: s.developerInstructions, ...(s.model ? { model: s.model } : {}), ...ws }
  }

  private async openThread(): Promise<void> {
    if (this.spec.resumeThread) {
      const r = await this.request('thread/resume', { threadId: this.spec.resumeThread, ...this.threadParams() })
      if (r.result?.thread?.id) {
        this.thread = r.result.thread.id
        this.out(`${DIM}resumed Codex thread ${this.thread}${OFF}`)
        return
      }
      this.out(`${YEL}couldn't resume Codex thread ${this.spec.resumeThread} (${r.error?.message ?? '?'}) — starting a new one${OFF}`)
      this.spec.resumeThread = undefined
    }
    const r = await this.request('thread/start', this.threadParams())
    if (!r.result?.thread?.id) await this.fatal(`codex couldn't start a thread: ${r.error?.message ?? 'no thread'}`)
    this.thread = r.result.thread.id
    this.out(`${DIM}Codex thread ${this.thread} (${r.result.thread.model ?? 'default model'}) in ${this.spec.cwd}${OFF}`)
  }

  private send(m: Rpc): void {
    ;(this.app.stdin as import('bun').FileSink).write(JSON.stringify(m) + '\n')
  }

  private notify(method: string, params: unknown): void {
    this.send({ method, ...(params === undefined ? {} : { params }) })
  }

  private request(method: string, params: unknown, timeoutMs = 60_000): Promise<Rpc> {
    const id = this.nextId++
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.calls.delete(id)
        resolve({ id, error: { message: `${method}: no answer from codex` } })
      }, timeoutMs)
      this.calls.set(id, { resolve: r => { clearTimeout(timer); resolve(r) } })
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
    if (m.id !== undefined && m.method) return void this.onServerRequest(m)
    if (m.id !== undefined) {
      const c = this.calls.get(Number(m.id))
      if (c) {
        this.calls.delete(Number(m.id))
        c.resolve(m)
      }
      return
    }
    if (m.method) this.onNotification(m.method, m.params ?? {})
  }

  private onNotification(method: string, p: any): void {
    if (p?.threadId === this.thread) this.lastEvent = Date.now()
    // Codex streams something of a new step (a delta): what was steered in is being acted on.
    if (method.startsWith('item/') && method.endsWith('/delta')) this.steered = []
    switch (method) {
      case 'turn/started':
        if (p.threadId === this.thread) this.turn = p.turn?.id
        return
      case 'item/started': {
        const it: Item = p.item ?? {}
        if (it.type !== 'userMessage') {
          this.steered = []
          if (it.id) this.running.add(it.id)
        }
        if (it.type === 'fileChange' && it.id) this.fileChanges.set(it.id, it)
        if (it.type === 'commandExecution') this.out(`${DIM}$ ${String(it.command ?? '').replace(/^\/bin\/(?:ba|z)?sh -lc /, '').slice(0, 200)}${OFF}`)
        if (it.type === 'mcpToolCall') this.out(`${DIM}→ ${it.server}.${it.tool}${OFF}`)
        return
      }
      case 'item/completed': {
        const it: Item = p.item ?? {}
        if (it.id) this.running.delete(it.id)
        if (it.type === 'agentMessage' && it.text) this.out(it.phase === 'final_answer' ? `${BOLD}${it.text}${OFF}` : it.text)
        if (it.type === 'fileChange') {
          this.out(`${DIM}✎ ${(it.changes ?? []).map(c => c.path).join(', ').slice(0, 200)}${OFF}`)
          if (it.id) this.fileChanges.delete(it.id)
        }
        if (it.type === 'mcpToolCall' && it.status === 'failed') this.out(`${YEL}✗ ${it.server}.${it.tool} failed${OFF}`)
        return
      }
      case 'turn/completed':
        if (p.threadId === this.thread) void this.turnCompleted(p.turn ?? {})
        return
      case 'error':
        if (p.threadId === this.thread && !p.willRetry) this.out(`${RED}⚠ ${p.error?.message ?? 'error'}${OFF}`)
        return
    }
  }

  private async onServerRequest(m: Rpc): Promise<void> {
    const method = m.method!
    const params = m.params ?? {}
    // The hub's own tools: what they do is the hub's to check (Claude sessions get them allowed too).
    if (method === 'mcpServer/elicitation/request' && params.serverName === 'mmhub') return this.send({ id: m.id, result: approvalAnswer(method, params, true) })
    const ask = promptFor(method, params, this.fileChanges)
    if (!ask) {
      if (method === 'mcpServer/elicitation/request') return this.send({ id: m.id, result: { action: 'decline', content: null, _meta: null } })
      return this.send({ id: m.id, error: { code: -32601, message: `${method} is not supported in a hub session: nobody reads this terminal` } } as Rpc)
    }
    let code = permissionCode()
    while (this.asks.has(code)) code = permissionCode()
    const msg: Extract<ClientMsg, { t: 'permission_request' }> = { t: 'permission_request', request_id: code, ...ask }
    this.asks.set(code, { rpcId: m.id!, method, params, msg })
    this.out(`${YEL}🔐 ${ask.tool_name}: ${ask.description} — waiting for an answer in Mattermost (${code})${OFF}`)
    this.toHub(msg)
  }

  // ------------------------------------------------------------ turns

  private effort(): string | undefined {
    try {
      const level = readFileSync(this.spec.effortFile, 'utf8').trim()
      return codexEffort(isEffort(level) ? level : undefined) ?? this.spec.defaultEffort
    } catch {
      return this.spec.defaultEffort
    }
  }

  private input(text: string): unknown[] {
    const ctx = this.context
    this.context = undefined
    return [{ type: 'text', text: ctx ? `<mmhub-context>\n${ctx}\n</mmhub-context>\n\n${text}` : text, text_elements: [] }]
  }

  /** Something for the session: a new turn, or into the running one. */
  private async give(text: string): Promise<void> {
    if (this.turn && this.turn !== 'starting') {
      const r = await this.request('turn/steer', { threadId: this.thread, expectedTurnId: this.turn, input: this.input(text) })
      if (!r.error) {
        this.steered.push(text)
        this.lastEvent = Date.now()
        return
      }
      // The turn ended meanwhile: this starts the next one.
    }
    if (this.turn) {
      this.waiting.push(text)
      return
    }
    await this.startTurn(text, false)
  }

  private async startTurn(text: string, sentBack: boolean): Promise<void> {
    const effort = this.effort()
    this.sentBack = sentBack
    this.turn = 'starting'
    this.state('busy')
    const r = await this.request('turn/start', {
      threadId: this.thread, input: this.input(text),
      ...(effort ? { effort } : {}),
      ...(this.spec.sandbox.type === 'workspaceWrite' ? { sandboxPolicy: this.spec.sandbox } : {}),
    })
    if (r.error) {
      this.turn = undefined
      this.state('idle')
      this.out(`${RED}⚠ turn/start: ${r.error.message}${OFF}`)
      await this.hook('StopFailure', { error: r.error.message ?? 'turn/start failed' })
      return
    }
    if (this.turn === 'starting') this.turn = r.result?.turn?.id
  }

  /**
   * A turn Codex left open with steered input it never acted on: interrupt it, and send
   * that input again as the next turn. One that won't end even then is dropped.
   */
  watchdog(now = Date.now(), quietMs = STEER_QUIET_MS): void {
    if (!this.turn || this.turn === 'starting' || this.stopping) return
    if (this.rescued) {
      if (now - this.rescued < 15_000) return
      this.out(`${YEL}⚠ the turn didn't end after an interrupt: dropped${OFF}`)
      void this.turnCompleted({ id: this.turn, status: 'interrupted', items: [] })
      return
    }
    if (!this.steered.length || this.running.size || now - this.lastEvent < quietMs) return
    this.out(`${YEL}⚠ Codex left the turn open without acting on what was sent into it: sending that again as a new turn${OFF}`)
    this.waiting.unshift(...this.steered.splice(0))
    this.rescued = now
    void this.request('turn/interrupt', { threadId: this.thread, turnId: this.turn }, 5000)
  }

  private async turnCompleted(t: { id?: string; status?: string; items?: Item[]; error?: { message?: string; codexErrorInfo?: unknown; additionalDetails?: string | null } | null }): Promise<void> {
    if (this.turn && this.turn !== 'starting' && t.id && t.id !== this.turn) return
    this.turn = undefined
    this.steered = []
    this.running.clear()
    this.rescued = 0
    this.fileChanges.clear()
    if (this.stopping) return
    if (t.status === 'failed') {
      const err = [t.error?.message, t.error?.codexErrorInfo ? JSON.stringify(t.error.codexErrorInfo) : '', t.error?.additionalDetails].filter(Boolean).join(' — ')
      this.out(`${RED}⚠ turn failed: ${err}${OFF}`)
      this.state('idle')
      await this.hook('StopFailure', { error: err.slice(0, 500) || 'unknown error' })
    } else {
      const text = lastText(t.items ?? [])
      const res = await this.hook('Stop', { stop_hook_active: this.sentBack, text: text.trim().slice(0, 200) })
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
    return roundTrip(this.sockPath, m, 5000).catch(() => ({ t: 'hook_result' }) as HubMsg)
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
        this.send({ id: a.rpcId, result: approvalAnswer(a.method, a.params, m.behavior === 'allow') })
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
    if (this.turn && this.turn !== 'starting') void this.request('turn/interrupt', { threadId: this.thread, turnId: this.turn }, 5000)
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

  /** codex went away while running: the hub restarts the session and re-delivers its work. */
  private async fail(reason: string): Promise<void> {
    if (this.stopping) return
    this.out(`${RED}${reason}${OFF}`)
    if (!this.thread) return this.fatal(reason)
    this.stopping = true
    await this.hook('SessionEnd', { source: 'other' })
    process.exit(1)
  }

  async shutdown(code: number): Promise<void> {
    if (this.stopping) return
    this.stopping = true
    if (this.turn && this.turn !== 'starting') await this.request('turn/interrupt', { threadId: this.thread, turnId: this.turn }, 3000)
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
    console.error('usage: driver.ts <codex.json>')
    process.exit(2)
  }
  const spec = JSON.parse(readFileSync(specFile, 'utf8')) as CodexSpec
  const d = new Driver(spec)
  for (const sig of ['SIGHUP', 'SIGTERM'] as const) process.on(sig, () => void d.shutdown(0))
  // Ctrl-C in the pane stops the running turn, as Esc does in Claude Code; /exit ends the session.
  process.on('SIGINT', () => d.interrupt())
  setInterval(() => d.watchdog(), Math.min(5000, Math.max(200, STEER_QUIET_MS / 4))).unref()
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
