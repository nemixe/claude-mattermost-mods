/**
 * OpenCode sessions: the launch spec the hub writes for a session that runs OpenCode
 * (`opencode`), read by its driver (src/opencode/driver.ts), which runs `opencode acp` (the
 * Agent Client Protocol server) in the session's tmux pane. `opencode acp` runs a private
 * `opencode serve` of its own, which reads the spec's config from OPENCODE_CONFIG_CONTENT.
 * Pure apart from writing the spec file — the mapping is unit-tested.
 *
 * What Claude Code gets from flags and hooks, OpenCode gets here:
 * - the system prompt → the mmhub MCP server's instructions (the bridge reads the session's
 *   prompt file, MMHUB_INSTRUCTIONS_FILE), which OpenCode adds to its own: ACP has no other
 *   way in, and config.json's `instructions` aren't loaded. The workspace's CLAUDE.md is in
 *   it unless OpenCode reads it itself: it reads every AGENTS.md from its folder up to the
 *   home folder (the workspace's is a link to CLAUDE.md), opencodeReadsAgentsMd;
 * - --mcp-config → the session's mcpServers: the workspace's .mcp.json servers (stdio and
 *   http; OpenCode takes no SSE ones) and mmhub, whose bridge runs tools-only;
 * - --add-dir → the session's additionalDirectories;
 * - --permission-mode → permission rules in the config, an OpenCode agent (build or plan),
 *   and what the driver does with what OpenCode asks: OpenCode asks before every shell
 *   command, so each goes through the hub's check for another agent nobody asked for, then
 *   the policy: ask in the thread (🔐 posts), allow, or deny;
 * - session-mod's per-request effort → the turn's effort, the nearest the model offers.
 */

import { existsSync, mkdirSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { join, resolve, sep } from 'path'
import type { Effort, Role } from '../shared/ipc'
import type { Paths } from '../shared/paths'
import { peekJson } from '../shared/util'
import type { Reports } from '../bridge/tools'
import { acpMcpServers, type AcpMcp, type AskPolicy } from './antigravity'
import { codexInstructions, workerWritableRoots } from './codex'
import { sessionFiles, type SessionFiles } from './spawn'
import type { Workspace } from './workspaces'

/** OpenCode's effort levels a hub effort can map to, lowest first (a model offers some of them, often with "default"). */
const EFFORT_LADDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * The effort option to set for a hub effort, of those the model offers: the same level, else
 * the highest it has below it, else its "default". Undefined: leave the model's as it is.
 */
export function opencodeEffort(level: Effort | undefined, offered: string[]): string | undefined {
  if (!level || !offered.length) return undefined
  if (offered.includes(level)) return level
  const want = EFFORT_LADDER.indexOf(level)
  const below = EFFORT_LADDER.filter((l, i) => i < want && offered.includes(l)).at(-1)
  return below ?? (offered.includes('default') ? 'default' : undefined)
}

/** A permission rule's action (OpenCode's config `permission`). */
export type PermissionAction = 'ask' | 'allow' | 'deny'
/** An OpenCode primary agent: build does the work, plan only reads and plans. */
export type OpencodeMode = 'build' | 'plan'

/**
 * A Claude Code permission mode as OpenCode's permission rules, its agent, and what the
 * driver does with what it asks. Every session asks before each shell command (so the
 * hub's other-agents check sees it) and has no `question` tool (nobody reads its terminal).
 * Edits ask only in `default`; plan's agent makes none. bypassPermissions then allows what
 * is asked, dontAsk denies it, the rest ask in the thread.
 */
export function opencodePermissions(permissionMode: string): { mode: OpencodeMode; asks: AskPolicy; permission: Record<string, PermissionAction> } {
  const base = { question: 'deny', shell: 'ask' } as const
  switch (permissionMode) {
    case 'bypassPermissions': return { mode: 'build', asks: 'allow', permission: { ...base, edit: 'allow' } }
    case 'dontAsk': return { mode: 'build', asks: 'deny', permission: { ...base, edit: 'allow' } }
    case 'plan': return { mode: 'plan', asks: 'ask', permission: { ...base } }
    case 'default': return { mode: 'build', asks: 'ask', permission: { ...base, edit: 'ask' } }
    default: return { mode: 'build', asks: 'ask', permission: { ...base, edit: 'allow' } } // acceptEdits, auto
  }
}

/** A router's: it reads and posts, so no commands, no edits, and whatever else OpenCode asks is denied. */
export const ROUTER_PERMISSIONS = { mode: 'build' as const, asks: 'deny' as const, permission: { question: 'deny', shell: 'deny', edit: 'deny' } as Record<string, PermissionAction> }

/**
 * Whether OpenCode loads the workspace's CLAUDE.md itself, through its AGENTS.md link: it
 * reads the AGENTS.md of every folder from its own up to the home folder (when it works
 * inside it; else of its own folder only). So a session in the workspace folder does, and
 * so does a worker in .worktrees/<id> when the workspace is inside the home folder.
 */
export function opencodeReadsAgentsMd(workspaceDir: string, cwd: string, home = homedir()): boolean {
  const ws = resolve(workspaceDir), c = resolve(cwd), h = resolve(home)
  if (!existsSync(join(ws, 'AGENTS.md'))) return false
  const under = (dir: string, p: string) => p.startsWith(dir.endsWith(sep) ? dir : dir + sep)
  return c === ws || (under(ws, c) && under(h, ws))
}

/** What the driver needs to run one OpenCode session (written as <session>/opencode.json, 0600). */
export type OpencodeSpec = {
  key: string
  role: Role
  opencodeBin: string
  cwd: string
  /** The ACP session to resume; unset: a new one. */
  resumeSession?: string
  /** A model as OpenCode names it, provider/model (`opencode models`); a bare model name is matched to one. */
  model?: string
  mode: OpencodeMode
  asks: AskPolicy
  /** OpenCode config for this session (OPENCODE_CONFIG_CONTENT): its permission rules. */
  config: { permission: Record<string, PermissionAction> }
  /** Folders besides cwd the session works in (--add-dir's). */
  additionalDirectories: string[]
  /** The effort when the hub sets none in effortFile (a router's: routerArgs'). */
  defaultEffort?: Effort
  mcpServers: AcpMcp[]
  effortFile: string
  /** The driver says here whether a turn runs ("busy"/"idle"), for the hub's watchdog. */
  stateFile: string
  /** Why it couldn't start, for the hub's notice (the pane is gone by then). */
  errorFile: string
}

export function opencodeFiles(f: SessionFiles): { spec: string; state: string; error: string } {
  return { spec: join(f.dir, 'opencode.json'), state: join(f.dir, 'opencode-state'), error: join(f.dir, 'opencode-error') }
}

export function writeOpencodeSpec(o: {
  paths: Paths
  key: string
  role: Role
  workspace: Workspace
  cwd: string
  opencodeBin: string
  bunBin: string
  root: string
  prompt: string
  permissionMode: string
  reports: Reports
  direct?: boolean
  solo?: boolean
  /** A router: it reads and posts (ROUTER_PERMISSIONS). */
  readOnly?: boolean
  defaultEffort?: Effort
  model?: string
  resumeSession?: string
  /** The home folder OpenCode reads AGENTS.md files up to (tests). */
  home?: string
}): { files: SessionFiles; specFile: string; spec: OpencodeSpec } {
  const f = sessionFiles(o.paths, o.key)
  mkdirSync(f.dir, { recursive: true, mode: 0o700 })
  const of = opencodeFiles(f)
  const ws = peekJson<{ mcpServers?: Record<string, unknown> }>(join(o.workspace.dir, '.mcp.json'), () => ({})).mcpServers ?? {}
  // Like Claude's system prompt, the instructions are fixed when the session is made.
  if (!existsSync(f.prompt)) {
    const readsClaudeMd = opencodeReadsAgentsMd(o.workspace.dir, o.cwd, o.home)
    writeFileSync(f.prompt, codexInstructions({ prompt: o.prompt, role: o.role, reports: o.reports, direct: o.direct, solo: o.solo, workspaceDir: o.workspace.dir, readsClaudeMd }), { mode: 0o600 })
  }
  const repos = o.workspace.repos.map(r => resolve(r.path))
  // A router or a direct session uses the repos where they are; a worker or solo session works in its own worktrees (cwd), knowledge/, inbox/ and its repos' .git (as on Codex).
  const dirs = o.readOnly || o.direct ? repos : workerWritableRoots(o.workspace, o.cwd)
  const cwd = resolve(o.cwd)
  const perms = o.readOnly ? ROUTER_PERMISSIONS : opencodePermissions(o.permissionMode)
  const spec: OpencodeSpec = {
    key: o.key,
    role: o.role,
    opencodeBin: o.opencodeBin,
    cwd: o.cwd,
    ...(o.resumeSession ? { resumeSession: o.resumeSession } : {}),
    ...(o.model ? { model: o.model } : {}),
    mode: perms.mode,
    asks: perms.asks,
    config: { permission: perms.permission },
    additionalDirectories: [...new Set(dirs.map(d => resolve(d)))].filter(d => d !== cwd),
    ...(o.defaultEffort ? { defaultEffort: o.defaultEffort } : {}),
    mcpServers: [
      // OpenCode takes stdio and http servers, not SSE ones.
      ...acpMcpServers(ws).filter(s => !('type' in s) || s.type === 'http'),
      {
        name: 'mmhub',
        command: o.bunBin,
        args: [join(o.root, 'src', 'bridge', 'server.ts')],
        env: Object.entries({
          MMHUB_SESSION_KEY: o.key, MMHUB_ROLE: o.role, MMHUB_STATE_DIR: o.paths.dir, MMHUB_REPORTS: o.reports, MMHUB_TOOLS_ONLY: '1',
          // The session's whole prompt, as the server's instructions: OpenCode's way in for it.
          MMHUB_INSTRUCTIONS_FILE: f.prompt,
          ...(o.direct ? { MMHUB_DIRECT: '1' } : {}),
          ...(o.solo ? { MMHUB_SOLO: '1' } : {}),
        }).map(([name, value]) => ({ name, value })),
      },
    ],
    effortFile: f.effort,
    stateFile: of.state,
    errorFile: of.error,
  }
  writeFileSync(of.spec, JSON.stringify(spec, null, 2) + '\n', { mode: 0o600 })
  return { files: f, specFile: of.spec, spec }
}

/** The pane's command: the driver, with its spec. */
export function opencodeDriverArgv(o: { bunBin: string; root: string; specFile: string }): string[] {
  return [o.bunBin, join(o.root, 'src', 'opencode', 'driver.ts'), o.specFile]
}
