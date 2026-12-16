/**
 * Workspaces: a folder under config.workspacesDir with its own CLAUDE.md,
 * knowledge/, permission settings and a list of repos. Channels bind to a
 * workspace through bindings.json ({channelId: workspaceName}, many → one).
 *
 *   <ws>/workspace.json          manifest
 *   <ws>/CLAUDE.md               workspace instructions (loaded by every session: routers run in <ws>,
 *                                workers in <ws>/.worktrees/<id>, so it is a parent-folder CLAUDE.md)
 *   <ws>/AGENTS.md               a link to CLAUDE.md: the name Codex, Antigravity (agy) and OpenCode read
 *   <ws>/knowledge/              shared notes (routers read, workers read/write)
 *   <ws>/TRIGGER.md              optional: when the bot answers without an @mention (trigger "laya"; laya.ts)
 *   <ws>/.claude/settings.json   workspace permission rules (merged into each session's --settings)
 *   <ws>/.mcp.json               optional extra MCP servers
 *   <ws>/repos/<name>            clones made by `mmhub repo add <git-url>`
 *   <ws>/.worktrees/<id>/<repo>  per-worker git worktrees (hidden → routers' Grep/Glob skip them)
 *   <ws>/inbox/                  downloaded attachments
 *
 * New workspaces are copied from <workspacesDir>/workspace-template/ (see ensureTemplate).
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs'
import { basename, dirname, isAbsolute, join, resolve } from 'path'
import { isAgent, type Agent } from '../shared/ipc'
import { expandHome } from '../shared/paths'
import { denied, logUnreadable, readable, readJson, slug, Unreadable, writeJsonAtomic } from '../shared/util'
import { hours, isThreadMode, isTrigger, type HubConfig, type IdleMinutes, type ThreadMode, type Trigger } from './config'

export type RepoRef = { name: string; path: string }

export type WorkspaceManifest = {
  name: string
  description?: string
  /** Base for worker branches (default: the repo's current HEAD). */
  baseRef?: string
  repos: RepoRef[]
  routerModel?: string
  workerModel?: string
  workerPermissionMode?: string
  /** The CLI every session here runs ("claude", "codex", "antigravity" or "opencode"). Unset: config.json `agent`. */
  agent?: Agent
  /** Its name before `agent`: still read, and dropped when the agent is set. */
  workerAgent?: Agent
  /** The model this workspace's Codex sessions use. Unset: config.json `codexModel`, else Codex's default. */
  codexModel?: string
  /** The model this workspace's Antigravity sessions use. Unset: config.json `antigravityModel`, else agy's default. */
  antigravityModel?: string
  /** The model this workspace's OpenCode sessions use (provider/model). Unset: config.json `opencodeModel`, else OpenCode's default. */
  opencodeModel?: string
  idleMinutes?: Partial<IdleMinutes>
  /** Hours a worker may go without activity before its cleanup job (else config.json's; 0 = never). */
  cleanupHours?: number
  /**
   * Providers for this workspace's sessions, in fallback order (providers.json
   * names, "default" for the hub's own login, "hub" for the hub-wide list).
   * Unset: the hub-wide list.
   */
  providers?: string[]
  /**
   * Workspaces whose sessions may send this one requests (message_workspace),
   * answered by a router of this workspace. Unset or "*": every workspace; []: none.
   */
  acceptFrom?: string[]
  /**
   * Which replies in the bot's threads reach it: "mention" (all of them), or "laya"
   * (in threads it follows, those Laya judges meant for it by TRIGGER.md). Unset: config.json `trigger`.
   */
  trigger?: Trigger
  /**
   * Who answers a thread: "router" (a router hands work to workers) or "solo" (one
   * session per thread does it all, no router). New threads only. Unset: config.json `threadMode`.
   */
  threadMode?: ThreadMode
}

export type Workspace = WorkspaceManifest & {
  dir: string
  /** Why workspace.json couldn't be read: the settings and repos here are only defaults, to act on as little as possible. */
  unreadable?: string
}

export const WORKSPACE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const REPO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** A person's own workspace (DMs, config personalWorkspaces): named from their user id, which never changes. */
export function personalName(userId: string): string {
  return `personal-${userId}`
}

/** The username of the person a personal workspace belongs to (from the description the hub gave it). */
export function personalOwner(w: Pick<WorkspaceManifest, 'name' | 'description'> | undefined): string | undefined {
  return w?.name.startsWith('personal-') ? /@([\w.-]+)/.exec(w.description ?? '')?.[1] : undefined
}

export function validName(name: string): boolean {
  return WORKSPACE_NAME_RE.test(name) && !name.includes('..') && name !== TEMPLATE_DIR
}

export function workspaceDir(cfg: HubConfig, name: string): string {
  if (!validName(name)) throw new Error(`invalid workspace name: ${name}`)
  return join(resolve(cfg.workspacesDir), name)
}

export function loadWorkspace(cfg: HubConfig, name: string): Workspace | undefined {
  if (!validName(name)) return undefined
  const dir = workspaceDir(cfg, name)
  const file = join(dir, 'workspace.json')
  if (!existsSync(file)) return undefined
  try {
    const m = readJson<WorkspaceManifest>(file, () => ({ name, repos: [] }))
    readable(file)
    return { ...m, name, repos: m.repos ?? [], dir }
  } catch (err) {
    if (!(err instanceof Unreadable)) throw err
    logUnreadable(err)
    return { name, repos: [], dir, unreadable: err.message }
  }
}

/** loadWorkspace for what depends on the manifest: throws when there is none, or it can't be read. */
function manifestOf(cfg: HubConfig, name: string): Workspace {
  const w = loadWorkspace(cfg, name)
  if (!w) throw new Error(`no workspace named ${name}`)
  if (w.unreadable) throw new Error(w.unreadable)
  return w
}

/** The workspaces on disk. Throws Unreadable when their folder can't be read. */
export function listWorkspaces(cfg: HubConfig): Workspace[] {
  const root = resolve(cfg.workspacesDir)
  if (!existsSync(root)) return []
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch (err) {
    throw new Unreadable(root, denied(err))
  }
  readable(root)
  return entries
    .filter(d => d.isDirectory() && !d.name.startsWith('.'))
    .map(d => loadWorkspace(cfg, d.name))
    .filter((w): w is Workspace => !!w)
    .sort((a, b) => a.name.localeCompare(b.name))
}

function saveManifest(w: Workspace): void {
  const { dir, unreadable, ...m } = w
  if (unreadable) throw new Error(unreadable) // what is in the file isn't known: don't write over it
  writeJsonAtomic(join(dir, 'workspace.json'), m, 0o644)
}

// ---------------------------------------------------------------- template

/**
 * <workspacesDir>/workspace-template/ — copied into every new workspace, so
 * its CLAUDE.md, knowledge/, .claude/settings.json, .mcp.json and other files
 * are reused. {{name}} and {{description}} are filled in. Its workspace.json
 * gives default manifest settings (models, idle minutes, baseRef…).
 */
export const TEMPLATE_DIR = 'workspace-template'

/** Template files that describe the template itself (not copied). */
const TEMPLATE_ONLY = new Set(['_TEMPLATE.md', 'workspace.json'])
/** Never copied from the template (top level): per-workspace runtime folders. */
const TEMPLATE_SKIP_TOP = new Set(['repos', '.worktrees', 'inbox'])
/** Never copied at any depth. */
const TEMPLATE_SKIP_ANY = new Set(['.git', '.DS_Store'])

const CLAUDE_MD = `# Workspace: {{name}}

{{description}}

## How sessions work here

- Messages come from Mattermost threads. Each thread has a **router** (read-only) that answers
  questions and hands work to **workers**. Workers do the changes, each in its own git worktree.
- The repo map (names → paths) and your worktree paths are given to you when the session starts.
- \`knowledge/\` holds this workspace's shared notes. Read \`knowledge/README.md\` first.
  Workers: record durable facts there (decisions, how-tos, gotchas) — not task chatter.

## Conventions

- (Add coding conventions, branch/PR rules, test commands, people to ask…)
`

const KNOWLEDGE_README = `# {{name}} — knowledge

Shared, durable notes for every session in this workspace. One topic per file, short and dated.
Index the files here:

- (none yet)
`

const TEMPLATE_README = `# workspace-template

Everything in this folder is copied into each **new** workspace created under this
folder (\`mmhub ws create\`, \`/mattermost-hub:workspace create\`, or "create <name>" in
Mattermost). Existing workspaces are not changed.

- Edit \`CLAUDE.md\`, \`knowledge/\`, \`.claude/settings.json\` (permission rules),
  \`.mcp.json\` (extra MCP servers) — or add any other files and folders.
- \`{{name}}\` and \`{{description}}\` in text files are replaced with the new workspace's
  name and description.
- Add a \`ROUTER.md\` to give new workspaces the bot's personality (who it is, how it
  sounds, like Hermes Agent's SOUL.md): it opens the prompt of their routers and solo
  thread sessions. Without one they use config.json \`routerPersona\`, else none.
- Add a \`TRIGGER.md\` to give new workspaces starter rules for when the bot answers
  without an @mention (used when their trigger is "laya").
- \`AGENTS.md\` is a link to \`CLAUDE.md\` (the name Codex, Antigravity and OpenCode read): each new
  workspace gets its own link to its own \`CLAUDE.md\`.
- \`workspace.json\` here holds default settings for new workspaces, e.g.
  \`{"workerModel": "opus", "idleMinutes": {"router": 10, "worker": 60}, "baseRef": "origin/main"}\`.
  Its \`name\`, \`description\` and \`repos\` are ignored.
- Not copied: this file, \`workspace.json\`, \`repos/\`, \`.worktrees/\`, \`inbox/\`, \`.git\`.
`

const DEFAULT_SETTINGS = JSON.stringify({ permissions: { allow: [], deny: [] } }, null, 2) + '\n'
const DEFAULT_MCP = JSON.stringify({ mcpServers: {} }, null, 2) + '\n'
const DEFAULT_GITIGNORE = '.worktrees/\ninbox/\nrepos/\n'

export function templateDir(cfg: HubConfig): string {
  return join(resolve(cfg.workspacesDir), TEMPLATE_DIR)
}

function putIfMissing(file: string, text: string): void {
  if (existsSync(file)) return
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

/**
 * AGENTS.md as a link to the folder's CLAUDE.md: the file Codex, Antigravity (agy) and OpenCode read,
 * always the same text. Not when an AGENTS.md (or a link by that name) is there already.
 */
export function linkAgentsMd(dir: string): void {
  try {
    lstatSync(join(dir, 'AGENTS.md'))
    return
  } catch {}
  if (!existsSync(join(dir, 'CLAUDE.md'))) return
  try {
    symlinkSync('CLAUDE.md', join(dir, 'AGENTS.md'))
  } catch {}
}

/**
 * Create the template folder with the default files the first time the
 * workspaces folder is used. Once it exists it is the user's: edits and
 * deletions stick. Returns its path.
 */
export function ensureTemplate(cfg: HubConfig): string {
  const dir = templateDir(cfg)
  if (existsSync(dir)) return dir
  mkdirSync(join(dir, 'knowledge'), { recursive: true })
  putIfMissing(join(dir, '_TEMPLATE.md'), TEMPLATE_README)
  putIfMissing(join(dir, 'CLAUDE.md'), CLAUDE_MD)
  linkAgentsMd(dir)
  putIfMissing(join(dir, 'knowledge', 'README.md'), KNOWLEDGE_README)
  putIfMissing(join(dir, '.claude', 'settings.json'), DEFAULT_SETTINGS)
  putIfMissing(join(dir, '.mcp.json'), DEFAULT_MCP)
  putIfMissing(join(dir, '.gitignore'), DEFAULT_GITIGNORE)
  putIfMissing(join(dir, 'workspace.json'), '{}\n')
  return dir
}

function fill(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{(\w+)\}\}/g, (m, k: string) => vars[k] ?? m)
}

/** Copy src → dst recursively without overwriting; fill {{vars}} in text files. */
function copyTemplateTree(src: string, dst: string, vars: Record<string, string>, top = true): void {
  for (const e of readdirSync(src, { withFileTypes: true })) {
    if (TEMPLATE_SKIP_ANY.has(e.name)) continue
    if (top && (TEMPLATE_ONLY.has(e.name) || TEMPLATE_SKIP_TOP.has(e.name))) continue
    const from = join(src, e.name)
    const to = join(dst, e.name)
    if (e.isDirectory()) {
      mkdirSync(to, { recursive: true })
      copyTemplateTree(from, to, vars, false)
    } else if (e.isFile() && !existsSync(to)) {
      const buf = readFileSync(from)
      const isText = buf.length < 1024 * 1024 && !buf.subarray(0, 8192).includes(0)
      writeFileSync(to, isText ? fill(buf.toString('utf8'), vars) : buf, { mode: statSync(from).mode })
    }
  }
}

/** Manifest defaults from the template's workspace.json (identity fields ignored). */
function templateDefaults(tpl: string): Partial<WorkspaceManifest> {
  const raw = readJson<Partial<WorkspaceManifest>>(join(tpl, 'workspace.json'), () => ({}))
  const { name: _n, description: _d, repos: _r, ...rest } = raw && typeof raw === 'object' ? raw : {}
  return rest
}

/** Create a workspace from <workspacesDir>/workspace-template. Idempotent for existing files. */
export function createWorkspace(cfg: HubConfig, name: string, description?: string): Workspace {
  const dir = workspaceDir(cfg, name)
  const tpl = ensureTemplate(cfg)
  for (const d of [dir, join(dir, 'knowledge'), join(dir, '.claude'), join(dir, 'repos'), join(dir, '.worktrees'), join(dir, 'inbox')]) {
    mkdirSync(d, { recursive: true })
  }
  const vars = { name, description: description ?? 'Describe what this workspace is for: the product, the team, the goals.' }
  copyTemplateTree(tpl, dir, vars)
  // Anything the template lacks (deleted on purpose or not) still gets a default.
  putIfMissing(join(dir, 'CLAUDE.md'), fill(CLAUDE_MD, vars))
  // The template's own AGENTS.md link isn't copied (a link to its CLAUDE.md): each workspace links to its own.
  linkAgentsMd(dir)
  putIfMissing(join(dir, 'knowledge', 'README.md'), fill(KNOWLEDGE_README, vars))
  putIfMissing(join(dir, '.claude', 'settings.json'), DEFAULT_SETTINGS)
  putIfMissing(join(dir, '.gitignore'), DEFAULT_GITIGNORE)
  const existing = loadWorkspace(cfg, name)
  const w: Workspace = existing ?? { ...templateDefaults(tpl), name, ...(description ? { description } : {}), repos: [], dir }
  if (!existing) saveManifest(w)
  return w
}

async function run(argv: string[], o: { cwd?: string; env?: Record<string, string | undefined>; timeoutMs?: number } = {}): Promise<{ code: number; out: string }> {
  const p = Bun.spawn(argv, { cwd: o.cwd, env: o.env, stdout: 'pipe', stderr: 'pipe', stdin: 'ignore' })
  let timedOut = false
  const timer = o.timeoutMs ? setTimeout(() => ((timedOut = true), p.kill()), o.timeoutMs) : undefined
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  if (timer) clearTimeout(timer)
  const text = (out + err).trim()
  return timedOut ? { code: -1, out: `timed out after ${Math.round(o.timeoutMs! / 60_000)} min${text ? `: ${text}` : ''}` } : { code, out: text }
}

export function looksLikeUrl(s: string): boolean {
  return /^(https?:\/\/|git@|ssh:\/\/)/.test(s)
}

/** A URL without the user and password it may carry (for logs and messages). */
export function redactUrl(s: string): string {
  return s.replace(/(\/\/)[^/@\s]+@/g, '$1…@')
}

/** The folder a repo source names (undefined: a git URL). */
export function localRepoPath(source: string): string | undefined {
  return looksLikeUrl(source) ? undefined : resolve(expandHome(source))
}

/** git that never waits for a person: no password prompts, ssh in batch mode unless ssh is set up otherwise. */
async function unattendedEnv(git: string): Promise<Record<string, string | undefined>> {
  const env: Record<string, string | undefined> = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  if (!env.GIT_SSH_COMMAND && !env.GIT_SSH) {
    const c = await run([git, 'config', '--get', 'core.sshCommand'])
    if (c.code !== 0 || !c.out) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes'
  }
  return env
}

/**
 * Add a local folder, or clone a git URL into <ws>/repos/<name>. `unattended`: for
 * the hub (no one to answer git's prompts), with a time limit on the clone.
 */
export async function addRepo(cfg: HubConfig, wsName: string, source: string, name?: string, o: { unattended?: boolean; timeoutMs?: number } = {}): Promise<RepoRef> {
  const w = manifestOf(cfg, wsName)
  const taken = (ws: Workspace, repo: RepoRef) => {
    if (ws.repos.some(r => r.name === repo.name)) throw new Error(`workspace ${wsName} already has a repo named ${repo.name}`)
    const same = ws.repos.find(r => resolve(r.path) === resolve(repo.path))
    if (same) throw new Error(`workspace ${wsName} already has ${repo.path}, as repo ${same.name}`)
  }
  let repo: RepoRef
  const local = localRepoPath(source)
  if (!local) {
    const n = name ?? basename(source.replace(/\/+$/, '')).replace(/\.git$/, '')
    if (!REPO_NAME_RE.test(n)) throw new Error(`invalid repo name: ${n}`)
    const dest = join(w.dir, 'repos', n)
    taken(w, { name: n, path: dest })
    if (existsSync(dest)) throw new Error(`${dest} already exists`)
    const git = cfg.gitBin ?? 'git'
    const r = await run([git, 'clone', source, dest], o.unattended ? { env: await unattendedEnv(git), timeoutMs: o.timeoutMs } : {})
    if (r.code !== 0) {
      // Nothing was there before: a clone cut off leaves only its own leftovers.
      rmSync(dest, { recursive: true, force: true })
      throw new Error(`git clone failed: ${redactUrl(r.out)}`)
    }
    repo = { name: n, path: dest }
  } else {
    const p = local
    if (!isAbsolute(p) || !existsSync(p) || !statSync(p).isDirectory()) throw new Error(`not a folder: ${p}`)
    const n = name ?? slug(basename(p), 64)
    if (!REPO_NAME_RE.test(n)) throw new Error(`invalid repo name: ${n}`)
    repo = { name: n, path: p }
  }
  // The manifest as it is now: a clone takes a while, and something else may have changed it meanwhile.
  const now = manifestOf(cfg, wsName)
  taken(now, repo)
  now.repos.push(repo)
  saveManifest(now)
  return repo
}

/** A folder added as a repo outside the workspace folder (routers and workers need --add-dir for it). */
export function isExternal(w: Workspace, path: string): boolean {
  return !(resolve(path) + '/').startsWith(resolve(w.dir) + '/')
}

/** Set what makes the bot take posts in a workspace's channels; undefined goes back to config.json's. */
export function setWorkspaceTrigger(cfg: HubConfig, wsName: string, trigger: Trigger | undefined): Workspace {
  const w = manifestOf(cfg, wsName)
  if (trigger) w.trigger = trigger
  else delete w.trigger
  saveManifest(w)
  return w
}

/** Set who answers a workspace's new threads (router or solo); undefined goes back to config.json's. */
export function setWorkspaceThreadMode(cfg: HubConfig, wsName: string, mode: ThreadMode | undefined): Workspace {
  const w = manifestOf(cfg, wsName)
  if (mode) w.threadMode = mode
  else delete w.threadMode
  saveManifest(w)
  return w
}

/**
 * Set the CLI a workspace's sessions run; undefined goes back to config.json's. `model`
 * (null: back to config.json's) is the model of `modelOf`'s CLI (default: `agent`'s),
 * Codex's, Antigravity's or OpenCode's: Claude Code's are routerModel and workerModel.
 */
export function setWorkspaceAgent(cfg: HubConfig, wsName: string, agent: Agent | undefined, model?: string | null, modelOf: Agent | undefined = agent): Workspace {
  const w = manifestOf(cfg, wsName)
  delete w.workerAgent
  if (agent) w.agent = agent
  else delete w.agent
  const field = modelOf === 'codex' ? 'codexModel' : modelOf === 'antigravity' ? 'antigravityModel' : modelOf === 'opencode' ? 'opencodeModel' : undefined
  if (field && model) w[field] = model
  else if (field && model === null) delete w[field]
  saveManifest(w)
  return w
}

/** Set a workspace's provider chain; an empty list goes back to the hub-wide one. */
export function setWorkspaceProviders(cfg: HubConfig, wsName: string, providers: string[]): Workspace {
  const w = manifestOf(cfg, wsName)
  if (providers.length) w.providers = providers
  else delete w.providers
  saveManifest(w)
  return w
}

export function removeRepo(cfg: HubConfig, wsName: string, name: string): boolean {
  const w = manifestOf(cfg, wsName)
  const before = w.repos.length
  w.repos = w.repos.filter(r => r.name !== name)
  if (w.repos.length === before) return false
  saveManifest(w)
  return true
}

/** Repo folders outside the workspace folder (routers need --add-dir for these). */
export function externalRepoPaths(w: Workspace): string[] {
  return w.repos.map(r => resolve(r.path)).filter(p => isExternal(w, p))
}

// ---------------------------------------------------------------- worktrees

export function workerDir(w: Workspace, workerKey: string): string {
  return join(w.dir, '.worktrees', workerKey)
}

export type Worktree = { path: string; branch?: string; shared?: boolean }

async function isGitRepo(git: string, path: string): Promise<boolean> {
  return (await run([git, '-C', path, 'rev-parse', '--is-inside-work-tree'])).out === 'true'
}

/**
 * <ws>/.worktrees/<workerKey>/<repo> on branch mm/<workerKey>, from baseRef or HEAD.
 * Reuses an existing worktree or branch. Non-git folders are shared in place.
 */
export async function prepareWorktree(cfg: HubConfig, w: Workspace, workerKey: string, repoName: string): Promise<Worktree> {
  if (w.unreadable) throw new Error(w.unreadable)
  const repo = w.repos.find(r => r.name === repoName)
  if (!repo) throw new Error(`workspace ${w.name} has no repo named ${repoName} (repos: ${w.repos.map(r => r.name).join(', ') || 'none'})`)
  const git = cfg.gitBin ?? 'git'
  if (!(await isGitRepo(git, repo.path))) return { path: repo.path, shared: true }
  const path = join(workerDir(w, workerKey), repo.name)
  const branch = `mm/${workerKey}`
  if (existsSync(join(path, '.git'))) return { path, branch }
  mkdirSync(workerDir(w, workerKey), { recursive: true })
  const hasBranch = (await run([git, '-C', repo.path, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])).code === 0
  const args = hasBranch
    ? [git, '-C', repo.path, 'worktree', 'add', path, branch]
    : [git, '-C', repo.path, 'worktree', 'add', '-b', branch, path, w.baseRef ?? 'HEAD']
  const r = await run(args)
  if (r.code !== 0) throw new Error(`git worktree add failed: ${r.out}`)
  return { path, branch }
}

/** Remove a worker's clean worktrees. Returns the paths kept because they have changes. */
export async function removeWorktrees(cfg: HubConfig, w: Workspace, trees: Record<string, Worktree>): Promise<string[]> {
  const git = cfg.gitBin ?? 'git'
  const kept: string[] = []
  for (const [name, t] of Object.entries(trees)) {
    if (t.shared) continue
    const repo = w.repos.find(r => r.name === name)
    if (!repo || !existsSync(t.path)) continue
    const dirty = (await run([git, '-C', t.path, 'status', '--porcelain'])).out
    if (dirty) {
      kept.push(t.path)
      continue
    }
    const r = await run([git, '-C', repo.path, 'worktree', 'remove', t.path])
    if (r.code !== 0) kept.push(t.path)
  }
  return kept
}

// ---------------------------------------------------------------- bindings

export function loadBindings(file: string): Record<string, string> {
  return readJson<Record<string, string>>(file, () => ({}))
}

export function bindChannel(file: string, channelId: string, workspace: string): void {
  const b = loadBindings(file)
  b[channelId] = workspace
  writeJsonAtomic(file, b)
}

export function unbindChannel(file: string, channelId: string): boolean {
  const b = loadBindings(file)
  if (!(channelId in b)) return false
  delete b[channelId]
  writeJsonAtomic(file, b)
  return true
}

export function channelsOf(bindings: Record<string, string>, workspace: string): string[] {
  return Object.entries(bindings).filter(([, w]) => w === workspace).map(([c]) => c)
}

/** Effective per-role settings for a workspace. */
export function effective(cfg: HubConfig, w: Workspace) {
  return {
    routerModel: w.routerModel ?? cfg.routerModel,
    workerModel: w.workerModel ?? cfg.workerModel,
    workerPermissionMode: w.workerPermissionMode ?? cfg.workerPermissionMode,
    agent: (isAgent(w.agent) ? w.agent : isAgent(w.workerAgent) ? w.workerAgent : cfg.agent) as Agent,
    codexModel: (typeof w.codexModel === 'string' && w.codexModel.trim()) || cfg.codexModel,
    antigravityModel: (typeof w.antigravityModel === 'string' && w.antigravityModel.trim()) || cfg.antigravityModel,
    opencodeModel: (typeof w.opencodeModel === 'string' && w.opencodeModel.trim()) || cfg.opencodeModel,
    idleMinutes: { ...cfg.idleMinutes, ...(w.idleMinutes ?? {}) } as IdleMinutes,
    cleanupHours: hours(w.cleanupHours) ?? cfg.cleanupHours,
    trigger: (isTrigger(w.trigger) ? w.trigger : cfg.trigger) as Trigger,
    threadMode: (isThreadMode(w.threadMode) ? w.threadMode : cfg.threadMode) as ThreadMode,
  }
}
