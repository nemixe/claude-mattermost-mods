/**
 * Codex sessions: the launch spec the hub writes for a Codex session (any role), read by its
 * driver (src/codex/driver.ts), which runs `codex app-server` in the session's tmux
 * pane. Pure apart from writing the spec file — the mapping is unit-tested.
 *
 * What Claude Code gets from flags and hooks, Codex gets here:
 * - the system prompt → developerInstructions (with the bridge's instructions and, for a
 *   worker, the workspace's CLAUDE.md: in the workspace folder Codex reads it itself, as AGENTS.md);
 * - --mcp-config → mcp_servers: the workspace's .mcp.json servers and mmhub, whose
 *   bridge runs tools-only (Codex has no channels: the driver delivers messages);
 * - --permission-mode → a sandbox and an approval policy (approvals go to the thread as 🔐 posts);
 * - the PreToolUse hook (another agent nobody asked for) → the same hook.ts, as a Codex hook;
 * - session-mod's per-request effort → the turn's reasoning effort, read from the same file.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join, resolve } from 'path'
import type { Effort, Role } from '../shared/ipc'
import type { Paths } from '../shared/paths'
import { peekJson } from '../shared/util'
import { instructionsFor, type Reports } from '../bridge/tools'
import { sessionFiles, shq, type SessionFiles } from './spawn'
import type { Workspace } from './workspaces'

/** Codex's reasoning efforts for the hub's levels: it has no "max". */
export function codexEffort(level: Effort | undefined): string | undefined {
  return level === 'max' ? 'xhigh' : level
}

export type CodexSandbox =
  | { type: 'dangerFullAccess' }
  | { type: 'readOnly' }
  | { type: 'workspaceWrite'; writableRoots: string[]; networkAccess: boolean; excludeTmpdirEnvVar: boolean; excludeSlashTmp: boolean }

/**
 * A Claude Code permission mode as Codex's sandbox and approval policy. bypassPermissions
 * runs unsandboxed and never asks; dontAsk stays sandboxed and never asks (what the sandbox
 * refuses fails); the rest write in the session's folders and ask to go past them.
 */
export function codexPermissions(permissionMode: string, writableRoots: string[]): { approvalPolicy: 'never' | 'on-request'; sandbox: CodexSandbox } {
  if (permissionMode === 'bypassPermissions') return { approvalPolicy: 'never', sandbox: { type: 'dangerFullAccess' } }
  const sandbox: CodexSandbox = { type: 'workspaceWrite', writableRoots: [...new Set(writableRoots.map(p => resolve(p)))], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
  return { approvalPolicy: permissionMode === 'dontAsk' ? 'never' : 'on-request', sandbox }
}

/**
 * Where a worker writes besides its own folder: the workspace's knowledge/ and inbox/,
 * and its repos (a worktree's commits land in the repo's own .git).
 */
export function workerWritableRoots(w: Workspace, cwd: string): string[] {
  const repoGits = w.repos.map(r => resolve(r.path)).flatMap(p => (existsSync(join(p, '.git')) ? [join(p, '.git')] : []))
  return [cwd, join(w.dir, 'knowledge'), join(w.dir, 'inbox'), ...repoGits]
}

/** An MCP server as Codex's config wants it (stdio, or a URL). */
type CodexMcp = { command: string; args?: string[]; env?: Record<string, string> } | { url: string; http_headers?: Record<string, string> }

/** The workspace's .mcp.json servers in Codex's form; ones it can't take are left out. */
export function codexMcpServers(mcpJson: Record<string, unknown>): Record<string, CodexMcp> {
  const out: Record<string, CodexMcp> = {}
  for (const [name, raw] of Object.entries(mcpJson)) {
    if (name === 'mmhub' || !raw || typeof raw !== 'object' || !/^[A-Za-z0-9_-]+$/.test(name)) continue
    const s = raw as { command?: unknown; args?: unknown; env?: unknown; url?: unknown; headers?: unknown }
    const strMap = (v: unknown) => (v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([, x]) => typeof x === 'string')) as Record<string, string> : undefined)
    if (typeof s.command === 'string') {
      const args = Array.isArray(s.args) ? s.args.filter((a): a is string => typeof a === 'string') : undefined
      const env = strMap(s.env)
      out[name] = { command: s.command, ...(args?.length ? { args } : {}), ...(env && Object.keys(env).length ? { env } : {}) }
    } else if (typeof s.url === 'string') {
      const headers = strMap(s.headers)
      out[name] = { url: s.url, ...(headers && Object.keys(headers).length ? { http_headers: headers } : {}) }
    }
  }
  return out
}

/** What the driver needs to run one Codex session (written as <session>/codex.json, 0600). */
export type CodexSpec = {
  key: string
  role: Role
  codexBin: string
  cwd: string
  /** The Codex thread to resume; unset: a new one. */
  resumeThread?: string
  model?: string
  developerInstructions: string
  approvalPolicy: 'never' | 'on-request'
  sandbox: CodexSandbox
  /** The effort when the hub sets none in effortFile (a router's: routerArgs'). */
  defaultEffort?: string
  mcpServers: Record<string, CodexMcp>
  /** Run before each shell command (hook.ts: another agent nobody asked for is denied). */
  preToolUseHook: string
  /** The effort file the hub writes (session-mod's, for Claude); read before each turn. */
  effortFile: string
  /** The driver says here whether a turn runs ("busy"/"idle"), for the hub's watchdog. */
  stateFile: string
  /** Why it couldn't start, for the hub's notice (the pane is gone by then). */
  errorFile: string
}

export function codexFiles(f: SessionFiles): { spec: string; state: string; error: string } {
  return { spec: join(f.dir, 'codex.json'), state: join(f.dir, 'codex-state'), error: join(f.dir, 'codex-error') }
}

/**
 * Whether Codex or Antigravity loads the workspace's CLAUDE.md itself: a session in the
 * workspace folder reads its AGENTS.md (a link to CLAUDE.md, workspaces.ts), as both read
 * AGENTS.md in their working folder. A worker, in .worktrees/<id>, doesn't: neither looks
 * above a folder that isn't in a git repo.
 */
export function readsAgentsMd(workspaceDir: string, cwd: string): boolean {
  return resolve(cwd) === resolve(workspaceDir) && existsSync(join(workspaceDir, 'AGENTS.md'))
}

/**
 * The text a Codex, Antigravity or OpenCode session starts with: its role prompt, the
 * bridge's rules, and the workspace's CLAUDE.md unless it reads that itself (readsClaudeMd,
 * else readsAgentsMd with cwd), which keeps it current when it is edited.
 */
export function codexInstructions(o: { prompt: string; role: Role; reports: Reports; direct?: boolean; solo?: boolean; workspaceDir: string; cwd?: string; readsClaudeMd?: boolean }): string {
  let claudeMd = ''
  const readsItself = o.readsClaudeMd ?? (!!o.cwd && readsAgentsMd(o.workspaceDir, o.cwd))
  try {
    if (!readsItself) claudeMd = readFileSync(join(o.workspaceDir, 'CLAUDE.md'), 'utf8').trim()
  } catch {}
  return [
    o.prompt.trim(),
    `## How the hub reaches you\n\n${instructionsFor(o.role, o.reports, !!o.direct, !!o.solo)} The hub's tools are the \`mmhub\` MCP server's: where these instructions say \`mcp__mmhub__reply\`, use its \`reply\` tool (likewise prepare_repo, update_summary, …). Context the hub adds (your worktrees, repos, reporting rules) comes in a <mmhub-context> block before a message.`,
    claudeMd ? `## Workspace instructions (its CLAUDE.md)\n\n${claudeMd.slice(0, 20_000)}` : '',
  ].filter(Boolean).join('\n\n')
}

export function writeCodexSpec(o: {
  paths: Paths
  key: string
  role: Role
  workspace: Workspace
  cwd: string
  codexBin: string
  bunBin: string
  root: string
  prompt: string
  permissionMode: string
  reports: Reports
  direct?: boolean
  /** A solo thread session (a router that does the work itself): its tools are a solo router's. */
  solo?: boolean
  /** A router: it reads and posts, so a read-only sandbox that never asks. */
  readOnly?: boolean
  defaultEffort?: Effort
  model?: string
  resumeThread?: string
}): { files: SessionFiles; specFile: string; spec: CodexSpec } {
  const f = sessionFiles(o.paths, o.key)
  mkdirSync(f.dir, { recursive: true, mode: 0o700 })
  const cf = codexFiles(f)
  const ws = peekJson<{ mcpServers?: Record<string, unknown> }>(join(o.workspace.dir, '.mcp.json'), () => ({})).mcpServers ?? {}
  // Like Claude's system prompt, the instructions are fixed when the session is made: a resumed thread keeps its own.
  if (!existsSync(f.prompt)) writeFileSync(f.prompt, codexInstructions({ prompt: o.prompt, role: o.role, reports: o.reports, direct: o.direct, solo: o.solo, workspaceDir: o.workspace.dir, cwd: o.cwd }), { mode: 0o600 })
  const spec: CodexSpec = {
    key: o.key,
    role: o.role,
    codexBin: o.codexBin,
    cwd: o.cwd,
    ...(o.resumeThread ? { resumeThread: o.resumeThread } : {}),
    ...(o.model ? { model: o.model } : {}),
    developerInstructions: readFileSync(f.prompt, 'utf8'),
    // A direct session works on the repos where they are; a solo one in its own worktrees in the workspace folder (its cwd).
    ...(o.readOnly
      ? { approvalPolicy: 'never' as const, sandbox: { type: 'readOnly' as const } }
      : codexPermissions(o.permissionMode, o.direct ? [o.cwd, ...o.workspace.repos.map(r => r.path)] : workerWritableRoots(o.workspace, o.cwd))),
    ...(o.defaultEffort ? { defaultEffort: codexEffort(o.defaultEffort) } : {}),
    mcpServers: {
      ...codexMcpServers(ws),
      mmhub: {
        command: o.bunBin,
        args: [join(o.root, 'src', 'bridge', 'server.ts')],
        env: {
          MMHUB_SESSION_KEY: o.key, MMHUB_ROLE: o.role, MMHUB_STATE_DIR: o.paths.dir, MMHUB_REPORTS: o.reports, MMHUB_TOOLS_ONLY: '1',
          ...(o.direct ? { MMHUB_DIRECT: '1' } : {}),
          ...(o.solo ? { MMHUB_SOLO: '1' } : {}),
        },
      },
    },
    // No session key in it: Codex trusts a hook by its command, so one trust covers every session (the key comes from the env).
    preToolUseHook: `${shq(o.bunBin)} ${shq(join(o.root, 'src', 'hook.ts'))}`,
    effortFile: f.effort,
    stateFile: cf.state,
    errorFile: cf.error,
  }
  writeFileSync(cf.spec, JSON.stringify(spec, null, 2) + '\n', { mode: 0o600 })
  return { files: f, specFile: cf.spec, spec }
}

/** The pane's command: the driver, with its spec. */
export function codexDriverArgv(o: { bunBin: string; root: string; specFile: string }): string[] {
  return [o.bunBin, join(o.root, 'src', 'codex', 'driver.ts'), o.specFile]
}

/** Whether the driver says a turn runs (what "esc to interrupt" on screen says for Claude Code). */
export function codexBusy(stateFile: string): boolean {
  try {
    return readFileSync(stateFile, 'utf8').trim() === 'busy'
  } catch {
    return false
  }
}
