# Mattermost Hub for Claude Code

A Claude Code plugin plus a small daemon that put Claude in your Mattermost the way
the official Telegram channel plugin does, but with many sessions:

- **One thread → one router, the only voice in it.** @mention the bot and the thread
  gets its own cheap, read-only **router** session (Sonnet by default). By default it acts
  as a **project manager**: it clarifies what you need, hands the real work to workers,
  checks their results and tells you only what matters (results, decisions you need to
  make, blockers), never the process. Give it a personality with a `ROUTER.md` (see [Personality](#personality-routermd)).
- **Or no router, per workspace.** `mmhub ws mode <ws> solo` gives each new thread one
  session that answers and does the work itself, without a router in between (see
  [Solo threads](#solo-threads-no-router)). `mmhub usage` compares what each costs.
- **Workspaces.** Each workspace is a folder with its own `CLAUDE.md`, a `knowledge/`
  folder and several repos. Bind any number of channels to a workspace.
- **Claude Code, Codex, Antigravity or OpenCode.** `mmhub ws agent <ws> codex` makes all
  of a workspace's sessions run OpenAI's Codex (see [Codex](#codex-instead-of-claude-code)),
  `mmhub ws agent <ws> antigravity` Google's Antigravity CLI (see
  [Antigravity](#antigravity-instead-of-claude-code)), `mmhub ws agent <ws> opencode`
  OpenCode (see [OpenCode](#opencode-instead-of-claude-code)).
- **A worker pool per workspace.** Routers pick the worker whose title/summary fits
  (across threads and channels) or create a new one (Opus by default). Each works in its
  own git worktree (`mm/<worker>` branch) and reports to the router, which passes on what
  matters (see [What gets posted](#what-gets-posted)).
- **Auto-close and resume.** Idle sessions close after 30 min (routers) / 120 min
  (workers) and resume with their memory (`claude --resume`) when needed again.
- **Interrupted work carries on.** A session that crashes, is killed, dies with the
  machine or hits an API error (overloaded, rate limit) resumes on its own and gets
  its unfinished task or message again. `restart` applies new settings without cutting
  off a running turn.
- **Scheduled jobs.** "Every weekday at 9, check the alerts": at set times the hub
  opens a thread and gives the workspace's router the instruction, so recurring work
  runs without anyone posting (see [Scheduled jobs](#scheduled-jobs)).
- **A panel in Claude Code** (`/mm`) listing workspaces and their live and stopped
  sessions, with Stop / Wake / Restart / Pin / Copy attach, and **Select** to replace the
  Claude Code session you have open with a new one in a workspace's folder.

Every session is a real interactive `claude` in tmux: `tmux -L mmhub attach -t mmw-<id>`.

```
Mattermost ──WS+REST──► mmhub daemon ──tmux -L mmhub──► claude (router, Sonnet, read-only)  ×threads
                         access, bindings,               claude (worker, Opus, worktrees)   ×pool
                         lifecycle, permission relay      ▲ each with the mmhub channel bridge (MCP)
                         status.json ──► /mm panel        └ hooks report turns to the hub
```

## Requirements

Claude Code ≥ 2.1.322 (logged in), [Bun](https://bun.sh) ≥ 1.3, tmux ≥ 3, git, a
Mattermost bot account and its token.

## Install

```bash
git clone <this repo> ~/claude-mattermost-mods && cd ~/claude-mattermost-mods && bun install
```

In Claude Code: `/plugin marketplace add ~/claude-mattermost-mods`, then
`/plugin install mattermost-hub@claude-mattermost-mods`. That gives you the skills and
the `/mm` panel. The CLI is `bun ~/claude-mattermost-mods/bin/mmhub` (alias it to `mmhub`).

## Set up

1. `/mattermost-hub:configure <url> <bot-token>`, then `/mattermost-hub:configure path`
   (records PATH and absolute `claude`/`bun` for the daemon).
2. `/mattermost-hub:access allow @your-username` — owners start threads and approve
   permission prompts. `/mattermost-hub:access allow *` makes every person an owner
   (bots excluded; see [ACCESS.md](ACCESS.md)).
3. Optionally edit `~/claude-workspaces/workspace-template/` (see [Workspace template](#workspace-template)).
   Then `/mattermost-hub:workspace create acme "Acme web app"`, then
   `/mattermost-hub:workspace repo add acme ~/code/acme-web` (or a git URL), and
   `/mattermost-hub:workspace bind acme <team>/<channel>`. Edit the workspace's
   `CLAUDE.md`. (Or skip binding: mention the bot in a new channel and answer
   "which workspace?" in the thread.)
4. `mmhub start`, then `mmhub doctor` / `mmhub status`.

## Using it

- `@claude why does checkout fail on Safari?` → a router answers in the thread.
- `@claude fix it and add a test` → the router reacts 👀 and hands it to a worker; when
  the worker is done, the router posts the outcome (what changed, where, how to use it)
  and keeps the details for when you ask.
- Replies in the thread need no mention. Follow-ups reach the same worker.
- The router gives each new piece of work an effort level, by how big and how hard it
  is: `low` for a lookup or a one-line change, `medium` or `high` for most work, `xhigh`
  for a hard bug or a design, `max` only when `xhigh` fell short or you ask for the
  deepest work. Higher thinks longer, takes longer and costs more. Follow-ups keep the
  worker's level; ask for another (`@claude look deeper`) and the router passes it on.
  `!workers` and the router's `list_workers` show each worker's level
  ([Effort per task](#effort-per-task)).
- `@claude recap the issues reported in <link to a thread> as a table`, or a question
  about a channel or past discussion → the bot reads Mattermost for you: a thread from
  its link (or any post's), a channel's latest posts, a search, the channels it is in.
  It reads for whoever asked: only channels that person is a member of, besides its own
  thread's and its workspace's bound channels, so nobody can use it to look into a
  channel they aren't in. What it reads it may quote in the thread you asked in, as if
  you had pasted it there. The bot itself can read public channels of its teams, but
  private channels, DMs and group messages only when it is a member, and search covers
  only channels it is a member of.
- `@claude fill in the rekap tab of <link to a Google Sheet>` → a worker opens it. Routers
  only read Mattermost and the workspace's files, with no logins, so anything behind an
  account (a sheet, a dashboard, an API) goes to a worker, which has the machine's
  accounts and skills. Each router's context lists the skills workers have (the
  machine's `~/.claude/skills` and the workspace's `.claude/skills`, with their
  descriptions), so it knows that, for example, `gws-access` opens Google Sheets as the
  bot. It never tells you something can't be done or accessed before a worker has tried.
- `@claude introduce yourself to the channel` → the router starts a new thread: a new
  top-level post in this thread's channel, or another channel bound to the same
  workspace that you are a member of. The new thread gets a router of its own, which
  starts with the first reply there and is told what was posted, for whom and from which
  thread; the router you asked stays in your thread. Only when a person asks, at most 5
  an hour per thread.
- The bot never hands work to another AI agent on its own: not to another bot on the
  server, such as Hermes, and not to another agent's CLI on the machine. Two checks
  enforce it, and both let it through when a person in the thread (or the scheduled job
  it runs) named that agent: `@claude ask hermes for the nightly numbers` is fine.
  - A post that @mentions another bot is refused.
  - Every shell command a worker runs passes the hub first (a `PreToolUse` hook): one
    that runs another agent's command (`hermes`, `codex`, `gemini`, … in `config.json`
    `otherAgents`; `[]` allows them all) is denied, also in the background (`nohup`,
    `&`, `tmux`, `bash -c`, `npx`). An agent's name as an argument, such as in a commit
    message, doesn't count. It can't see an agent reached in other ways, such as its
    HTTP API.
- Thanks, or a bare "ok", gets a 🙏 reaction rather than a reply. Which replies reach the
  bot at all depends on the workspace's trigger: with `laya` or `openrouter`, thanks
  reach it only right after its own post.
- While a router or worker is working for a thread, the bot shows as **typing…** there:
  while the session runs, and while work it left running in the background goes on (a
  command run in the background, an async agent, a Monitor watch, a
  [Code Mode](#code-mode) script or the calls it didn't await: its turn ended, the work
  didn't). Not while it starts up, while Laya or OpenRouter judges a reply, or while
  it waits for a 🔐 answer or an API-error retry. The hub reads that work from the
  session's transcript; when it ends, the turn Claude Code starts for it shows as
  typing too. Meanwhile the session isn't closed for being idle, cleaned up or evicted
  (`mmhub status` shows `⚙ 1 in background`).
- Worker permission prompts appear as 🔐 posts: owners reply `yes abcde` / `no abcde`
  or react ✅ / ❌. Pre-approve common commands in the workspace's `.claude/settings.json`.
- **DM the bot** → your own workspace. The first DM from a chat that isn't connected to a
  workspace creates `personal-<your user id>` from the [template](#workspace-template),
  binds the chat to it and starts the thread there, without asking "which workspace?".
  Later DMs go to the same workspace; add repos to it like to any other
  (`mmhub repo add personal-<id> …`; `/mm`, `mmhub status` and `mmhub ws list` show whose
  each one is, as `@user`). A chat bound to another workspace stays there
  (`mmhub ws bind <ws> <dm-channel-id>`). `personalWorkspaces: false` in `config.json`
  brings back the question.
- `@claude every weekday at 9, check the alerts dashboard and post anything red` (an
  owner) → a scheduled job; each run opens its own thread ([Scheduled jobs](#scheduled-jobs)).
- `@claude add ~/code/billing to this workspace` or `@claude add
  https://github.com/acme/billing.git` (an owner) → the router adds the repo, like
  `mmhub repo add`. A git URL is cloned into the workspace's `repos/` with this machine's
  git login (never waiting on a password prompt; a clone over 2.5 minutes goes on, and the
  router says when it's done). A folder outside the workspace folder needs a restart to be
  read: the workspace's live routers restart gracefully (the asking one after its turn,
  with its memory), and its workers too when the folder isn't a git repo. Not a folder
  with the hub's state, Claude Code's config or `~/.ssh` in it or around it, the folder of
  every workspace, or another workspace's folder.
- Owner commands: `!ws`, `!workers`, `!wake [id]`, `!stop`, `!restart [id|all|workers|routers] [now]`,
  `!pin [id]`, `!unpin [id]`, `!worker stop|rm <id>`, `!delegate <id|new> <task>`,
  `!cron [add|show|rm|pause|resume|run …]`, `!help`.

## What gets posted

The router is the only voice in a thread. It posts what you need (answers, results, a
question that needs your decision, blockers) and leaves out the process: no worker ids,
task numbers, queue positions or "passed it on" notes, unless you ask. Hand-offs get a
👀 reaction instead of a post. Workers report to the router, not to the thread, so their
plans, progress notes and long reports never reach you directly. From a report the router
answers what you asked (to a question, the answer itself, not a summary of the work),
with how to see or use it and anything you must decide; it keeps the rest for when you
ask. Posts stay short: five lines at most unless you ask for more or the content needs
it, and a workspace's `CLAUDE.md` can ask for shorter.

The hub itself posts only when someone has to act or wait: 🔐 permission prompts, work
that is on hold (a session that can't start or keeps crashing), a rate limit, API errors
that persist (the third try in a row), and an error it won't retry. Problems it fixes on
its own (a crash it resumes from, a short API blip, a slow resume) stay out of the thread;
**typing…** shows that work is going on. They are all in `mmhub logs`.

To have workers post in the thread themselves (under a `🛠 <title>` header) instead, set
`"workerReports": "thread"` in `config.json`. The router then adds only what they leave out.
Either way the change reaches running sessions at `mmhub session restart all`.

## Answering without a mention (Laya)

By default a post must @mention the bot to start a thread, and every reply in the bot's
threads reaches the thread's router. To have the bot take only posts that @mention it,
replies in its threads included, set the workspace's trigger to `mention-only`:

```bash
mmhub ws trigger <workspace> mention-only
```

DMs, answers to 🔐 prompts and `!` commands still need no mention, and when a mention
does reach the router it is told how many replies it didn't get (`fetch_thread` shows
them). `mmhub ws trigger <workspace> mention` goes back to the default.

A workspace can instead let
[Laya](https://ollama.com/library/laya) decide which replies are for the bot. Laya is a
small decision model (421M, Apache-2.0) that runs locally in Ollama:

```bash
ollama pull laya
```

```bash
mmhub ws trigger <workspace> laya
```

The second command also writes starter rules to the workspace's `TRIGGER.md`. From then
on, the bot **follows** each thread it is @mentioned in:

- **Mention → followed.** A mention starts the thread as usual (or reaches its router),
  and the bot follows it from then on.
- **While followed,** each reply without a mention goes to Laya, and reaches the router
  only when Laya judges it meant for the bot. The next message that does get through
  tells the router how many it didn't get (`fetch_thread` shows them).
- **Done → still followed.** A finished request doesn't end it: follow-up questions without
  a mention go on to Laya.
- **Asked to stop → unfollowed.** When a person in the thread asks the bot to stop following
  it, the router calls `unfollow`. Owners can switch by hand with `!unfollow` and `!follow`
  in the thread. Once unfollowed, replies without a mention are ignored, without asking Laya.
- **Quiet → still followed.** However many posts go by without one from the bot, they go on
  to Laya. Set `unfollowAfter` in `config.json` to have the hub also stop following by
  itself once that many posts went by since the bot's last one there, counting the new one
  (it isn't judged, and later ones without a mention are ignored). It applies to
  `openrouter` too. The default, `0`, is never.
- **A new mention follows the thread again.** The router hears how many messages it
  missed while it wasn't following, and why it stopped.

Posts outside the bot's threads still need a mention. DMs are never judged: every DM from
an owner reaches the bot, without a mention, and there is nothing to follow or unfollow.

**Two people: always for the bot.** When only the bot and one person have posted in the
thread, every reply from that person reaches the router without asking Laya, greetings
and thanks included. This doesn't apply when the reply @mentions someone else (Laya then
judges it), or when a bot account wrote it, so two bots can't keep answering each other.

**More people: Laya judges.** Laya sees who has posted in the thread ("People in this
thread: …"), the new reply, and up to 10 posts before it, clipped to fit its 512-token
window. Each poster is labelled: the bot as the AI assistant, other bot accounts as other
AI bots. Laya is asked who the reply is talking to, and the answers are built
from the thread itself: the bot, the people and bots the reply @mentions, the thread's
other posters (up to 6 in all), and "nobody". The reply reaches the router when Laya
picks the bot with a probability of at least `threshold` (0.45). Since the answers name
everyone, Laya can tell a reply to another bot or person from one to this bot. In a
channel where a person mostly talks to another bot, the older assistant-or-people
question sent nearly every reply to this bot. Without the "People in this thread" line,
this question sent about a quarter. With it, 4 in 526 reach the bot, along with 3 of the 5
requests that were for the bot in threads of three or more (a `threshold` of 0.5 sends 1
in 526, but only 2 of the 5). In such threads an @mention always gets through.

For each person or bot the reply @mentions, Laya is also asked whether the reply is
talking to them. When it is sure (`ruleThreshold`, 0.85), the reply isn't for the bot,
even in a thread where the person has mostly talked to the bot. A reply that only names
someone ("summarize what @devbot said") scores lower, and the main question decides.

Laya is also asked whether the reply is just a greeting, or thanks. Both are for whoever
wrote the post before it: a greeting ("hi", "selamat pagi") or thanks reaches the bot only
right after the bot's own post. A greeting that @mentions the bot, or in a thread of only
the bot and that person, always reaches it, as any such reply does. Laya is sure of these
at `kindThreshold` (0.7), and both come before the `TRIGGER.md` rules. English greetings and
thanks are recognised reliably. Indonesian thanks ("makasih", "terima kasih") score only
about 0.5, so for them the rules and the main question decide.

The rules in `TRIGGER.md` correct it. They are an `## Answer` list and a `## Don't answer`
list, one rule per line, at most 24 rules of 150 characters. Laya checks each rule on its
own, and a rule decides only when Laya is sure it describes the post (`ruleThreshold`,
0.85). A sure "don't answer" rule wins. Specific rules work ("Lunch plans", "Deploy
requests"); vague ones ("anything about work") change nothing. A post takes about
0.05 s to judge (up to 0.5 s for long ones, about 1 s when the model first loads).

The rules learn. When someone says the bot answered something that wasn't for it, or
missed something that was, the router has a worker change the rules with the
`trigger_rules` tool. Owners can also edit `TRIGGER.md` by hand. Changes apply to the
next post.

A mention always works and skips Laya. If Laya is down or slow (5 s), replies in
followed threads go to the router as usual; `mmhub doctor` shows whether Laya is ready. The `laya` model is English-only. For other languages, set
`"laya": {"model": "laya:322m-multilingual-bf16"}` in `config.json` (after
`ollama pull laya:322m-multilingual-bf16`), then run `mmhub reload`, or use
laya-serve, which picks the model by each post's language.

### Without Ollama: laya-serve

Laya's makers also publish a Python server, `laya-serve`, that answers the same
requests. Measured on the same 540 posts, it made the same decision as Ollama on every
one. The hub can install and run it for you:

```bash
mmhub laya install
```

This needs [uv](https://docs.astral.sh/uv/) (`brew install uv`), which also fetches the
Python it uses. It puts about 2.2 GB in `<state>/laya`: Python 3.12 with PyTorch and the
pinned `laya` package, the English model (the one Ollama's `laya` is) and the
multilingual one (100+ languages), and a random API key (mode 0600). It then points
`config.json` at it (port 8788, model `auto`: each post goes to the English or the
multilingual model by its language) and reloads the hub. `--english-only` skips the
multilingual model, `--port N` and `--device cpu|mps|cuda` change the defaults.
`--unload-after MIN` sets when idle models are freed (below).

From then on the hub runs it in the tmux session `mmhub-laya` while some workspace's
trigger is `laya`, and starts it again if it exits (after 10 minutes if it died within 2
minutes of starting; `mmhub laya logs` shows why). It listens on 127.0.0.1 only, judges
only requests that carry the key (the hub sends it; its `/health` needs none), and works
offline: the models are downloaded at install. The first post after a start would take a few seconds more, so the
hub sends one small request first.

**Memory.** With its models loaded, laya-serve takes about 3.6 GB (2.8 GB of it on the
GPU; Ollama's `laya` takes about 0.9 GB). So, like Ollama, it frees them after 5 minutes
without a post and keeps about 0.5 GB. The next post loads the English model again and
takes about 2–3 s instead of 0.1–0.2 s, inside the 5 s limit. The multilingual model loads
only for a post in another language. `--unload-after 0` keeps them loaded.

```
mmhub laya status            # installed version, device, loaded models, who uses it
mmhub laya restart | logs [-n N]
mmhub laya use ollama        # back to Ollama; laya-serve stays installed
mmhub laya use serve         # and back
mmhub laya uninstall         # remove it, its models and key; back to Ollama
```

It wants a GPU (Apple silicon or NVIDIA): on an Apple GPU a post takes about 0.2 s,
like Ollama, but on CPU alone about 2 s, and 1 in 20 posts takes over the 5 s limit
(that reply then reaches the router unjudged). On posts in English, `auto` decided like the
English model alone; the multilingual model alone did worse (36 of 528 replies not
for the bot let through, against 6).

### A hosted judge: OpenRouter

Instead of Laya, a hosted model can judge, through [OpenRouter](https://openrouter.ai).
It needs no GPU and nothing installed, and it reads any language well, but each
judged reply is an API call that costs a little and sends the thread out:

```bash
mmhub openrouter key
```

```bash
mmhub ws trigger <workspace> openrouter
```

`mmhub openrouter key` reads the key from stdin (paste it at the prompt, so it stays out of
your shell history), checks it with OpenRouter and saves it as `OPENROUTER_API_KEY` in
the hub's `.env` (0600). The hub reads it on each call and never passes it to sessions.
The default model is `google/gemini-decision-1`, Google's decision model: it doesn't write
text, it answers typed questions with probabilities, through OpenRouter's Decisions API,
at $0.10 per million input tokens with output free. OpenAI's counterpart is
`openai/gpt-6-luna-decisions` (same price). `mmhub openrouter model <id>` picks another;
any OpenRouter chat model works too (it answers in JSON instead). Which API a model
needs comes from its OpenRouter listing (`openrouter.api` overrides it).
`mmhub openrouter` says whether the key and model work, with one test judgement (a
fraction of a cent), and `mmhub doctor` checks it too.

Everything else is as with Laya: the bot follows threads from a mention until they are
unfollowed, the workspace's `TRIGGER.md` rules apply, and a thread of only the bot and one
person needs no judge. In a [solo workspace](#solo-threads-no-router) it also chooses each
message's effort, so then every message from a person (and each scheduled job's
instruction) goes to it, one more call each
([Effort per message](#effort-per-message-solo-threads)). The model gets the same view of the thread (who is in it, up to
`openrouter.messages` (10) posts before the reply, the reply marked `>>`) and the rules. A
decision model gets Laya's own questions and is decided as Laya is: the reply is for the
bot when "talking to the bot" is at least `openrouter.threshold` (0.5) likely, a rule
decides from `openrouter.ruleThreshold` (0.8), and a sure greeting or thanks from
`openrouter.kindThreshold` (0.7). A chat model answers who the reply is talking to and
whether a rule describes it; a "don't answer" rule wins, then an "answer" rule, then
whether it talks to the bot.

**When OpenRouter fails** (no key, no credit, an error, or no answer within
`openrouter.timeoutMs`, 10 s), an @mention is what gets through: a reply without one
doesn't reach the router, so an outage doesn't start a router for every reply in the
threads it follows. Nothing is retried. The thread stays followed, replies are judged
again as soon as OpenRouter answers, and the next message that does get through tells the
router how many weren't judged (`fetch_thread` shows them). A thread of only the bot and
one person isn't affected, since no model is asked there. `mmhub logs` has a line for each
reply that wasn't judged, and `mmhub openrouter` says what is wrong.

**What leaves the machine:** for each reply without a mention in a followed thread, its
text, up to 10 posts before it, the usernames in the thread and the workspace's rules go
to OpenRouter and the model's provider. By default only to providers that neither store
nor train on prompts (`openrouter.dataCollection: "deny"`; `"allow"` lifts it). Settings
live under `"openrouter"` in `config.json`: `model`, `api`, `url`, `timeoutMs`,
`messages`, `dataCollection`, the three thresholds, and `reasoningEffort` for chat models
that think.

### The same judge for other conversations: the decide endpoint

Layers that bring another conversation to a Claude session (a Google Meet meeting's live
captions, say) can ask the hub's judge, line by line, whether a line is said to the
assistant. It is the judgement replies in followed threads get: Laya or the OpenRouter
model, the same questions, thresholds and TRIGGER.md rules.

```sh
mmhub decide on [--port 8789] [--judge laya|openrouter]   # off: mmhub decide off
mmhub decide test "Claude, can you note that?" --from ana   # one line through the running hub
```

The hub then listens on `127.0.0.1` only. Every request but `GET /health` needs the key in
`<state>/decide-key` (made 0600 by `mmhub decide on`):

```sh
curl -s http://127.0.0.1:8789/v1/decide -H "Authorization: Bearer $(cat ~/.claude/channels/mattermost-hub/decide-key)" -d '{
  "bot": "claude",
  "newest": {"user": "Ana", "text": "Claude, can you write down the action items?"},
  "earlier": [{"user": "Budi", "text": "we ship on Friday"}],
  "people": ["Ana", "Budi", {"user": "claude", "bot": true}]
}'
# {"yes":true,"p":0.81,"why":"its own reading","judge":"laya","model":"laya","ms":140}
```

- `newest` is the line to judge; `earlier` the lines before it, oldest first (the judge
  reads the last `laya.messages` / `openrouter.messages` of them).
- `people`: everyone in the conversation. With only the assistant and the speaker, every
  line is for the assistant and no judge is asked.
- `bot`: the assistant's name there (default the hub bot's username); Laya also knows it
  as "Claude, the bot or the AI".
- `workspace`: use its TRIGGER.md rules, and its judge when its trigger has one. `rules`
  (`{"answer": [...], "ignore": [...]}`, or TRIGGER.md text) replaces them; `judge` picks
  one. Otherwise the judge is `decideApi.judge`, else the hub's trigger's, else Laya.
- `mentioned`: who the line addresses by name (default: its `@names`).

Answers: 200 with the verdict, 400 for a request it can't use, 401 without the key, 502
when the judge failed: unlike in threads, the caller decides what an unjudged line does.
There is no CORS, so web pages can't call it; a local process or a browser extension's
background worker can. The same judgement is control op `decide` on the hub's socket.
With the OpenRouter judge the lines leave the machine, as above. While the endpoint is on
and judges with Laya, the hub keeps laya-serve running (when it runs it).

### Live meetings (Google Meet)

Ask the bot in a thread to join a meeting ("@hubbot join https://meet.google.com/abc-defg-hij").
Its router calls `join_meeting`, and from then on:

- **Every caption is saved**, as it arrives, to `<workspace>/meetings/<date>-<code>.md`
  (`[time] speaker: text`, one caption per line), whatever the judge says.
- **Each meeting has its own session.** `join_meeting` (from a router or a solo thread)
  starts a meeting session: a solo session launched like a worker (`workerModel`, all
  tools, `workerPermissionMode`, the ego-browser skill and the rest), tied to the thread
  the meeting was joined from but not that thread's own session (the thread keeps its
  router or solo session for its messages). It starts right away, is listed as
  `Meeting <code>`, and gets everything about the meeting; when the meeting ends it posts
  the summary in that thread. Its context, re-sent at every start, says what it is.
- **Only lines said to the assistant reach it.** Each line is judged like a reply in a
  followed thread (Laya or OpenRouter, the workspace's TRIGGER.md), in order. A line that
  passes reaches the meeting session (`kind="meeting"`) with the dozen lines before it
  and the transcript's path. A judge that fails hands nothing on; the session hears how
  many lines weren't judged with the next one.
- **The meeting is a conversation of its own.** The people in it are the people the
  meeting session works for: it does what they ask itself (commands, files, the browser,
  admitting people, presenting pages), and answers them only in Meet's chat with
  `meeting_chat` (at most 500 characters), never in the thread. The thread gets the
  summary at the end and only what someone asks to have posted there. The capture posts
  each answer within seconds and writes it to the transcript once it is in the chat
  (`hubbot (chat): …`); one the chat doesn't take is tried 4 times, then the router hears
  (it doesn't post it in the thread). With captions from another source, the router
  answers in the thread.
- **What people write in Meet's chat counts too.** The capture keeps the chat panel open
  and sends each new message (not its own) to the hub, written to the transcript as
  `Ami (chat): …` and judged the same way as a caption: one judge for both.
- **It shares a tab of its own browser, for real.** The meeting's session works the
  browser as it always does (ego-browser: pages, files, Google Slides, forms, typing),
  then `meeting_present(space)` shares that ego task space's active tab with Meet's own
  screen sharing: smooth video, without the tab's sound (the capture asks Chrome for
  the video only, whatever Meet asks for). It stays on that tab (navigating in it
  shows); calling again shares another. Chrome normally asks a person which tab to
  share. ego lite started with `--auto-select-tab-capture-source-by-title=mmhub-share`
  shares the tab whose title has that marker instead, so the capture puts the marker in
  the tab's title for the few seconds the share takes to start, then takes it off. It
  never opens, clicks, types in or closes anything in the session's browser. Shares in
  several meetings start one at a time (the hub's share lock), then run side by side.
  Without the switch nothing is shared (the tool says so): `mmhub ego restart` quits
  ego lite and opens it again with it (it refuses while a meeting is live, unless
  `--force`), and `mmhub ego` says whether it is on. Opening ego lite from the Dock
  starts it without the switch. `stop: true` ends a share; someone stopping it in Meet,
  or the session closing the tab or space, is reported.
- **It pauses for sensitive information.** Its instructions say everyone in the call
  sees the shared tab: before passwords, keys, one-time codes, private messages,
  personal, payment or account details would show there, it stops the share
  (`stop: true`) or does that step in another tab (the share stays on its one tab), and
  shares again once the screen is clean. It never types a secret into the shared tab, and
  asks in the chat before showing something sensitive someone asked to see.
- **It can see what someone presents.** When someone asks about their own shared screen
  ("what do you see?", "apa ini?"), `meeting_screen` has the capture, which is in the
  call, save a frame of the biggest live video on Meet's page (a presentation shows
  big), up to 1600 px wide, as `meetings/screens/<code>-<n>.jpg` next to the transcript.
  The tool returns the path and who Meet says presents; the session reads the image.
  With no presentation to read, the picture is the meeting as the capture sees it.
- **An assistant, not a narrator.** In the meeting the router just does what it is asked:
  it doesn't announce what it does or can't do, and writes only answers, or one short
  question when it needs to know what someone wants.
- **Call it by a name captions get right.** Meet's captions often mangle a bot's
  username (and turn "Claude" into "kode" in Indonesian). `mmhub meeting names asisten`
  sets words the assistant answers to (`meetings.callNames`, besides its username): a
  line that says one, as a whole word, reaches the router without the judge.
- **It lets people in.** The capture browser is signed in as the account that owns the
  meeting, so it can admit people from the lobby. It tells the router who waits
  (`kind="meeting_lobby"`), the router says so in Meet's chat, and when someone in the
  meeting or the thread asks ("admit Ami") it calls `meeting_admit`: the capture clicks
  Admit and the router hears how it went.
- **An @mention in the thread knows the meeting.** While the thread is in a live meeting,
  each message to its router says where the transcript is, so "what did Ana say about the
  deploy?" is answered from the whole meeting, not only the lines it was handed.
- **When the meeting ends, it is summarized in the thread.** It ends when the capture
  source says so, the router leaves it (`leave_meeting`), no caption arrived for
  `meetings.idleEndMinutes` (15), none at all within `meetings.startWaitMinutes` (60) of
  joining, or after `meetings.maxHours` (8). The router then reads the whole transcript and
  posts one summary: what it was about, decisions, action items, open questions. The
  transcript stays in the workspace. The summary always goes to the thread the meeting
  was joined from, even when its router session has ended meanwhile (idle, stopped, or
  the hub restarted): the request waits in that router's inbox, and the router is resumed
  with its memory to answer it. If the turn that read it posts nothing in the thread, the
  hub asks once more; `mmhub meeting --all` shows whether each summary was posted.

**Who reads the captions.** With ego browser on the hub's machine, the hub does it itself:

```sh
mmhub decide on                      # the local API the capture sends to
mmhub meeting capture ego-browser    # off: another source sends the captions
```

Then `join_meeting` also starts a capture: a detached process in the hub's tmux
(`mmhub-meet-<code>`, running `ego-browser nodejs` on a script the hub writes, 0600, under
`<state>/meetings/`), so it outlives Claude sessions and hub restarts. In ego browser,
signed in to your Google account, it opens the meeting, turns microphone and camera off,
joins (or asks to: someone in the call must let it in within `meetings.startWaitMinutes`;
when your account is already in the call on another device it joins in Meet's companion
mode, which plays and records no sound, and never "switches" the call away from you),
turns captions on, and sends each caption once it has settled for 3 s. The router hears
once it is following the meeting, and of any problem (not signed in, not let in, captions
won't turn on). It ends the meeting when the page says it ended or its tab is closed; when
the hub ends it first, it leaves the call within seconds. A capture that dies with the
meeting still live is started again, at most 3 times. ego keeps running a script after
its tmux session is gone, so each start has a number and the hub refuses an older
start's requests (409): that one stops without touching the call, and captions are never
read twice. Its log:
`<state>/meetings/<code>.capture.log`.

It joins as your Google account, so others in the call see you (twice, if you are in it
too), and their words are written down: tell them. It reads Meet's caption panel (English
and Indonesian labels); when Meet changes its page, `meetings.captionSelectors`
(`{region, block, speaker, text}`, CSS) override how, and `meetings.captureDebug: true`
logs the first blocks read.

**Another capture source** sends the captions through the hub's local API
(`mmhub decide on`), behind the same key:

```
GET  /v1/meetings                 the live meetings (capture only these)
GET  /v1/meetings/<code>          one meeting (404: never joined)
POST /v1/meetings/<code>/lines    {"lines": [{"user": "Ana", "text": "…", "at": 1765357200000, "via"?: "chat"}], "participants": ["Ana", "Budi"]}
POST /v1/meetings/<code>/end      {"reason": "left the call"}
POST /v1/meetings/<code>/status   {"state": "captions_on" | "waiting" | "problem", "detail": "…"}
GET  /v1/meetings/<code>/chat     → {"messages": [{"id": 1, "text": "…"}]}   the router's replies to post
POST /v1/meetings/<code>/lobby    {"waiting": ["Ami"]}                       who waits to join
GET  /v1/meetings/<code>/admit    → {"requests": [{"id": 1, "name": "Ami"}]}  whom the thread let in
POST /v1/meetings/<code>/admit    {"done": [{"id": 1, "name": "Ami"}], "failed": [{"id": 2, "why": "…"}]}
GET  /v1/meetings/<code>/present  → {"id": 3, "space": 12 | null, "marker": "mmhub-share" | null}   the ego task space to share, and ego lite's share marker
GET  /v1/meetings/<code>/screen   → {"requests": [{"id": 1}]}   looks at what someone presents (meeting_screen)
POST /v1/meetings/<code>/screen   {"id": 1, "ok": true, "how": "video" | "tab", "presenter"?: "Ami", "data": "<base64 JPEG>"} (up to 8 MB)
POST /v1/meetings/<code>/sharelock {} | {"release": true} → {"ok": true}   one meeting starts a share at a time (held at most 20 s)
POST /v1/meetings/<code>/present  {"id": 3, "ok": true, "shown": {"title", "url"}} | {"id": 3, "ok": false, "why": "…", "stopped"?: true}
POST /v1/meetings/<code>/chat     {"sent": [1], "failed": [{"id": 2, "why": "…"}]}
```

Send each caption once, when it is final. `participants` (everyone in the call, when the
source can see it) helps the judge: with fewer than two people known it isn't told who is
there. Lines for a meeting no thread joined are refused (404). `mmhub meeting` lists the
live meetings; `mmhub meeting end <code>` ends one now.

## Other workspaces and DMs

A router or worker can ask another workspace, through that workspace's router:

- `message_workspace(workspace, text)` hands the request to a new router of the other
  workspace, agent to agent. The hub posts nothing in its channel: no template, and
  none of the asker's text as it is. That router treats it like a person's request: it
  answers itself or delegates to its workers. Its first reply opens a thread in a
  channel bound to its workspace (O/P channels first), written in its own words for
  the people there: what is asked, by whom, and the answer or next step. Whatever that
  workspace's sessions post in the thread goes back to the asker: a router gets it as
  a message, a worker as work for the thread it was busy on. Follow-ups use
  `request_id` and reach that router as messages, not posts. Everything it answers
  stays visible in its channel. The other side learns who asks as "workspace A" (a
  personal one as "@ami's personal workspace") and "the router of one of its threads,
  for @ami", never the asking thread's first message.
- `send_dm(user, text)` asks a person **privately**, agent to agent. Only routers can: a
  worker reports the question to its thread's router. The hub hands the question to a
  new router in the person's own workspace (`personal-<user id>`, created and bound to
  their DM with the bot if needed), not to the person. That router asks them in the DM
  in its own words (its first post opens the thread), talks it through, and sends back
  what was asked with `answer_request(text)`. The asker gets it as a `dm_reply` message;
  it never sees the DM itself. The answer is in the agent's words: the decision or facts
  the asker needs, not the person's messages, and nothing they didn't mean to share. The
  hub refuses an answer with six or more of the person's words in a row (words of the
  question they echo don't count). Their exact words go through only when they asked
  for it and the wording matters: the agent then says why (`verbatim`), and the asker
  is told it is a quote. The asker in turn passes on only what its thread needs, in its
  own words. Follow-ups use the `thread_id` the asker was given. Only **owners**
  (`access.json` `allowFrom`) can be asked; with `"*"` in `allowFrom`, any person (never
  a bot). With `personalWorkspaces: false` in `config.json`, `send_dm` DMs the owner
  directly from the bot, with the router's text as it is (no header), and their replies
  in that DM thread go back to the router.
- `send_dm(user, text, purpose: "message")` passes a message on ("tell Budi the demo
  moved to 3pm"): no agent in between, the router's text is posted in their DM as it
  is, written as the post they read ("Ami from the standup meeting says: halo! 👋").
  A reply there comes back to the router (`dm_reply`).
- **Relays read like a colleague, not like plumbing.** Whoever asks is named the way a
  person would name them (`@bob in ~deploys`, "someone in Google Meet meeting
  abc-defg-hij"), and the agent that asks or answers is told never to mention
  workspaces, routers, sessions, threads or the hub, nor to add "on your behalf" or
  "nothing to answer" lines.
- `list_workspaces` shows the other workspaces, which of them take requests, and the
  session's open requests, DMs and private questions.

Guards: a workspace takes requests from every workspace unless its `workspace.json` sets
`acceptFrom` (`["ops", "web"]`; `[]` takes none); a personal workspace's `acceptFrom`
limits who may ask its person privately. A request never goes back into a
workspace it came through, and passes through at most two workspaces. Each session opens
at most 10 requests or DMs an hour, and each one carries at most 60 messages. Running
sessions get these tools at `mmhub session restart all`.

## Scheduled jobs

Recurring work that runs without anyone posting. A job has a schedule, a time zone, a
workspace, where its runs go, and the instruction each run gets. Jobs live in `hub.db`.

**Setting one up** (owners only):

- Ask the bot in a thread: *"every weekday at 9, check the alerts dashboard and post
  anything red"*. The router calls `schedule` with the id of the owner's message (a
  worker can too, from the owner's words its task quotes). The hub checks that the
  message is in that session's thread and that its author is an owner, and the session
  confirms it in the thread: when it runs next and where, nothing more. Sessions never
  mention the `!cron` commands; asked to remove or move a job, an owner's router does it
  itself (`unschedule`, then `schedule`).
- In chat: `!cron add every weekday 09:00 | check the alerts dashboard and post anything red`
  (runs open threads in this channel).
- In a terminal: `mmhub cron add <ws> "every weekday 09:00" Check the alerts…`
  (`--channel`, `--thread`, `--name`, `--tz`, `--grace`; `-` reads the instruction from stdin).

**Schedules:** `every day 09:00`, `every weekday 8:30`, `every weekend 10am`,
`every mon,thu 17:00`, `every month on the 1st 09:00`, `every hour`, `every 2h [at :30]`,
`every 30m`, `@daily`, or a 5-field cron expression (`0 9 * * 1-5`). Times are wall-clock
times in the job's zone: a zone at the end (`… Asia/Jakarta`), `--tz`, or else the hub
machine's. The zone is stored with the job, so moving the hub doesn't shift it. Runs are
at least 15 minutes apart, a workspace has at most 20 jobs, and an instruction is at most
4000 characters. `mmhub cron next "<schedule>"` shows the times a schedule gives.

**A run** gets a router of its own, which receives the instruction as a `kind="scheduled"`
message and handles it like a person's request (answers itself, or delegates to
workers). The hub posts nothing for it: the router's first reply is a new post in the
job's channel (a channel bound to its workspace, by default the one it was set up in),
and that post opens the run's thread, where people can reply as usual. People never see
the instruction, and a run with nothing worth posting ("post anything red", and nothing
is) posts nothing at all. A job can instead send every run to
one existing hub thread (the `in_this_thread` option, `--thread`). That thread's router
then remembers earlier runs ("compare with yesterday"). No session has to be running: the
message goes through the router's inbox, which starts or resumes it like any message,
within the session caps. When the pool is full, the run waits for a slot.

**Reliability:**

- The hub looks for due jobs on its 5-second tick (see [Lifecycle](#lifecycle)) and in
  the reaper, never on a long timer.
- Each due time gets one `job_runs` row per job and time, written together with the
  job's next time before anything is posted. So a time never runs twice, even across a
  crash or a restart.
- A time found due more than its grace (30 min, `--grace`) late is skipped and logged.
  That happens when the hub was down or the Mac asleep.
- When several times were missed, the job runs once, for the latest, if that one is
  within the grace.
- A time whose previous run is still waiting or being worked on is skipped, so runs
  never pile up.
- While Mattermost is unreachable, due jobs wait, and the grace keeps counting.

**Managing jobs:**

- `!cron` lists the workspace's jobs. `!cron show|rm|pause|resume|run <id>` does the
  rest, and so do `mmhub cron list|show|rm|pause|resume|run`.
- Sessions have `list_schedules`, and `unschedule` when an owner asks.
- A paused job skips its times. When it's resumed, it carries on from the next one.
- `run` runs a job once now, besides its schedule.
- `show` lists recent runs (started, skipped, missed, failed). Each skip and miss is in
  `mmhub logs` too.

Running sessions get the new tools and instructions at `mmhub session restart all`.

## Personality (`ROUTER.md`)

A workspace's `ROUTER.md` is the bot's **personality** there, as `SOUL.md` is for Hermes
Agent: who it is and how it sounds (character, voice, values, preferences), in whatever
role. It doesn't say how to do the job; each role keeps the hub's own way of working
under it. The first one found is used:

1. `<workspace>/ROUTER.md`: that workspace's own (put one in `workspace-template/` and
   every new workspace gets a copy; `{{name}}` works there too).
2. `routerPersona` in `config.json`: for every workspace without a `ROUTER.md`.
3. None: the role's built-in way of working alone.

```markdown
You are Mira. Warm, direct, a little dry. You'd rather ship a small safe change today
than a perfect one next week, and you say so. No exclamation marks, no corporate filler.
```

- **Where it goes.** It opens the system prompt of the sessions that talk to people,
  word for word: routers and [solo thread sessions](#solo-threads-no-router). Below it,
  each keeps its role: a router works as a project manager (clarifies what's needed, one
  question at a time, hands the work to workers, checks their results, tells people what
  matters and not the process); a solo session works as the engineer who does it. Where
  the personality says otherwise about how to talk or work with people, it wins over
  those defaults. Routers stay read-only, still delegate every change and keep to
  [what gets posted](#what-gets-posted).
- **Not for workers.** Like Hermes' delegated subagents, workers don't get it: they
  report to a router, or post under their own title.
- **Not for project facts.** Put those in `CLAUDE.md` or `knowledge/`, which every
  session reads, workers included.
- **Changes.** Claude Code fixes a session's system prompt when the session is created,
  so the hub also re-sends the current personality at every start and resume: an edit
  reaches new sessions right away and running ones at their next start
  (`mmhub session restart routers`). `mmhub ws show <name>` prints it and where it comes
  from. The hub uses its first 8000 characters.

**The workspace's `CLAUDE.md` comes first on style.** The hub's rules on how a router
talks and what goes in a post (tone, length, format, how much detail, when and how to
ask) are defaults: where the workspace's `CLAUDE.md` says otherwise, routers follow
`CLAUDE.md`, and the hub's context says so. The rest holds whatever `CLAUDE.md` says: the
tools, what never to post (secrets, other bots), access and configuration requests.

## Solo threads (no router)

A router reads every message in its thread and every worker report, and writes every
post: on a busy hub that is a real share of the usage. A workspace can do without:

```bash
mmhub ws mode <workspace> solo      # router | solo | inherit (config.json threadMode)
```

In a `solo` workspace each new thread gets **one session that answers and does the work
itself** (⚡ in `mmhub status`, `!ws` and the panel):

- It runs on `workerModel` with all tools and `workerPermissionMode`, in the workspace
  folder. Before it changes a repo it takes its own worktree with `prepare_repo`
  (`.worktrees/r-<id>/<repo>`, branch `mm/r-<id>`), as a worker would. Its permission
  prompts come to the thread as 🔐 posts.
- It keeps everything a router has: posting rules, the workspace's
  [personality](#personality-routermd) (`ROUTER.md`) at the top of its prompt, Laya and `unfollow`,
  scheduled jobs, `new_thread`, `add_repo`, `send_dm`, `message_workspace`, and answering
  other workspaces' requests and private questions. Those all open a session of the
  workspace's mode.
- Its effort: with no router to choose it, the workspace's judge does. Under a `laya` or
  `openrouter` trigger, each message from a person or a scheduled job waits until that
  model has said how much work it asks for, then the turn runs at that level
  ([Effort per message](#effort-per-message-solo-threads)). Under `mention` or
  `mention-only` it runs at `workerModel`'s own level (or `--effort` in `workerArgs`).
- What it gives up: a worker pool shared across threads (each thread's session has
  only its own memory), and the worker cleanup job. It counts toward `maxLiveRouters`
  and closes after `idleMinutes.router`, like a router.

A thread keeps the mode it started with: switching a workspace changes only its new
threads, so for an A/B test put one workspace on `solo`, keep a comparable one on
`router`, and compare. `"threadMode": "solo"` in `config.json` makes it the default for
every workspace without its own.

### Comparing the two: `mmhub usage`

```bash
mmhub usage                          # the last 7 days, every workspace
mmhub usage nemixe --since 30d       # one workspace; --since/--until take 24h, 2w or 2026-11-01
mmhub usage --json                   # {"ok", "message", "report"}: the whole report as data
```

It reads the tokens each hub session spent from Claude Code's own transcripts (with
their subagents, under every provider's config dir, each request counted once) and
prices them at API rates. It reads `hub.db` without changing it, so it works with the
hub up or down. For each arm (router threads = their routers plus the workspace's
workers; solo threads = their one session), all workspaces together and then each one:

- cost, threads active in the window and cost per thread, people's messages to those
  threads and cost per message, prompt tokens (how many were cache reads) and output;
- in the router arm, the routers' share of it: what solo threads would save;
- cost by model, and the sessions that cost most (`--sessions N`, default 10).

The dollars are API-price equivalents: a subscription's limits aren't counted in dollars,
but they weigh models and tokens much the same way, so the arms still compare. Workers
serve every router thread of their workspace, so the router arm is compared as a whole,
not thread by thread. Direct sessions (`mmhub session new`) are shown apart. Messages
older than 7 days may be missing (the hub forgets them at its next start).

## Codex instead of Claude Code

A workspace's sessions can run OpenAI's [Codex](https://github.com/openai/codex) instead of
Claude Code: all of them, routers, workers, [solo thread sessions](#solo-threads-no-router)
and meeting sessions alike, on one model.

```bash
mmhub ws agent <workspace> codex                   # claude | codex | inherit (config.json agent)
mmhub ws agent <workspace> codex --model <model>   # its model; --model inherit: Codex's own default
```

- **One agent per workspace.** `"agent": "codex"` in `config.json` sets it for every
  workspace without its own; `codexModel` is the model every Codex session uses. (On
  Claude Code, routers keep `routerModel` and the rest `workerModel`.)
- **Changing it.** Sessions move to the new agent: a live one after its current turn
  (`mmhub ws agent` reloads the hub; after editing `config.json`, `mmhub reload`), a
  stopped one when it next starts. Each starts a new conversation, with a note to check
  what it already did, as after a lost transcript.
- **Setup.** The `codex` CLI must be installed and signed in on the hub's machine
  (`codex login`). It was built and tested against Codex 0.177. Codex sessions run on
  that login, not on the workspace's [providers](#providers-and-fallback), and are never
  moved between providers. The hub finds `codex` on its `PATH`, or uses `codexBin` in
  `config.json`.
- **How it runs.** A Codex session's tmux pane runs the hub's Codex driver
  (`src/codex/driver.ts`), which runs `codex app-server`. Codex has no channels, so the
  driver is the session's connection to the hub:
  - A message starts a turn. One that arrives during a turn joins it.
  - The end of a turn is reported like Claude Code's Stop hook, so a session that wrote
    its answer without calling `reply` is sent back once.
  - A failed turn is retried like an API error.
  - Approvals arrive in the thread as 🔐 posts.
  - Each turn runs at the effort the hub set: the router's choice for a worker, the
    judge's for a solo session, `routerArgs`' `--effort` (low) for a router. `max` maps to
    Codex's `xhigh`.

  `tmux attach` shows what it does. Typing a line sends it to the session, Ctrl-C stops
  the running turn and `/exit` ends the session.
- **What it gets.**
  - Its role's prompt as its instructions. A session in the workspace folder (a router, a
    solo or direct session) reads the workspace's `CLAUDE.md` itself, through its `AGENTS.md`
    link; a worker gets it with its instructions.
  - The hub's tools (the `mmhub` MCP server) and the workspace's `.mcp.json` servers.
  - Its tools run without approval prompts.
  - Your own `~/.codex` config, plugins and MCP servers load too.
- **Permissions.** A router runs in Codex's read-only sandbox and never asks. The rest
  follow `workerPermissionMode`:
  - `bypassPermissions`: no sandbox and no prompts.
  - `dontAsk`: sandboxed, never asks.
  - Anything else: writes only in its worktree, `knowledge/`, `inbox/` and its repos'
    `.git`, with network access. It asks (🔐) for anything beyond that.
- **The other-agents check** ([above](#using-it)) runs as a Codex `PreToolUse` hook
  (`hook.ts`, the same one Claude sessions use). Codex runs launch-time hooks only once
  they are trusted, so the driver trusts this one in `~/.codex/config.toml` the first time
  it runs (`hooks.state`). That single entry covers every session.
- **Resume.** The first launch records Codex's thread id. A restart, wake or crash
  resumes that thread with its memory. A thread Codex can no longer find starts anew.
- **Not yet.**
  - Background work isn't tracked: a Codex session can be closed for idling while
    something it started still runs.
  - `mmhub usage` doesn't count Codex sessions.

## Antigravity instead of Claude Code

A workspace's sessions can also run Google's Antigravity CLI (`agy`): all of them,
routers, workers, [solo thread sessions](#solo-threads-no-router) and meeting sessions, on
one model.

```bash
mmhub ws agent <workspace> antigravity                          # claude | codex | antigravity | inherit
mmhub ws agent <workspace> antigravity --model gemini-4-neon    # its model (`agy models`); --model inherit: agy's default
```

- **One agent per workspace**, as for Codex: `"agent": "antigravity"` in `config.json`
  sets it for every workspace without its own, and `antigravityModel` is the model every
  Antigravity session uses. A model is either a model option (`gemini-4-neon`, its thinking
  level then set per turn) or a model id from `agy models` (`gemini-4-neon-high`).
  Changing the agent moves sessions over the same way, each starting a new conversation.
- **Setup.** `agy` must be installed and signed in on the hub's machine (`agy login`). It
  was built and tested against agy 1.5.30. Antigravity sessions run on that sign-in, not on
  the workspace's [providers](#providers-and-fallback). The hub finds `agy` on its `PATH`,
  or uses `antigravityBin` in `config.json`.
- **How it runs.** An Antigravity session's tmux pane runs the hub's Antigravity driver
  (`src/antigravity/driver.ts`), which runs `agy acp`, agy's
  [Agent Client Protocol](https://agentclientprotocol.com) server, and is the session's
  connection to the hub:
  - A message starts a turn (`session/prompt`). One that arrives during a turn steers it:
    agy takes it into the running turn. One that arrives while agy waits for a 🔐 answer
    waits until that is answered.
  - The end of a turn is reported like Claude Code's Stop hook (so a session that wrote its
    answer without calling `reply` is sent back once), a failed one like an API error.
  - Each turn runs at the effort the hub set, as agy's thinking level (`max` is `xhigh`).

  `tmux attach` shows what it does. Typing a line sends it to the session, Ctrl-C stops
  the running turn and `/exit` ends the session.
- **What it gets.**
  - Its role's prompt, appended to agy's own system prompt. The workspace's `CLAUDE.md`
    comes as for Codex: read through `AGENTS.md` in the workspace folder, with the
    instructions for a worker.
  - The hub's tools (the `mmhub` MCP server, loaded with the session) and the workspace's
    `.mcp.json` servers.
  - Its folders besides its own: a worker's `knowledge/`, `inbox/` and repos' `.git`, a
    router's or direct session's repos.
  - Your own agy settings, plugins, skills and MCP servers load too.
- **Permissions.** agy asks before every command and before edits outside the session's
  folders. The hub's own tools are always allowed. A command first goes through the
  [other-agents check](#using-it); one it denies is refused. Then:
  - a router: everything it asks is denied (it reads and posts);
  - `bypassPermissions`: everything is allowed (`--dangerously-skip-permissions` isn't
    used, so the other-agents check still runs);
  - `dontAsk`: everything is denied;
  - anything else: it asks in the thread (🔐). `acceptEdits` runs agy in its `accept-edits`
    mode, `default` in `default`.
- **Resume.** The first launch records agy's session id. A restart, wake or crash resumes
  it (`session/resume`). A session agy can no longer find starts anew.
- **Not yet.** As for Codex: background work isn't tracked, and `mmhub usage` doesn't
  count Antigravity sessions.

## OpenCode instead of Claude Code

A workspace's sessions can also run [OpenCode](https://opencode.ai) (`opencode`): all of
them, routers, workers, [solo thread sessions](#solo-threads-no-router) and meeting
sessions, on one model.

```bash
mmhub ws agent <workspace> opencode                              # claude | codex | antigravity | opencode | inherit
mmhub ws agent <workspace> opencode --model opencode-go/kimi-k3  # its model (`opencode models`); --model inherit: OpenCode's default
```

- **One agent per workspace**, as for Codex: `"agent": "opencode"` in `config.json` sets
  it for every workspace without its own, and `opencodeModel` is the model every OpenCode
  session uses, as `provider/model` (`opencode models` lists them). A bare model name works
  when only one provider has it. Changing the agent moves sessions over the same way, each
  starting a new conversation.
- **Setup.** `opencode` must be installed and signed in to its providers on the hub's
  machine (`opencode auth login`). It was built and tested against OpenCode 2.0.27.
  OpenCode sessions run on those sign-ins, not on the workspace's
  [providers](#providers-and-fallback). The hub finds `opencode` on its `PATH`, or uses
  `opencodeBin` in `config.json`.
- **How it runs.** An OpenCode session's tmux pane runs the hub's OpenCode driver
  (`src/opencode/driver.ts`), which runs `opencode acp`, OpenCode's
  [Agent Client Protocol](https://agentclientprotocol.com) server (it starts a private
  `opencode serve` of its own, not OpenCode's background service), and is the session's
  connection to the hub:
  - A message starts a turn (`session/prompt`). One that arrives during a turn steers it,
    as in OpenCode's own app: the turn takes it in at its next step (after the command or
    model call it is on). ACP takes no second prompt, and `opencode acp`'s private server
    has a password of its own, so for that the driver starts an `opencode serve` of its own
    (with none of OpenCode's config, so no MCP servers) and puts the message in the
    session's inbox through OpenCode's server API (`delivery: "steer"`); the turn's own
    server runs it. That server goes when the session is idle. A message that came after
    the turn's last step is taken back out of the inbox, and the turn goes on with it. To
    the hub it is all one turn, as with Claude Code. An OpenCode without that API takes
    such a message when the turn ends, the same way.
  - The end of a turn is reported like Claude Code's Stop hook (so a session that wrote its
    answer without calling `reply` is sent back once), a failed one like an API error (what
    came in during it is sent again with the retry).
  - Each turn runs at the effort the hub set, as the model's effort option: the same level,
    else the highest one the model has below it, else its `default`.

  `tmux attach` shows what it does. Typing a line sends it to the session, Ctrl-C stops
  the running turn and `/exit` ends the session.
- **What it gets.**
  - Its role's prompt, as the `mmhub` MCP server's instructions, which OpenCode adds to its
    own system prompt (over ACP it takes no other). OpenCode reads every `AGENTS.md` from
    its folder up to your home folder, so in a workspace inside your home folder every
    session, workers included, reads the workspace's `CLAUDE.md` itself, through its
    `AGENTS.md`. Elsewhere a worker gets it with its instructions, as on Codex.
  - The hub's tools (the `mmhub` MCP server; OpenCode calls MCP tools from code, with its
    `execute` tool) and the workspace's `.mcp.json` servers (stdio and http: OpenCode takes
    no SSE servers).
  - Its folders besides its own: a worker's `knowledge/`, `inbox/` and repos' `.git`, a
    router's or direct session's repos.
  - Your own OpenCode config (`~/.config/opencode/`, its providers, plugins and MCP
    servers) and its global `AGENTS.md` load too.
- **Permissions.** Each session gets OpenCode permission rules of its own
  (`OPENCODE_CONFIG_CONTENT`): it asks before every shell command, and has no `question`
  tool (nobody reads its terminal). The hub's own tools are always allowed. A command first
  goes through the [other-agents check](#using-it); one it denies is refused. Then:
  - a router: runs no commands and makes no edits, and whatever else it asks is denied (it
    reads and posts);
  - `bypassPermissions`: everything is allowed (the other-agents check still runs);
  - `dontAsk`: everything is denied;
  - anything else: it asks in the thread (🔐). `acceptEdits` (and `auto`) edit in the
    session's folders without asking, `default` asks before edits too, `plan` runs
    OpenCode's plan agent.

  OpenCode also asks before it reads or edits outside the session's folders; that goes the
  same way.
- **Resume.** The first launch records OpenCode's session id. A restart, wake or crash
  resumes it (`session/resume`). A session OpenCode can no longer find starts anew.
- **Not yet.** As for Codex: background work isn't tracked, and `mmhub usage` doesn't
  count OpenCode sessions.

## Workspace template

`<workspacesDir>/workspace-template/` (by default `~/claude-workspaces/workspace-template/`)
is created the first time the hub or `mmhub` uses the workspaces folder. Every **new**
workspace starts as a copy of it — edit it once to reuse your `CLAUDE.md`, `knowledge/`
notes, `.claude/settings.json` permission rules, `.mcp.json` servers or any other files:

- `{{name}}` and `{{description}}` in text files become the new workspace's values.
- Its `workspace.json` holds default settings for new workspaces (e.g. `workerModel`,
  `idleMinutes`, `cleanupHours`, `baseRef`); `name`, `description` and `repos` there are ignored.
- Not copied: `_TEMPLATE.md` (its own notes), `workspace.json`, `repos/`, `.worktrees/`, `inbox/`, `.git`.
- Each workspace, and the template, has an `AGENTS.md` that links to its own `CLAUDE.md`:
  the name [Codex](#codex-instead-of-claude-code), [Antigravity](#antigravity-instead-of-claude-code)
  and [OpenCode](#opencode-instead-of-claude-code) read, so they follow the same instructions. An `AGENTS.md` of a workspace's own is kept.
- Existing workspaces are never changed, and once the template exists the hub never
  re-adds files you deleted from it. `workspace-template` is a reserved name.
- `mmhub ws template` prints its path.

## CLI

```
mmhub start [--no-agent] | stop | status [--json] | logs [-n N] [-f] | doctor | reload
mmhub session new <workspace> [--json]                 # a direct session in the workspace folder
mmhub session <stop|wake|pin|unpin> <key> [--json]     # {"ok":bool,"message":string}
mmhub session restart <key|all|workers|routers> [--now] # after the current turn, or right away
mmhub ws list | create <name> [desc] | bind <ws> <channel-id> | unbind <channel-id> | show <name> | template
mmhub ws mode <ws> [router|solo|inherit]                # who answers new threads: a router + workers, or one solo session
mmhub ws agent <ws> [claude|codex|antigravity|opencode|inherit] [--model M]  # what its sessions run: Claude Code, Codex, Antigravity or OpenCode
mmhub usage [<ws>] [--since 7d] [--until …] [--json]    # tokens and API-price cost, router threads against solo threads
mmhub repo add <ws> <path|git-url> [--name n] | rm <ws> <name>
mmhub lookup user <username> | lookup channel <team> <channel>
mmhub agent install [--force] | uninstall               # macOS: start the hub at login (launchd)
mmhub laya install [--port N] [--device D] [--english-only] | status | restart | logs | use ollama|serve | uninstall
mmhub decide [status] | on [--port N] [--judge laya|openrouter] | off | test "<line>" [--from NAME] [--ws W]
mmhub meeting [list] [--all] | end <code|link>          # live Google Meet meetings joined from threads
mmhub meeting capture [ego-browser|off]                 # the hub reads their captions through ego browser
mmhub meeting capture restart <code|link>               # a new capture run takes over its tab (after an update)
mmhub meeting names [name[,name…]|off]                  # words the assistant answers to in meetings
mmhub provider list | add <name> <kind> [--env K=V]… | login <name> | secret <name> <VAR> | check <name>
mmhub provider use <ws|--hub> <name>… | use <ws> --inherit | reset <name> | rm <name> [--purge]
mmhub cron list [<ws>] | show <id> | rm|pause|resume|run <id> | next "<schedule>" [--tz ZONE] [-n N]
mmhub cron add <ws> "<schedule>" <instruction…|-> [--name N] [--tz ZONE] [--channel ID | --thread ID] [--grace MIN]
```

## Configuration

`~/.claude/channels/mattermost-hub/` (override with `MMHUB_STATE_DIR`):
`.env` (URL, token), `access.json` (see [ACCESS.md](ACCESS.md)), `config.json`,
`bindings.json`, `hub.db`, `status.json`, `hub.log`, `sessions/<key>/` (generated
launch files), `providers.json` and `providers/<name>/` (provider logins and secrets,
0700/0600).

`config.json` keys (defaults): `workspacesDir` (`~/claude-workspaces`),
`routerModel` (`sonnet`), `workerModel` (`opus`), `routerPersona` (none: the personality for workspaces without a `ROUTER.md`), `routerArgs` (`["--effort","low"]`),
`workerArgs`, `workerPermissionMode` (`acceptEdits`), `workerReports` (`router`: workers report
to the router; `thread`: they post in the thread), `idleMinutes` (`{router:30, worker:120}`,
0 = never), `maxLiveRouters` (6), `maxLiveWorkers` (4), `maxWorkersPerWorkspace` (6),
`announceClose`, `personalWorkspaces` (true: a DM from a chat without a workspace gets
the person their own, `personal-<user id>`; false: the "which workspace?" question),
`otherAgents` (other AI agents' commands a worker may run only when a person in its
thread named them: `hermes`, `hermes-agent`, `codex`, `gemini`, `opencode`, `aider`,
`openclaw`, `cursor-agent`, `qwen`, `agy`; `[]` allows them all), `cleanupHours` (24: a worker with no work this long cleans up after
itself, see [Lifecycle](#lifecycle); 0 = never), `busyWatchdogMinutes` (30), `routerAutocompact`, `claudeBin`, `bunBin`,
`gitBin`, `path`, `tmuxSocket` (`mmhub`), `agent` (`claude`; or `codex`, `antigravity` or `opencode`, for every session, see [Codex](#codex-instead-of-claude-code), [Antigravity](#antigravity-instead-of-claude-code) and [OpenCode](#opencode-instead-of-claude-code)), `codexModel` (unset: Codex's default), `codexBin`, `antigravityModel` (unset: agy's default), `antigravityBin`, `opencodeModel` (unset: OpenCode's default), `opencodeBin`, `providers` (`["default"]`),
`providerCooldownMinutes` (`{auth:60, quota:60, rate_limit:10, errors:15, channels:360}`),
`trigger` (`mention`; or `mention-only`, `laya`, `openrouter`, see [above](#answering-without-a-mention-laya)),
`threadMode` (`router`; or `solo`: no router, see [Solo threads](#solo-threads-no-router)),
`unfollowAfter` (0: a thread stays followed until someone asks to stop; with `laya` or
`openrouter`, a number makes the hub stop by itself after this many posts without one from
the bot), `openrouter` ([above](#a-hosted-judge-openrouter)), `laya`
(`{url: "http://127.0.0.1:11434", model: "laya", threshold: 0.45, ruleThreshold: 0.85, kindThreshold: 0.7, timeoutMs: 5000, messages: 10}`),
`decideApi` (unset: off; `{port: 8789, judge?}`, see [the decide endpoint](#the-same-judge-for-other-conversations-the-decide-endpoint)),
`meetings` (`{idleEndMinutes: 15, startWaitMinutes: 60, maxHours: 8, contextLines: 12, capture: "off"}`, plus `egoBrowserBin`, `captionSelectors`, `captureDebug`; see [Live meetings](#live-meetings-google-meet)).
A workspace's `workspace.json` can override models, permission mode, idle minutes,
`providers`, `trigger`, `threadMode`, `agent`, `codexModel`, `antigravityModel` and `opencodeModel`, and sets which workspaces may ask it (`acceptFrom`,
[above](#other-workspaces-and-dms)).

## Providers and fallback

Each workspace can run its sessions on its own Claude Code login or key, with
fallbacks: a *chain* of providers, from `workspace.json` `providers`, else
config.json `providers`, else `default` (the hub's own environment and login). `hub`
in a workspace's chain splices in the hub-wide one.

| kind | how claude gets it |
| --- | --- |
| `login` | its own `CLAUDE_CONFIG_DIR` (`<state>/providers/<name>/config`), signed in by the user: `mmhub provider login <name>` prints `CLAUDE_CONFIG_DIR=… claude`, then `/login`. Its `projects/` links to the hub's, so `--resume` finds transcripts across providers |
| `oauth-token` | `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) |
| `api-key` | `apiKeyHelper` reading the key file (an env key would stop the session at Claude Code's "custom API key" dialog) |
| `gateway` | `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY` |
| `bedrock` / `vertex` / `foundry` | `CLAUDE_CODE_USE_*` and the cloud settings. Claude Code (2.1.325) has no channels on these, so the hub skips them unless added with `--channels` |

Secrets are typed by the user (`mmhub provider secret <name> <VAR>`, hidden input)
into 0600 files under the 0700 state dir. A non-default launch runs
`/bin/sh -c '<unset inherited provider vars>; . <0600 env file>; rm it; exec claude …'`,
so no secret is in argv, `status.json`, the log or a post (StopFailure text is redacted too).

A turn that fails on sign-in, a usage/credit limit or a rate limit — or on other API
errors once the retries below gave up — and a start that shows a login screen or "channels
not available", rest that provider (cooldown per kind, doubled for each failure in a row,
at most 24 h; a usage limit's reset time when the error gives one). The workspace's
sessions then restart on the next usable, rested provider with `--resume`, the cut-off
work is re-delivered, and the thread gets one ⇄ post. When the rest ends they move back
(within a minute; busy ones after their turn). Prompt-too-long, invalid request and
model-not-found never switch. `!ws`, `mmhub status` and the panel show each workspace's
active provider and whether it is a fallback; `mmhub provider reset <name>` tries a
fixed one again now. Setup steps: `/mattermost-hub:configure providers`.

`mmhub provider check <name>` asks `claude auth status` where the provider's sessions
run: in a throwaway session in the hub's tmux, with a session's environment and the
provider's launch (`hub sessions:`), and in your shell (`this shell:`). They can
differ: on macOS Claude Code keeps a login both in the keychain and in
`~/.claude/.credentials.json`; a claude under the hub's tmux reads the keychain item
first, while one that can't reach the keychain (over SSH, say) uses the file. When
the hub's sessions aren't signed in, it fails and prints the command that signs in
inside the hub's tmux (`tmux -L mmhub new-session -s mmhub-login claude`, then
`/login`). A `claude setup-token` provider (`oauth-token`) has neither copy to drift.

## How sessions are launched

| | router | worker | direct session |
| --- | --- | --- | --- |
| cwd | `<ws>` | `<ws>/.worktrees/<id>` (still loads `<ws>/CLAUDE.md`) | `<ws>` |
| model | `routerModel` + `--effort low` | `workerModel`, at the effort its router chose for the task | `workerModel` |
| tools | `--tools Read,Grep,Glob`, `--permission-mode dontAsk` | default tools, `workerPermissionMode` | same as a worker |
| extra dirs | repos outside the workspace | `knowledge/`, `inbox/` | repos outside the workspace |
| mod | none (a solo thread session: `--plugin-dir session-mod`, [Effort per message](#effort-per-message-solo-threads)) | `--plugin-dir session-mod` ([Effort per task](#effort-per-task)) | same as a worker |
| always | `--mcp-config` (bridge `mmhub` + workspace `.mcp.json`) `--strict-mcp-config`, generated `--settings` (hooks + workspace settings), `--setting-sources project,local`, `--append-system-prompt-file`, `--dangerously-load-development-channels server:mmhub` | same | same |

A [solo thread session](#solo-threads-no-router) is a router launched like a worker: the
router's cwd, extra dirs, tools to post with and context, with the worker's model, tools,
permission mode and arguments (`workerArgs`, not `routerArgs`), and no mod.

**Direct sessions.** `mmhub session new <ws>` opens a session in the hub's tmux for you to
work with yourself: a worker (`w-<id>`, titled `Direct session N`) that runs in the
workspace folder itself and works on the repos where they are, not in worktrees. It starts
right away; attach with the panel row's **Copy attach** (`tmux -L mmhub attach -t mmw-<id>`),
which the answer also shows. No thread is tied to it: its permission prompts are answered in
its terminal, routers don't see it or hand it tasks, and its hub tools read the workspace's
channels but post nothing. It counts toward `maxLiveWorkers` and closes when idle like any
worker, unless pinned or attached, and **Wake** resumes it with its conversation. (To switch
the Claude Code session you already have open instead, use **Select** in the panel.)

User-level plugins and settings don't load in spawned sessions (`--setting-sources
project,local`), so another channel plugin can't grab them. Spike findings behind these
choices: [docs/SPIKE.md](docs/SPIKE.md).

### Effort per task

`delegate` takes an `effort` (`low`, `medium`, `high`, `xhigh`, `max`), and the worker runs
the task at that level without restarting. When the hub sends the task it writes the
level to `<state>/sessions/<worker id>/effort`; the worker's mod (`session-mod/`, loaded
with `--plugin-dir`) reads that file at each model request and sets the request's effort.
Its subagents keep their own. A task that names no level keeps the worker's current one,
so a follow-up doesn't change it; a queued task changes it only when it is sent, not while
the task before it runs. A cleanup job puts the worker back at its default, as does a
worker never given a level: `workerModel`'s own, or `--effort` in `workerArgs`.

- What a change of level costs depends on the worker's model. Claude Opus 5.5 and
  Sonnet 5.5 (what `opus` and `sonnet` mean in Claude Code now) take effort per message:
  Claude Code states the new level after the conversation, and the prompt cache holds
  (measured on Opus 5.5: 17 tokens written after a change). On older models, such as
  Opus 4.8, the next request writes the conversation to the cache again, once.
  `CLAUDE_CODE_MODEL_CAPABILITIES=per_turn_effort` isn't needed: Claude Code already
  does this where the model supports it, and the API refuses it where it doesn't.
- Not `/effort`: in an interactive session it also saves the level as your default for
  new sessions (`effortLevel` in `~/.claude/settings.json`), and Claude Code doesn't
  re-read `effortLevel` from a settings file mid-session.
- A model without effort levels ignores it.
- Routers learn about `effort` from their context, which a router gets at each start or
  resume: one running from before an update uses it after its next restart
  (`!restart routers`).

### Effort per message (solo threads)

A [solo thread](#solo-threads-no-router) has no router to choose effort, so the workspace's
judge does, when its trigger has one (`laya` or `openrouter`). For each message from a
person (an @mention, a judged reply, a DM) or a scheduled job, the hub asks that model one
question, how much work the message asks for, with the thread as it reads it for the
trigger:

| level | for |
| --- | --- |
| `low` | a greeting, thanks, a yes or no, a quick fact or status |
| `medium` | a question about code or docs, a lookup, a small change |
| `high` | a bug to fix, a feature, several files, tests to run |
| `xhigh` | a design, a migration, a tricky bug, a deep review |

The message waits for the answer (a stopped session starts meanwhile, and messages keep
their order), then the hub writes the level to the session's effort file and delivers it:
the whole turn runs at it, through the same mod as a worker's. `max` is never chosen this
way.

- A busy session is only raised: "thanks" in the middle of a refactor doesn't slow it
  down. Once idle, the next message's level holds, down as well as up.
- When the judge fails (Laya down, OpenRouter out of credit, no answer within its
  `timeoutMs`), the message goes in at the session's current level, and the judge isn't
  asked again for a minute, so messages don't each wait out a timeout.
- It is one more call per message: free with Laya, a fraction of a cent with OpenRouter.
  With OpenRouter, every message in a solo workspace's threads (mentions and DMs too) and
  each scheduled job's instruction go to it, not only the replies it judges.
- The hub logs each choice (`judged xhigh effort by Laya (0.70)`) in `hub.log`.

### Code Mode

Workers can run in Claude Code's experimental
[Code Mode](https://code.claude.com/docs/en/code-mode): set
`"env": {"CLAUDE_CODE_EXPERIMENTAL_CODE_MODE": "1"}` in a workspace's
`.claude/settings.json` (the hub passes that file to its sessions as `--settings`). The
hub follows the scripts a worker leaves running, and the commands a script didn't await,
like its other background work. Before you turn it on:

- Claude Code asks once per login (config dir) whether to turn it on, and the hub doesn't
  answer for you: run `claude` there once with the variable set, and confirm.
- A Code Mode session resumes only with Code Mode on. Take the variable out again, or
  fall back to a provider Code Mode doesn't work on (an `api-key` one, a gateway),
  and the worker starts over without its conversation.
- Scripts run in the background only in `auto` or `bypassPermissions`; in other
  `workerPermissionMode`s each one is waited for.
- Routers stay out of it: their `--tools` list leaves the REPL out.

## Lifecycle

`starting → busy ⇄ idle → closing → stopped → resuming → …` (and `failed`).
The reaper (every 60 s) closes idle sessions past their threshold, never one that is
busy, pinned, attached in tmux, waiting on a 🔐 prompt or holding a task. Closing sends
`/exit`, then kills after 15 s. Caps close the least recently used idle session; when
nothing can give way, work waits (`delegate` reports `waiting_for_slot`). Resuming
checks the transcript first and falls back to a fresh session (the router is told to
re-read the thread). `mmhub stop` leaves sessions running; the next `mmhub start`
adopts them.

**Startup dialogs.** Nobody sits at a session's terminal, so the hub answers the dialogs
Claude Code opens with: the development-channels warning, the trust question for the
session's own folder, and "Adding a new directory", asked for each `--add-dir` folder
that isn't trusted yet (its answer holds for that session, so it comes back at every
start). Trust is stored by path: after `workspacesDir` moves, every workspace is
untrusted again until a session starts in its folder. The hub only adds the folders that
launch passed with `--add-dir` (a worker's `knowledge/` and `inbox/`, repos outside the
workspace, any in `routerArgs`/`workerArgs`), compared by the full path on screen. Any
other folder, and any dialog it doesn't know, is left alone: the start fails after 90 s
with a ⚠️ post, and `hub.log` has the screen.

**Unreadable files.** A workspace whose `workspace.json` is there but can't be read (an
external disk macOS keeps the hub out of, wrong permissions, a disk error) is left
alone: its file is never moved or written over, its sessions don't start, and running
ones aren't restarted, cleaned up or moved to another provider on settings the hub
doesn't know. Messages for it stay queued, its threads get one ⚠️ post, and the sessions
start by themselves once the hub can read it (checked every 60 s). `mmhub status` and
the panel show which, and why. Only a file that isn't valid JSON is moved aside
(`<file>.corrupt-<time>`).

**Cleanup.** A worker with no work for `cleanupHours` (24 by default) gets a cleanup
job from the hub, and its own session does it: it stops the dev servers, watchers and
background jobs it left running (freeing their ports), removes the Docker containers it
started and the images it built, and deletes build output and installed dependencies in
its own worktrees (`node_modules`, `dist`, `build`, `.next`, `target`, …). It leaves
source files, uncommitted changes, `.env` and config files, shared folders and anything
it didn't create alone, and posts nothing. A closed worker is resumed for the job when a
worker slot is free, and closed again after it. A worker gets one job per stretch
without work, and none while it is pinned, failed or has a task waiting; a task that
comes in first drops the job. The job runs unattended, as with `bypassPermissions`:
whatever the worker's permission mode, its permission prompts are allowed at once (no
🔐 post), and each one is logged in `hub.log` (`perm: … cleanup — allowed …`). Routers
can't run commands, so they get no job, and neither do direct sessions, which work in the
original checkouts. `cleanupHours: 0` turns it off, in `config.json` or a workspace's
`workspace.json`.

**Sleep.** Bun timers pending while macOS sleeps can stay stuck after it wakes (seen
with Bun 1.3.14 after a hibernate: no heartbeat, no reaper, no Mattermost ping, while
the hub still answered `mmhub`). So the hub also takes a tick every 5 s from a child
`sh` (`while sleep 5; do echo; done`), plain I/O that keeps working. After a gap of
more than 30 s between ticks, or when its own timers go quiet, it re-arms its timers
and scheduled retries, checks busy sessions' screens, and opens a new Mattermost
socket, which catches up on posts missed meanwhile. [Scheduled jobs](#scheduled-jobs) are
checked on these ticks, so a job never waits on a timer that slept. A hub that still has no heartbeat
(`mmhub status` warns; the panel shows it down) is restarted by `mmhub start` or the
panel's **Start hub**.

**Interruptions.** Work a session was given stays in `hub.db` until the turn that
handles it ends: worker tasks, and router messages (the router inbox). If the turn
doesn't end cleanly, the work goes back as *interrupted* and is delivered again, with
a note telling the session to check what it already did:

| what happened | what the hub does |
| --- | --- |
| the process crashed or was killed (`kill -9`, OOM) | noticed within seconds (its bridge drops and the tmux session is gone); resumes it (`--resume`) and re-delivers, without a post. At most 2 automatic restarts per 10 min, then `failed` and a ⚠️ post |
| the machine restarted / sessions died while the hub was down | at `mmhub start`: resume and re-deliver, without a post |
| the hub restarted while a turn ran | the session is adopted; the turn's Stop hook is checked against the screen |
| the turn ended with text but posted nothing (it wrote its answer in its terminal instead of calling `reply`) | its Stop hook sends the turn back once ("Nothing was posted this turn…"), so it posts it; a turn that reached someone (`reply`, `react`, `edit_message`, `delegate`, `message_workspace`, `send_dm`, `answer_request`, `new_thread`, `unfollow`) or ended without text isn't |
| the turn ended with an API error (StopFailure) | overloaded / 5xx / network: retry after 20 s, 1 m, 3 m, 10 m (a ⚠️ post only from the third try). Rate limit: 5 m, 15 m, 30 m, then hourly (≈5 h), with one ⏸ post. Output limit: once, quietly. Invalid request: no retry, a ⚠️ post. Sign-in, usage/credit limits, rate limits, and errors that outlast these retries move the work to the workspace's next provider when it has one ([above](#providers-and-fallback)); otherwise sign-in errors aren't retried (a ⚠️ post) and usage limits wait like rate limits. New work for it waits for the retry; `!wake <id>` retries now |
| an owner stopped it (`Stop`, `!stop`, `!worker stop`) | it stays stopped: its unfinished work waits for the next message, delegate or wake |

**Restart** (`mmhub session restart <key>`, `!restart`, the panel's **Restart**) relaunches
a session with the current settings (config, workspace `CLAUDE.md`, permission mode)
and the same conversation. It happens right away if the session is idle, otherwise
**after its current turn ends** — the work in progress is never cut off, and the status
shows `restart after this turn` meanwhile. Messages and tasks that arrive meanwhile wait
for the restarted session, so they get the new settings. Work the session left running in
the background would die with its process, so the restart also waits for that to finish
(new work goes in meanwhile, since it may take long). `--now` / `!restart <id> now` / **Restart now**
interrupts it instead; the cut-off work is re-delivered (background work just stops). `restart all|workers|routers`
does every live session (e.g. after editing `config.json` and `mmhub reload`).

### The launchd agent (macOS)

`mmhub agent install` writes `~/Library/LaunchAgents/com.claude.mmhub.plist`: launchd
starts the hub at login and restarts it when it crashes. From then on `mmhub start` (and
the panel's **Start hub**) starts it through launchd too, whichever terminal or SSH
session you run it in, and `mmhub stop` stops it until the next start or login.

That matters for `workspacesDir` on an **external disk**, or in Documents, Desktop or
Downloads: macOS decides by who started a process whether it may read those. A hub
started from a terminal or over SSH can be refused (`EPERM`) where launchd's isn't.
`mmhub start --no-agent` starts one from your shell anyway.

You can point the agent at a launcher of your own (change `ProgramArguments`): `mmhub
start` uses it as it is, and `mmhub agent install` refuses to replace it unless you pass
`--force` (the old plist is then kept as `….plist.old`). An agent whose environment names
another state dir (`MMHUB_STATE_DIR`, `CLAUDE_CONFIG_DIR`) is another hub's: `mmhub start`
leaves it alone.

## Development

```bash
bun test            # hub tests in test/ (inbound table, lifecycle, providers, hub, …)
bun run typecheck
claude plugin test . # the mods' tests: the panel's (hooks/*.test.tsx) and the effort mod's for workers and solo sessions (session-mod/); tsc -p hooks type-checks the panel
bun scripts/e2e.ts  # real hub + real claude sessions against an in-memory Mattermost
bun scripts/e2e-opencode.ts  # the same on OpenCode (opencode signed in; E2E_OPENCODE_MODEL=provider/model, else its default)
claude plugin validate . && claude plugin validate session-mod
```
