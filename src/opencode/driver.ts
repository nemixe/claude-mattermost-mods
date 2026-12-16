#!/usr/bin/env bun
/**
 * The OpenCode driver: what runs in an OpenCode session's tmux pane (`bun driver.ts
 * <opencode.json>`, src/hub/opencode.ts writes the spec). Like the Antigravity driver, it is
 * the session's connection to the hub, and runs OpenCode as an Agent Client Protocol server
 * (`opencode acp`, JSON-RPC over stdio). `opencode acp` starts a private `opencode serve`,
 * which reads the spec's config (its permission rules) from OPENCODE_CONFIG_CONTENT.
 *
 * - a message from the hub starts a turn (session/prompt). One that arrives during a turn
 *   steers it, as in OpenCode's own app: ACP takes no second prompt, so it goes to OpenCode's
 *   server API (delivery "steer"), and the turn takes it in at its next step. `opencode acp`'s
 *   private server can't be reached (its password is its own), so the driver starts one of
 *   its own for that, on the same sessions, which only takes the message in: the turn's
 *   server runs it. What the turn didn't take (it came after its last step) is taken back and
 *   the turn goes on with it. To the hub it is one turn, as a steered one is for Claude Code.
 *   An OpenCode without that API gets it when the turn ends, the same way;
 * - OpenCode's permission requests: it asks before every shell command (the config says
 *   so). The hub's own tools are allowed; a command first goes to the hub's check for
 *   another agent nobody asked for (what hook.ts does for Claude); then the spec's policy:
 *   allow, deny, or ask in the thread as a 🔐 prompt;
 * - it tells the hub what Claude Code's hooks would: SessionStart (whose context goes in
 *   front of the next message), Stop with the turn's last text (the hub may send the turn
 *   back), StopFailure with the error, SessionEnd;
 * - each turn goes at the effort the hub set (the effort file session-mod reads for
 *   Claude), the nearest the model offers.
 *
 * The pane shows what the session does. Typing a line sends it to the session; `/exit`
 * (what the hub types to close a session) ends it. Exits non-zero, with the reason in the
 * spec's errorFile, when it can't start.
 */

import { randomBytes } from 'crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import net from 'net'
import { dirname, join } from 'path'
import { encode, isEffort, LineDecoder, PROTO, roundTrip, type ClientMsg, type HookEvent, type HubMsg } from '../shared/ipc'
import { paths } from '../shared/paths'
import { META_KEY_RE } from '../shared/util'
import { opencodeEffort, type OpencodeSpec } from '../hub/opencode'
import { errorText, permissionAnswer, type PermissionOption } from '../antigravity/driver'
import { channelText, permissionCode } from '../codex/driver'

// ---------------------------------------------------------------- pure helpers (tested)

/** A tool call as OpenCode's ACP server describes it. */
export type ToolCall = { toolCallId?: string; name?: string; title?: string; kind?: string; status?: string; rawInput?: Record<string, any>; locations?: { path: string }[] }
/** One of a session's config options (model, effort, mode). */
export type ConfigOption = { id: string; category?: string; currentValue?: string; options?: { value: string }[] }

/** The MCP tools an OpenCode "execute" call runs (its code calls them as tools.<server>.<tool> or tools["<server>"]…). */
export function toolsInCode(code: string): string[] {
  const out: string[] = []
  for (const m of code.matchAll(/\btools\s*(?:\.\s*([A-Za-z_$][\w$-]*)|\[\s*["'`]([^"'`]+)["'`]\s*\])\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*["'`]([^"'`]+)["'`]\s*\])?/g)) {
    out.push(`${m[1] ?? m[2]}.${m[3] ?? m[4] ?? '?'}`)
  }
  return out
}

/**
 * The hub's own tools (the mmhub server's): what they do is the hub's to check, so they need
 * no prompt. OpenCode names an MCP tool server_tool, or runs it from code ("execute").
 */
export function isHubTool(tc: ToolCall): boolean {
  if (/^mmhub_/.test(tc.name ?? '')) return true
  const code = tc.name === 'execute' ? tc.rawInput?.code : undefined
  if (typeof code !== 'string') return false
  const used = toolsInCode(code)
  return used.length > 0 && used.every(t => t.startsWith('mmhub.'))
}

/** The shell command a tool call runs, if it runs one (OpenCode's shell tool, once its input is known). */
export function commandOf(tc: ToolCall): string | undefined {
  const c = tc.rawInput?.command
  return (tc.kind === 'execute' || tc.name === 'shell' || tc.name === 'bash') && typeof c === 'string' ? c : undefined
}

/** What a permission request asks, as a hub permission prompt. */
export function promptFor(tc: ToolCall, sessionCwd?: string): { tool_name: string; description: string; input_preview: string } {
  const cmd = commandOf(tc)
  if (cmd !== undefined) {
    const cwd = tc.rawInput?.cwd ?? tc.rawInput?.workdir
    const where = cwd && cwd !== sessionCwd ? `\n(in ${cwd})` : ''
    const said = typeof tc.rawInput?.description === 'string' ? tc.rawInput.description : tc.title && tc.title !== cmd ? tc.title : 'Run a command'
    return { tool_name: 'Bash', description: said, input_preview: `${cmd}${where}`.slice(0, 2000) }
  }
  if (tc.name === 'execute' && typeof tc.rawInput?.code === 'string') {
    const used = toolsInCode(tc.rawInput.code)
    return { tool_name: used.length === 1 ? `mcp__${used[0]!.replace('.', '__')}` : 'execute', description: used.length ? `Call ${used.join(', ')}` : 'Run code', input_preview: tc.rawInput.code.slice(0, 2000) }
  }
  const files = (tc.locations ?? []).map(l => l.path).join('\n')
  const tool = tc.kind === 'edit' ? 'Edit' : tc.kind === 'read' ? 'Read' : tc.kind === 'fetch' ? 'WebFetch' : tc.kind === 'search' ? 'Grep' : tc.name ?? 'OpenCode'
  return { tool_name: tool, description: String(tc.title ?? tc.name ?? 'Use a tool'), input_preview: (files || JSON.stringify(tc.rawInput ?? {})).slice(0, 2000) }
}

/** The session's parameters for session/new and session/resume. */
export function sessionParams(s: OpencodeSpec): Record<string, unknown> {
  return {
    cwd: s.cwd,
    mcpServers: s.mcpServers,
    ...(s.additionalDirectories.length ? { additionalDirectories: s.additionalDirectories } : {}),
  }
}

/** A model as the session offers it: as given, or a bare name (kimi-k3) when one provider/model ends in it. */
export function modelValue(model: string, offered: string[]): string {
  if (offered.includes(model) || model.includes('/')) return model
  const ends = offered.filter(v => v.endsWith(`/${model}`))
  return ends.length === 1 ? ends[0]! : model
}

/** The env `opencode acp` runs with: its private server reads the session's config from it. */
export function acpEnv(spec: Pick<OpencodeSpec, 'key' | 'config'>, env: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  return { ...env, MMHUB_SESSION_KEY: spec.key, OPENCODE_CONFIG_CONTENT: JSON.stringify(spec.config) }
}

/**
 * The env of the server the driver starts to steer a turn (`opencode serve`): its password,
 * and none of OpenCode's config (no user or project config, none of the session's): it only
 * takes a message in, so it starts no MCP servers. It keeps OpenCode's data folder, where
 * the sessions are.
 */
export function steerEnv(password: string, configHome: string, env: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) if (v !== undefined && k !== 'OPENCODE_CONFIG' && k !== 'OPENCODE_CONFIG_DIR') out[k] = v
  return { ...out, OPENCODE_PASSWORD: password, XDG_CONFIG_HOME: configHome, OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_CONFIG_CONTENT: '{}' }
}

/** Where `opencode serve --stdio` listens: its first line, {"url": …}. */
export function serverAddress(line: string): string | undefined {
  try {
    const url = JSON.parse(line)?.url
    return typeof url === 'string' && /^https?:\/\//.test(url) ? url.replace(/\/+$/, '') : undefined
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------- the driver

type Rpc = { jsonrpc?: string; id?: number | string; method?: string; params?: any; result?: any; error?: { code?: number; message?: string; data?: unknown } }
/** An `opencode serve` of the driver's own: where, its password, the process. */
type Side = { url: string; auth: string; proc: ReturnType<typeof Bun.spawn> }

const DIM = '\x1b[2m', OFF = '\x1b[0m', BOLD = '\x1b[1m', RED = '\x1b[31m', YEL = '\x1b[33m'

export class Driver {
  private app!: ReturnType<typeof Bun.spawn>
  private nextId = 1
  private calls = new Map<number, (r: Rpc) => void>()
  private session = ''
  /** The session's config options (model, effort, mode), as OpenCode last said. */
  private options: ConfigOption[] = []
  /** The session is in a turn: from its prompt until the hub has its end (Stop's answer included). */
  private running = false
  /** A session/prompt is out: OpenCode runs the turn, and takes a steer at its next step. */
  private inTurn = false
  /** Input for the next turn: what came in while no prompt was out, or what couldn't steer. */
  private waiting: string[] = []
  /** What steered the running turn, by its id in OpenCode's inbox (until the turn has taken it). */
  private steered = new Map<string, string>()
  /** Steers on their way to OpenCode. */
  private steering = new Set<Promise<void>>()
  /** OpenCode's server the driver steers through, started for the first steer of a turn. */
  private side: Promise<Side | undefined> | undefined
  /** Why this session can't be steered (its messages wait for the turn's end), once it can't. */
  private noSteer: string | undefined
  /** The turn's agent messages, by message id, in order: the last is what it ended with. */
  private messages = new Map<string, string>()
  private shownUpTo = new Map<string, number>()
  /** Tool calls shown in the pane (OpenCode sends a call's input in later updates). */
  private shownTools = new Set<string>()
  /** Context from SessionStart, in front of the next message. */
  private context: string | undefined
  /** The running turn is one the hub sent back (Stop's block): its Stop may not be sent back again. */
  private sentBack = false
  private sock: net.Socket | null = null
  private welcomed = false
  /** Permission requests waiting for a person: code → the request. */
  private asks = new Map<string, { rpcId: number | string; options: PermissionOption[]; msg: Extract<ClientMsg, { t: 'permission_request' }> }>()
  private stopping = false
  private readonly sockPath = paths().sock
  private readonly spawnId = process.env.MMHUB_SPAWN

  constructor(private readonly spec: OpencodeSpec, private readonly out: (line: string) => void = l => process.stdout.write(l + '\n')) {}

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

  // ------------------------------------------------------------ opencode acp

  private async launch(): Promise<void> {
    const app = Bun.spawn([this.spec.opencodeBin, 'acp'], { cwd: this.spec.cwd, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: acpEnv(this.spec) })
    this.app = app
    void this.readLines(app.stdout as ReadableStream<Uint8Array>, line => this.onApp(line))
    void this.readLines(app.stderr as ReadableStream<Uint8Array>, line => {
      if (/\b(error|fatal|panic)/i.test(line)) this.out(`${DIM}opencode: ${line.replace(/\x1b\[[0-9;]*m/g, '').slice(0, 300)}${OFF}`)
    })
    void app.exited.then(code => {
      if (!this.stopping) void this.fail(`opencode acp exited (${code})`)
    })
    const init = await this.request('initialize', {
      protocolVersion: 1,
      // No elicitation: nobody answers a form in this terminal (OpenCode's question tool is off, too).
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'mmhub', title: 'Mattermost hub', version: '1' },
    })
    if (init.error) await this.fatal(`opencode acp: ${errorText(init.error)}`)
  }

  private async openSession(): Promise<void> {
    const s = this.spec
    if (s.resumeSession) {
      const r = await this.request('session/resume', { sessionId: s.resumeSession, ...sessionParams(s) })
      if (!r.error) {
        this.session = s.resumeSession
        this.setOptions(r.result?.configOptions)
        this.out(`${DIM}resumed OpenCode session ${this.session}${OFF}`)
      } else {
        this.out(`${YEL}couldn't resume OpenCode session ${s.resumeSession} (${errorText(r.error)}) — starting a new one${OFF}`)
        s.resumeSession = undefined
      }
    }
    if (!this.session) {
      const r = await this.request('session/new', sessionParams(s))
      if (!r.result?.sessionId) {
        const why = errorText(r.error)
        await this.fatal(`opencode couldn't start a session: ${why}${/auth|sign|log ?in|credential/i.test(why) ? ' (sign in on the hub\'s machine with `opencode auth login`)' : ''}`)
      }
      this.session = r.result.sessionId
      this.setOptions(r.result.configOptions)
    }
    if (s.model) {
      const value = modelValue(s.model, this.option('model')?.options?.map(o => o.value) ?? [])
      if (value !== this.option('model')?.currentValue) await this.setOption('model', value, `model ${s.model}`, "OpenCode's default model")
    }
    const mode = this.option('mode')?.currentValue
    if (mode ? mode !== s.mode : s.mode !== 'build') await this.setOption('mode', s.mode, `mode ${s.mode}`, mode ?? 'build')
    this.out(`${DIM}OpenCode session ${this.session} (${this.option('model')?.currentValue ?? 'default model'}, ${s.mode}) in ${s.cwd}${OFF}`)
  }

  /** The session's option of a category (model, thought_level, mode), or by its id. */
  private option(category: string): ConfigOption | undefined {
    return this.options.find(o => o.category === category) ?? this.options.find(o => o.id === category)
  }

  private setOptions(opts: unknown): void {
    if (Array.isArray(opts)) this.options = opts as ConfigOption[]
  }

  /** Set a config option; on failure say so and go on with `fallback`. */
  private async setOption(category: string, value: string, what: string, fallback: string): Promise<boolean> {
    const configId = this.option(category)?.id ?? category
    const r = await this.request('session/set_config_option', { sessionId: this.session, configId, value })
    if (r.error) {
      this.out(`${YEL}⚠ couldn't use ${what}: ${errorText(r.error)} — on ${fallback}${OFF}`)
      return false
    }
    this.setOptions(r.result?.configOptions)
    return true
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
        resolve({ id, error: { message: `${method}: no answer from opencode` } })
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
      case 'tool_call':
      case 'tool_call_update': {
        if (u.status === 'failed') {
          this.out(`${YEL}✗ ${String(u.title ?? u.name ?? 'tool').slice(0, 200)} failed${OFF}`)
          return
        }
        this.showTool(u)
        return
      }
      case 'config_option_update':
        this.setOptions(u.configOptions)
        return
    }
  }

  /** A tool call in the pane, once: its first update that says what it does (a command's comes after the call). */
  private showTool(tc: ToolCall): void {
    const id = tc.toolCallId
    if (!id || this.shownTools.has(id)) return
    const cmd = commandOf(tc)
    const code = tc.name === 'execute' || (tc.kind === 'other' && typeof tc.rawInput?.code === 'string') ? tc.rawInput?.code : undefined
    let line: string | undefined
    if (cmd !== undefined) line = `$ ${cmd.slice(0, 200)}`
    else if (typeof code === 'string') line = toolsInCode(code).length ? `→ ${toolsInCode(code).join(', ')}` : undefined
    else if (tc.kind === 'execute' || tc.name === 'execute') line = undefined // its input comes in a later update
    else if (tc.kind === 'edit') line = `✎ ${(tc.locations ?? []).map(l => l.path).join(', ').slice(0, 200) || tc.title}`
    else line = `· ${String(tc.title ?? tc.name ?? 'tool').slice(0, 200)}`
    if (line === undefined) return
    this.shownTools.add(id)
    this.showMessages()
    this.out(`${DIM}${line}${OFF}`)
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
    const msg: Extract<ClientMsg, { t: 'permission_request' }> = { t: 'permission_request', request_id: code, ...promptFor(tc, this.spec.cwd) }
    this.asks.set(code, { rpcId: m.id!, options, msg })
    this.out(`${YEL}🔐 ${msg.tool_name}: ${msg.description} — waiting for an answer in Mattermost (${code})${OFF}`)
    this.toHub(msg)
  }

  // ------------------------------------------------------------ turns

  private effort(): string | undefined {
    let level = this.spec.defaultEffort
    try {
      const set = readFileSync(this.spec.effortFile, 'utf8').trim()
      if (isEffort(set)) level = set
    } catch {}
    return opencodeEffort(level, this.option('thought_level')?.options?.map(o => o.value) ?? [])
  }

  private input(text: string): unknown[] {
    const ctx = this.context
    this.context = undefined
    return [{ type: 'text', text: ctx ? `<mmhub-context>\n${ctx}\n</mmhub-context>\n\n${text}` : text }]
  }

  /** Something for the session: a new turn, a steer of the running one, or input for the one after it. */
  private async give(text: string): Promise<void> {
    if (!this.running) return this.startTurn(text, false)
    if (this.inTurn && !this.noSteer) return this.steer(text)
    this.waiting.push(text)
  }

  private async startTurn(text: string, sentBack: boolean): Promise<void> {
    this.running = true
    this.sentBack = sentBack
    this.messages.clear()
    this.shownUpTo.clear()
    this.shownTools.clear()
    this.state('busy')
    const effort = this.effort()
    if (effort && effort !== this.option('thought_level')?.currentValue) await this.setOption('thought_level', effort, `effort ${effort}`, 'the effort it had')
    this.inTurn = true
    const r = await this.request('session/prompt', { sessionId: this.session, prompt: this.input(text) }, 0)
    this.inTurn = false
    await this.turnEnded(r)
  }

  private async turnEnded(r: Rpc): Promise<void> {
    this.showMessages(true)
    // OpenCode drops what a turn asked when it ends.
    for (const a of this.asks.values()) this.out(`${DIM}🔐 ${a.msg.request_id}: no longer asked${OFF}`)
    this.asks.clear()
    if (this.stopping) return
    // Steers on their way land in the inbox; what the turn didn't take is taken back, as input.
    await Promise.allSettled([...this.steering])
    const left = await this.takeBack()
    // To the hub, what it sent during the turn went into the turn (Claude Code takes a message
    // mid-turn into the running turn): its Stop judges whether the turn posted, and ends
    // those messages. So the turn goes on with what it didn't take, and the hub hears one end.
    // Until the hub has the hook, the turn still runs: what it sends meanwhile waits.
    if (r.error) {
      const err = errorText(r.error)
      this.out(`${RED}⚠ turn failed: ${err}${OFF}`)
      // The hub sends them again with the retry (or ends them, when it won't retry).
      const dropped = left.length + this.waiting.splice(0).length
      if (dropped) this.out(`${DIM}(${dropped} message${dropped === 1 ? '' : 's'} that came in during it go back to the hub with it)${OFF}`)
      await this.hook('StopFailure', { error: err.slice(0, 500) })
    } else {
      const reason = r.result?.stopReason
      if (reason && reason !== 'end_turn') this.out(`${DIM}(turn ended: ${reason})${OFF}`)
      const during = [...left, ...this.waiting.splice(0)]
      if (during.length) {
        this.out(`${DIM}(going on with what came in during the turn)${OFF}`)
        await this.startTurn(during.join('\n\n'), false)
        return
      }
      const res = await this.hook('Stop', { stop_hook_active: this.sentBack, text: this.lastText().trim().slice(0, 200) })
      if (res.t === 'hook_result' && res.block) {
        this.out(`${DIM}(sent back by the hub)${OFF}`)
        await this.startTurn(res.block, true)
        return
      }
    }
    this.running = false
    this.state('idle')
    this.stopSide()
    // What came in while the hub had the hook: a turn of its own.
    const next = this.waiting.splice(0)
    if (next.length) await this.startTurn(next.join('\n\n'), false)
  }

  // ------------------------------------------------------------ steering (OpenCode's server API)

  /** Into the running turn, at its next step; if it can't go, it waits for the turn's end. */
  private steer(text: string): void {
    const p = this.steerIn(text).then(id => {
      if (id) {
        this.steered.set(id, text)
        this.out(`${DIM}(into the running turn, at its next step)${OFF}`)
      } else this.waiting.push(text)
    })
    this.steering.add(p)
    void p.finally(() => this.steering.delete(p))
  }

  /** Put a message in the session's inbox to steer the turn (the turn's own server runs it): its inbox id. */
  private async steerIn(text: string): Promise<string | undefined> {
    const side = await this.sideServer()
    if (!side) return undefined
    try {
      const r = await fetch(`${side.url}/api/session/${encodeURIComponent(this.session)}/prompt`, {
        method: 'POST',
        headers: { authorization: side.auth, 'content-type': 'application/json' },
        body: JSON.stringify({ text, delivery: 'steer', resume: false }),
        signal: AbortSignal.timeout(10_000),
      })
      const body = (await r.json().catch(() => undefined)) as { data?: { id?: unknown }; _tag?: string; message?: string } | undefined
      if (r.ok && typeof body?.data?.id === 'string') return body.data.id
      const why = `${r.status}${body?.message ? ` ${body.message}` : ''}`
      // No such route: this OpenCode has no session prompt API to steer with.
      if (r.status === 404 && !body?._tag) this.cantSteer(`its server has no session prompt API (${why})`)
      else this.out(`${YEL}⚠ couldn't steer the turn (${why.slice(0, 200)}) — it goes in when the turn ends${OFF}`)
    } catch (err) {
      this.out(`${YEL}⚠ couldn't steer the turn (${err instanceof Error ? err.message : String(err)}) — it goes in when the turn ends${OFF}`)
    }
    return undefined
  }

  private cantSteer(why: string): void {
    if (this.noSteer) return
    this.noSteer = why
    this.out(`${YEL}⚠ can't steer this session: ${why} — what comes in during a turn goes in when it ends${OFF}`)
  }

  private sideServer(): Promise<Side | undefined> {
    this.side ??= this.startSide().catch(err => {
      this.cantSteer(`OpenCode's server didn't start (${err instanceof Error ? err.message : String(err)})`)
      return undefined
    })
    return this.side
  }

  /** `opencode serve` on a free port with a password of its own; it says where on its first line, and runs until its stdin closes. */
  private async startSide(): Promise<Side> {
    const password = randomBytes(24).toString('base64url')
    const configHome = join(dirname(this.spec.stateFile), 'opencode-steer-config')
    mkdirSync(configHome, { recursive: true })
    const proc = Bun.spawn([this.spec.opencodeBin, 'serve', '--stdio', '--port', '0'], { cwd: this.spec.cwd, stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', env: steerEnv(password, configHome) })
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader()
    const dec = new TextDecoder()
    let buf = ''
    let late = false
    const timer = setTimeout(() => {
      late = true
      proc.kill()
    }, 20_000)
    try {
      while (!buf.includes('\n')) {
        const { value, done } = await reader.read()
        if (done) throw new Error(late ? 'it said nothing in 20s' : `it exited (${await proc.exited})`)
        buf += dec.decode(value, { stream: true })
      }
    } finally {
      clearTimeout(timer)
    }
    void (async () => {
      while (!(await reader.read().catch(() => ({ done: true }))).done) {}
    })()
    const url = serverAddress(buf.slice(0, buf.indexOf('\n')))
    if (!url) {
      proc.kill()
      throw new Error(`it said no address (${buf.slice(0, 120)})`)
    }
    return { url, auth: `Basic ${btoa(`opencode:${password}`)}`, proc }
  }

  /** What steered the turn but wasn't taken in (it came after the turn's last step): out of the inbox, in order. */
  private async takeBack(): Promise<string[]> {
    if (!this.steered.size) return []
    const ours = new Map(this.steered)
    this.steered.clear()
    const side = await this.side
    if (!side) return []
    const base = `${side.url}/api/session/${encodeURIComponent(this.session)}/inbox`
    try {
      const r = await fetch(base, { headers: { authorization: side.auth }, signal: AbortSignal.timeout(10_000) })
      const items = ((await r.json().catch(() => undefined)) as { data?: { id?: string }[] } | undefined)?.data
      if (!r.ok || !Array.isArray(items)) throw new Error(`its inbox: ${r.status}`)
      const left: string[] = []
      for (const it of items) {
        const text = it?.id ? ours.get(it.id) : undefined
        if (text === undefined) continue
        const d = await fetch(`${base}/${encodeURIComponent(it.id!)}`, { method: 'DELETE', headers: { authorization: side.auth }, signal: AbortSignal.timeout(10_000) })
        // One that stays goes into the session's next turn.
        if (d.ok) left.push(text)
      }
      return left
    } catch (err) {
      this.out(`${YEL}⚠ couldn't see what the turn took in (${err instanceof Error ? err.message : String(err)}): what it didn't goes into the next turn${OFF}`)
      return []
    }
  }

  /** The session is idle: its steering server goes (the next turn's first steer starts one). */
  private stopSide(): void {
    const side = this.side
    this.side = undefined
    void side?.then(s => {
      try {
        s?.proc.kill()
      } catch {}
    })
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
    if (this.running) this.send({ method: 'session/cancel', params: { sessionId: this.session } })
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

  /** opencode went away while running: the hub restarts the session and re-delivers its work. */
  private async fail(reason: string): Promise<void> {
    if (this.stopping) return
    this.out(`${RED}${reason}${OFF}`)
    if (!this.session) return this.fatal(reason)
    this.stopping = true
    this.stopSide()
    await this.hook('SessionEnd', { source: 'other' })
    process.exit(1)
  }

  async shutdown(code: number): Promise<void> {
    if (this.stopping) return
    this.stopping = true
    if (this.running) this.send({ method: 'session/cancel', params: { sessionId: this.session } })
    this.state('idle')
    this.stopSide()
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
    console.error('usage: driver.ts <opencode.json>')
    process.exit(2)
  }
  const spec = JSON.parse(readFileSync(specFile, 'utf8')) as OpencodeSpec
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
