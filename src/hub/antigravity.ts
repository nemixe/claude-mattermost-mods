/**
 * Antigravity sessions: the launch spec the hub writes for a session that runs Google's
 * Antigravity CLI (`agy`), read by its driver (src/antigravity/driver.ts), which runs
 * `agy acp` (the Agent Client Protocol server) in the session's tmux pane. Pure apart
 * from writing the spec file — the mapping is unit-tested.
 *
 * What Claude Code gets from flags and hooks, Antigravity gets here:
 * - the system prompt → appended to agy's own (session/new's _meta.antigravity.systemPrompt),
 *   with the bridge's instructions and, for a worker, the workspace's CLAUDE.md (as for
 *   Codex; in the workspace folder agy reads it itself, as AGENTS.md);
 * - --mcp-config → the session's mcpServers: the workspace's .mcp.json servers and mmhub,
 *   whose bridge runs tools-only (the driver delivers messages), its tools loaded eagerly;
 * - --add-dir → the session's additionalDirectories;
 * - --permission-mode → an ACP session mode and what the driver does with what agy asks:
 *   ask in the thread (🔐 posts), allow, or deny;
 * - the PreToolUse hook (another agent nobody asked for) → the driver asks the hub about
 *   each command agy asks to run, before anything else (agy asks for every command);
 * - session-mod's per-request effort → the turn's thinking level, read from the same file.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join, resolve } from 'path'
import type { Effort, Role } from '../shared/ipc'
import type { Paths } from '../shared/paths'
import { peekJson } from '../shared/util'
import type { Reports } from '../bridge/tools'
import { codexInstructions, workerWritableRoots } from './codex'
import { sessionFiles, type SessionFiles } from './spawn'
import type { Workspace } from './workspaces'

/** Antigravity's thinking levels for the hub's efforts: its highest is "xhigh". */
export function antigravityEffort(level: Effort | undefined): string | undefined {
  return level === 'max' ? 'xhigh' : level
}

/** An ACP session mode (agy acp's). */
export type AcpMode = 'default' | 'accept-edits' | 'auto' | 'plan'
/** What the driver does with a permission request the hub's own checks let through. */
export type AskPolicy = 'ask' | 'allow' | 'deny'

/**
 * A Claude Code permission mode as an ACP mode and an ask policy. agy asks before every
 * command (and before edits outside the session's folders), so its requests are where
 * the policy applies: bypassPermissions allows them all (but still after the hub's check
 * for another agent, which --dangerously-skip-permissions would skip), dontAsk denies
 * what isn't already allowed, the rest ask in the thread.
 */
export function antigravityPermissions(permissionMode: string): { mode: AcpMode; asks: AskPolicy } {
  switch (permissionMode) {
    case 'bypassPermissions': return { mode: 'accept-edits', asks: 'allow' }
    case 'dontAsk': return { mode: 'accept-edits', asks: 'deny' }
    case 'acceptEdits': return { mode: 'accept-edits', asks: 'ask' }
    case 'plan': return { mode: 'plan', asks: 'ask' }
    case 'auto': return { mode: 'auto', asks: 'ask' }
    default: return { mode: 'default', asks: 'ask' }
  }
}

type NameValue = { name: string; value: string }
/** An MCP server as ACP's session/new wants it. */
export type AcpMcp =
  | { name: string; command: string; args: string[]; env: NameValue[] }
  | { type: 'http' | 'sse'; name: string; url: string; headers: NameValue[] }

const pairs = (v: unknown): NameValue[] =>
  v && typeof v === 'object' ? Object.entries(v).filter(([, x]) => typeof x === 'string').map(([name, value]) => ({ name, value: value as string })) : []

/** The workspace's .mcp.json servers in ACP's form; ones it can't take are left out. */
export function acpMcpServers(mcpJson: Record<string, unknown>): AcpMcp[] {
  const out: AcpMcp[] = []
  for (const [name, raw] of Object.entries(mcpJson)) {
    if (name === 'mmhub' || !raw || typeof raw !== 'object' || !/^[A-Za-z0-9_-]+$/.test(name)) continue
    const s = raw as { type?: unknown; command?: unknown; args?: unknown; env?: unknown; url?: unknown; headers?: unknown }
    if (typeof s.command === 'string') {
      const args = Array.isArray(s.args) ? s.args.filter((a): a is string => typeof a === 'string') : []
      out.push({ name, command: s.command, args, env: pairs(s.env) })
    } else if (typeof s.url === 'string') {
      out.push({ type: s.type === 'sse' ? 'sse' : 'http', name, url: s.url, headers: pairs(s.headers) })
    }
  }
  return out
}

/** What the driver needs to run one Antigravity session (written as <session>/antigravity.json, 0600). */
export type AntigravitySpec = {
  key: string
  role: Role
  agyBin: string
  cwd: string
  /** The ACP session to resume; unset: a new one. */
  resumeSession?: string
  /** A model as agy names it: its model option's value (gemini-4-neon) or a model id (gemini-4-neon-high). */
  model?: string
  /** Appended to agy's own system prompt. */
  systemPrompt: string
  mode: AcpMode
  asks: AskPolicy
  /** Folders besides cwd the session works in (--add-dir's). */
  additionalDirectories: string[]
  /** The thinking level when the hub sets none in effortFile (a router's: routerArgs'). */
  defaultEffort?: string
  mcpServers: AcpMcp[]
  effortFile: string
  /** The driver says here whether a turn runs ("busy"/"idle"), for the hub's watchdog. */
  stateFile: string
  /** Why it couldn't start, for the hub's notice (the pane is gone by then). */
  errorFile: string
}

export function antigravityFiles(f: SessionFiles): { spec: string; state: string; error: string } {
  return { spec: join(f.dir, 'antigravity.json'), state: join(f.dir, 'antigravity-state'), error: join(f.dir, 'antigravity-error') }
}

export function writeAntigravitySpec(o: {
  paths: Paths
  key: string
  role: Role
  workspace: Workspace
  cwd: string
  agyBin: string
  bunBin: string
  root: string
  prompt: string
  permissionMode: string
  reports: Reports
  direct?: boolean
  solo?: boolean
  /** A router: it reads and posts, so whatever agy asks for is denied. */
  readOnly?: boolean
  defaultEffort?: Effort
  model?: string
  resumeSession?: string
}): { files: SessionFiles; specFile: string; spec: AntigravitySpec } {
  const f = sessionFiles(o.paths, o.key)
  mkdirSync(f.dir, { recursive: true, mode: 0o700 })
  const af = antigravityFiles(f)
  const ws = peekJson<{ mcpServers?: Record<string, unknown> }>(join(o.workspace.dir, '.mcp.json'), () => ({})).mcpServers ?? {}
  // Like Claude's system prompt, the instructions are fixed when the session is made.
  if (!existsSync(f.prompt)) writeFileSync(f.prompt, codexInstructions({ prompt: o.prompt, role: o.role, reports: o.reports, direct: o.direct, solo: o.solo, workspaceDir: o.workspace.dir, cwd: o.cwd }), { mode: 0o600 })
  const repos = o.workspace.repos.map(r => resolve(r.path))
  // A router or a direct session uses the repos where they are; a worker or solo session works in its own worktrees (cwd), knowledge/, inbox/ and its repos' .git (as on Codex).
  const dirs = o.readOnly || o.direct ? repos : workerWritableRoots(o.workspace, o.cwd)
  const cwd = resolve(o.cwd)
  const spec: AntigravitySpec = {
    key: o.key,
    role: o.role,
    agyBin: o.agyBin,
    cwd: o.cwd,
    ...(o.resumeSession ? { resumeSession: o.resumeSession } : {}),
    ...(o.model ? { model: o.model } : {}),
    systemPrompt: readFileSync(f.prompt, 'utf8'),
    ...(o.readOnly ? { mode: 'default' as const, asks: 'deny' as const } : antigravityPermissions(o.permissionMode)),
    additionalDirectories: [...new Set(dirs.map(d => resolve(d)))].filter(d => d !== cwd),
    ...(o.defaultEffort ? { defaultEffort: antigravityEffort(o.defaultEffort) } : {}),
    mcpServers: [
      ...acpMcpServers(ws),
      {
        name: 'mmhub',
        command: o.bunBin,
        args: [join(o.root, 'src', 'bridge', 'server.ts')],
        env: pairs({
          MMHUB_SESSION_KEY: o.key, MMHUB_ROLE: o.role, MMHUB_STATE_DIR: o.paths.dir, MMHUB_REPORTS: o.reports, MMHUB_TOOLS_ONLY: '1',
          ...(o.direct ? { MMHUB_DIRECT: '1' } : {}),
          ...(o.solo ? { MMHUB_SOLO: '1' } : {}),
        }),
      },
    ],
    effortFile: f.effort,
    stateFile: af.state,
    errorFile: af.error,
  }
  writeFileSync(af.spec, JSON.stringify(spec, null, 2) + '\n', { mode: 0o600 })
  return { files: f, specFile: af.spec, spec }
}

/** The pane's command: the driver, with its spec. */
export function antigravityDriverArgv(o: { bunBin: string; root: string; specFile: string }): string[] {
  return [o.bunBin, join(o.root, 'src', 'antigravity', 'driver.ts'), o.specFile]
}
