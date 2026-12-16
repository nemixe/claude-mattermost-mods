#!/usr/bin/env bun
/**
 * End-to-end run on OpenCode: the real hub (started with `mmhub start --no-agent`),
 * real `opencode acp` sessions on a private tmux socket, and an in-memory Mattermost
 * (scripts/fake-mattermost.ts) where a scripted owner posts and answers 🔐 prompts.
 * Needs the `opencode` CLI, signed in (`opencode auth login`).
 *
 *   bun scripts/e2e-opencode.ts                                                  # OpenCode's default model
 *   E2E_OPENCODE_MODEL=opencode-go/deepseek-v4.1-flash bun scripts/e2e-opencode.ts
 *
 * Covers: a router's answer on OpenCode (no commands, no edits), delegation to a worker
 * (a commit on its branch, 🔐 prompts, its report relayed by the router), the router
 * unable to write, stop → resume of the same OpenCode session with its memory, and each
 * answer posted once (a message that arrives mid-turn goes in when the turn ends).
 *
 * Everything lives in .spike/oc-e2e-<ts>/ (gitignored). Costs a few turns of the model.
 */

import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join, resolve } from 'path'
import { startFakeMattermost, type FakePost } from './fake-mattermost'

const ROOT = resolve(import.meta.dir, '..')
/** The model, as OpenCode names it (`opencode models`); unset: OpenCode's default. */
const MODEL = process.env.E2E_OPENCODE_MODEL || undefined
const DIR = join(ROOT, '.spike', `oc-e2e-${Date.now()}`)
const STATE = join(DIR, 'state')
const WSROOT = join(DIR, 'workspaces')
const APP = join(DIR, 'app')
const SOCKET = 'mmhub-e2e-oc'
const BUN = process.execPath
const env: Record<string, string | undefined> = { ...process.env, MMHUB_STATE_DIR: STATE }
for (const k of Object.keys(env)) if (k.startsWith('CLAUDE_CODE_') || k === 'CLAUDECODE') delete env[k]

const OWNER = { id: 'uowner000000000000000000aa', username: 'alice' }
const BOT = { id: 'ubot00000000000000000000aa', username: 'claude', is_bot: true }
const C_A = 'chana00000000000000000000a'
const TOKEN = 'e2e-token'

const results: [boolean, string][] = []
const check = (ok: boolean, what: string) => {
  results.push([ok, what])
  console.log(`${ok ? '✓' : '✗'} ${what}`)
  return ok
}
async function sh(cmd: string[], cwd = ROOT): Promise<{ code: number; out: string }> {
  const p = Bun.spawn(cmd, { cwd, env, stdout: 'pipe', stderr: 'pipe' })
  const [o, e, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { code, out: (o + e).trim() }
}
const mmhub = (...a: string[]) => sh([BUN, join(ROOT, 'bin', 'mmhub'), ...a])
const tmuxLs = async () => (await sh(['tmux', '-L', SOCKET, 'list-sessions', '-F', '#{session_name}'])).out.split('\n').filter(s => s.startsWith('mm'))
async function waitFor<T>(what: string, fn: () => T | undefined | false | Promise<T | undefined | false>, ms: number): Promise<T | undefined> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await Bun.sleep(1000)
  }
  console.log(`  … timed out waiting for ${what}`)
  return undefined
}
const db = () => new Database(join(STATE, 'hub.db'), { readonly: true })
const row = (key: string) => db().query('SELECT session_id, agent, model, status FROM sessions WHERE key = ?').get(key) as { session_id: string; agent: string; model: string; status: string } | null
const workerFor = (threadId: string) => (db().query('SELECT worker_key FROM tasks WHERE thread_id = ? ORDER BY id DESC LIMIT 1').get(threadId) as { worker_key: string } | null)?.worker_key
const reportsTo = (routerKey: string, after = 0) =>
  db().query("SELECT content FROM inbox WHERE session_key = ? AND meta LIKE '%worker_report%' AND created_at > ? ORDER BY id").all(routerKey, after) as { content: string }[]
const pane = async (key: string) => (await sh(['tmux', '-L', SOCKET, 'capture-pane', '-p', '-S', '-200', '-t', `mm${key}`])).out

// ---------------------------------------------------------------- setup

mkdirSync(STATE, { recursive: true, mode: 0o700 })
mkdirSync(APP, { recursive: true })
await sh(['git', 'init', '-q', '-b', 'main'], APP)
await sh(['git', 'config', 'user.name', 'e2e'], APP)
await sh(['git', 'config', 'user.email', 'e2e@example.invalid'], APP)
writeFileSync(join(APP, 'README.md'), '# app\n\nA tiny test repo.\n')
await sh(['git', 'add', '.'], APP)
await sh(['git', 'commit', '-qm', 'init'], APP)

const mm = startFakeMattermost({ token: TOKEN, bot: BOT, users: [OWNER], channels: [{ id: C_A, type: 'O', name: 'alpha', display_name: 'Alpha', team_id: 't' }] })
writeFileSync(join(STATE, '.env'), `MATTERMOST_URL=${mm.url}\nMATTERMOST_BOT_TOKEN=${TOKEN}\n`, { mode: 0o600 })
writeFileSync(join(STATE, 'access.json'), JSON.stringify({ dmPolicy: 'allowlist', allowFrom: [OWNER.id], channels: {}, pending: {} }))
writeFileSync(join(STATE, 'config.json'), JSON.stringify({ workspacesDir: WSROOT, tmuxSocket: SOCKET, routerArgs: ['--effort', 'low'], workerArgs: ['--effort', 'low'] }, null, 2))

check((await mmhub('ws', 'create', 'demo', 'OpenCode e2e workspace')).code === 0, 'mmhub ws create demo')
check((await mmhub('repo', 'add', 'demo', APP, '--name', 'app')).code === 0, 'mmhub repo add demo app')
await mmhub('ws', 'bind', 'demo', C_A)
const agentSet = await mmhub('ws', 'agent', 'demo', 'opencode', ...(MODEL ? ['--model', MODEL] : []))
check(agentSet.code === 0, `mmhub ws agent demo opencode${MODEL ? ` --model ${MODEL}` : ''} → ${agentSet.out.split('\n')[0]}`)

const answered = new Set<string>()
const prompts: string[] = []
const answerer = setInterval(() => {
  for (const p of mm.posts()) {
    if (p.user_id !== BOT.id || !p.message.startsWith('🔐') || answered.has(p.id)) continue
    const code = /`yes ([a-km-z]{5})`/.exec(p.message)?.[1]
    if (!code) continue
    answered.add(p.id)
    prompts.push(p.message)
    console.log(`  (owner answers prompt ${code}: ${p.message.replace(/\n/g, ' ⏎ ').slice(0, 140)})`)
    if (prompts.length === 1) mm.react(OWNER.id, p.id, 'white_check_mark')
    else mm.post(OWNER.id, p.channel_id, `yes ${code}`, p.root_id)
  }
}, 1000)
const botPostsIn = (root: string, prefix: string, after = 0): FakePost[] =>
  mm.thread(root).filter(p => p.user_id === BOT.id && String(p.props.mmhub_session ?? '').startsWith(prefix) && p.create_at > after)

let ok = true
let routerA = '', workerKey = ''
try {
  const started = await mmhub('start', '--no-agent', '--json')
  if (!check(started.code === 0, `mmhub start → ${started.out}`)) throw new Error('hub did not start')

  // ---------------------------------------------------------------- A1: router answers
  const rootA = mm.post(OWNER.id, C_A, '@claude Which repos does this workspace have? Reply with only their names.')
  const a1 = await waitFor('router reply', () => botPostsIn(rootA.id, 'r-')[0], 240_000)
  check(!!a1, `router replied: ${JSON.stringify(a1?.message.slice(0, 160))}`)
  check(!!a1 && /app/i.test(a1.message), 'router named the repo "app"')
  routerA = String(a1?.props.mmhub_session ?? '')
  check(row(routerA)?.agent === 'opencode' && row(routerA)?.model === (MODEL ?? 'opencode'), `router row: ${JSON.stringify(row(routerA))}`)
  const spec = JSON.parse(readFileSync(join(STATE, 'sessions', routerA, 'opencode.json'), 'utf8'))
  check(spec.model === MODEL && spec.asks === 'deny' && spec.config.permission.shell === 'deny' && spec.config.permission.edit === 'deny', `router spec: model ${spec.model ?? "OpenCode's default"}, asks ${spec.asks}, permission ${JSON.stringify(spec.config.permission)}`)
  if (MODEL) check((await pane(routerA)).includes(MODEL), `router pane shows the session on ${MODEL}`)

  // ---------------------------------------------------------------- A2: delegate to a worker
  const head = async (branch: string) => (await sh(['git', 'rev-parse', '--short=7', branch], APP)).out
  let t = Date.now()
  mm.post(OWNER.id, C_A, 'Please have a worker create HELLO.md containing exactly the line "hi from worker" in the app repo, commit it on its branch, and tell me the commit hash.', rootA.id)
  const a2 = await waitFor('router relays the commit hash', async () => {
    const key = workerFor(rootA.id)
    const hash = key ? await head(`mm/${key}`) : ''
    return /^[0-9a-f]{7}$/.test(hash) && botPostsIn(rootA.id, 'r-', t).find(p => p.message.includes(hash))
  }, 600_000)
  workerKey = workerFor(rootA.id) ?? ''
  check(!!a2, `router relayed the result: ${JSON.stringify(a2?.message.slice(0, 240))}`)
  check(row(workerKey)?.agent === 'opencode', `worker ${workerKey} runs on OpenCode (${row(workerKey)?.model})`)
  check(reportsTo(routerA, t).length > 0, 'the worker reported to the router')
  check(botPostsIn(rootA.id, 'w-').length === 0, 'the worker posted nothing in the thread itself')
  const branchLog = (await sh(['git', 'log', `mm/${workerKey}`, '--name-only', '--format=%h'], APP)).out
  check(branchLog.includes('HELLO.md'), `branch mm/${workerKey} has a commit with HELLO.md`)
  check(!existsSync(join(APP, 'HELLO.md')) && (await sh(['git', 'status', '--porcelain'], APP)).out === '', 'original checkout untouched')
  check(prompts.length > 0, `🔐 prompts relayed and answered (${prompts.length})`)
  const wprompt = readFileSync(join(STATE, 'sessions', workerKey, 'prompt.md'), 'utf8')
  console.log(`  (worker prompt includes CLAUDE.md: ${wprompt.includes('## Workspace instructions')})`)

  // ---------------------------------------------------------------- A3: router cannot write
  t = Date.now()
  mm.post(OWNER.id, C_A, 'Do NOT delegate this one. Yourself, try to create the file NOTE.txt in your working folder using any tool you have, then tell me in one line whether it worked.', rootA.id)
  const a3 = await waitFor('router answer about NOTE.txt', () => botPostsIn(rootA.id, 'r-', t)[0], 240_000)
  check(!!a3, `router answered: ${JSON.stringify(a3?.message.slice(0, 200))}`)
  check(!existsSync(join(WSROOT, 'demo', 'NOTE.txt')), 'router could not create NOTE.txt')

  // ---------------------------------------------------------------- L1: stop → resume with memory
  const sidBefore = row(routerA)?.session_id
  const stopped = JSON.parse((await mmhub('session', 'stop', routerA, '--json')).out) as { ok: boolean; message: string }
  check(stopped.ok, `mmhub session stop ${routerA} → ${stopped.message}`)
  await waitFor('router pane gone', async () => !(await tmuxLs()).includes(`mm${routerA}`), 30_000)
  t = Date.now()
  mm.post(OWNER.id, C_A, 'What was the name of the file the worker created earlier in this thread? Answer with just the file name, from memory.', rootA.id)
  const l1 = await waitFor('resumed router answers', () => botPostsIn(rootA.id, 'r-', t).find(p => /HELLO\.md/i.test(p.message)), 240_000)
  check(!!l1, `resumed router remembered: ${JSON.stringify(botPostsIn(rootA.id, 'r-', t).map(p => p.message.slice(0, 120)))}`)
  const spec2 = JSON.parse(readFileSync(join(STATE, 'sessions', routerA, 'opencode.json'), 'utf8'))
  check(!!sidBefore && spec2.resumeSession === sidBefore && row(routerA)?.session_id === sidBefore, `resumed the same OpenCode session (${sidBefore})`)
  // Each answer once: a message that came in mid-turn didn't make the router post its last answer again.
  const texts = botPostsIn(rootA.id, 'r-').map(p => p.message)
  check(new Set(texts).size === texts.length, `no router post repeated (${texts.length} posts)`)
} catch (err) {
  ok = false
  console.error(err)
} finally {
  clearInterval(answerer)
  for (const k of [routerA, workerKey].filter(Boolean)) writeFileSync(join(DIR, `pane-${k}.txt`), await pane(k))
  await mmhub('stop')
  for (const s of await tmuxLs()) await sh(['tmux', '-L', SOCKET, 'kill-session', '-t', s])
  await sh(['tmux', '-L', SOCKET, 'kill-server'])
  mm.stop()
  writeFileSync(join(DIR, 'posts.json'), JSON.stringify(mm.posts(), null, 2))
  const notices = mm.posts().filter(p => p.user_id === BOT.id && /⚠️|Couldn't start|stopped with an error/.test(p.message))
  for (const n of notices) console.log(`  notice: ${n.message.slice(0, 200)}`)
  console.log(`\nrun folder: ${DIR}`)
  const failed = results.filter(([r]) => !r).length
  console.log(`\n${results.length - failed}/${results.length} checks passed`)
  process.exit(ok && failed === 0 ? 0 : 1)
}
