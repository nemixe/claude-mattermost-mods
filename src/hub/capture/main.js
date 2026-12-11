// Capture of one Google Meet meeting's live captions for the Mattermost hub.
// capture.ts writes this file (tracker.ts before it, CONFIG filled in) and runs it with
// `ego-browser nodejs < file` in the tmux session mmhub-meet-<code>. It runs in
// ego-browser's embedded Node runtime: taskSpace() and the Page API are its globals,
// and the browser is the user's own ego profile, signed in to their Google account.
//
// It joins with microphone and camera off, turns captions on, sends each caption to the
// hub once it settles (tracker.ts), reports how it is going (POST …/status), and stops
// when the meeting ends: the page says so (left, removed, call ended), its tab is gone,
// or the hub ended it (leave_meeting, no captions for a while). Then it leaves the call
// and closes its task space.

const CFG = /*CONFIG*/null

const log = (...a) => console.log(new Date().toISOString(), ...a)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const base = `/v1/meetings/${CFG.code}`

// The hub started a newer run of this capture (this one outlived its tmux session):
// stop quietly, leaving the call and the tab to it.
let superseded = false

async function api(method, path, body) {
  try {
    const r = await fetch(CFG.api + path, {
      method,
      headers: { authorization: `Bearer ${CFG.key}`, 'content-type': 'application/json', 'x-mmhub-capture-run': String(CFG.run) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    })
    if (r.status === 409) superseded = true
    return { status: r.status, j: await r.json().catch(() => ({})) }
  } catch (e) {
    log('hub unreachable:', e && e.message)
    return { status: 0, j: {} }
  }
}

let lastReport = ''
async function report(state, detail = '') {
  if (`${state} ${detail}` === lastReport) return
  lastReport = `${state} ${detail}`
  log('status:', state, detail)
  await api('POST', `${base}/status`, { state, detail })
}

async function hubEnded() {
  const r = await api('GET', base)
  return superseded || r.status === 404 || r.j.status === 'ended'
}

// ---------------------------------------------------------------- the page (runs in Meet)

const LOOK = p => {
  const re = s => new RegExp(s, 'i')
  const P = Object.fromEntries(Object.entries(p).map(([k, v]) => [k, re(v)]))
  const visible = el => !!(el.offsetParent || el.getClientRects().length)
  const buttons = [...document.querySelectorAll('button, [role="button"]')].filter(visible)
  const label = el => `${el.getAttribute('aria-label') || ''} ${el.getAttribute('data-tooltip') || ''}`.trim()
  const text = el => (el.innerText || el.textContent || '').trim()
  // Buttons drawn with an icon: the icon's name is the first line of their text.
  const last = el => text(el).split('\n').pop().trim()
  const mark = (el, name) => { if (el) el.setAttribute('data-mmhub-act', name); return !!el }
  document.querySelectorAll('[data-mmhub-act]').forEach(el => el.removeAttribute('data-mmhub-act'))
  const body = (document.body && document.body.innerText) || ''
  const leave = buttons.find(b => P.leave.test(label(b)))
  const menu = buttons.find(b => P.captionsMenu.test(label(b)))
  const out = {
    url: location.href,
    signIn: /accounts\.google\.com/.test(location.host) || (!!buttons.find(b => P.signIn.test(text(b))) && !buttons.find(b => P.join.test(text(b)))),
    inCall: !!leave,
    joinable: mark(buttons.find(b => P.join.test(text(b))), 'join'),
    // Already in this call as the same account (on another device): companion mode (no
    // sound either way), else join here too; never "switch here", which ends the other.
    companion: mark(buttons.find(b => P.companion.test(last(b))), 'companion'),
    joinHere: mark(buttons.find(b => P.joinHere.test(last(b))), 'joinHere'),
    otherWays: mark(buttons.find(b => P.otherWays.test(`${label(b)} ${last(b)}`)), 'otherWays'),
    // An explainer over the page ("Switch the call here" and the like) that only closes.
    notice: mark(!leave && buttons.find(b => b.closest('[role="dialog"]') && P.notice.test(text(b))), 'notice'),
    continueWithout: mark(buttons.find(b => P.continueWithout.test(text(b))), 'continue'),
    micOn: mark(buttons.find(b => P.micOff.test(label(b))), 'mic'),
    camOn: mark(buttons.find(b => P.camOff.test(label(b))), 'cam'),
    // Newer Meet keeps the captions switch in a menu: open it, then the switch shows.
    captionsOn: !!buttons.find(b => P.captionsOff.test(label(b))) || (!!menu && menu.getAttribute('aria-pressed') === 'true'),
    captionsOff: false,
    captionsMenuOpen: !!menu && menu.getAttribute('aria-expanded') === 'true',
    waiting: P.waiting.test(body),
    ended: !leave && P.ended.test(body),
    endText: '',
  }
  mark(leave, 'leave')
  // The meeting's chat: the button that opens it, its box and send button.
  const box = [...document.querySelectorAll('textarea')].filter(visible).find(t => P.chatBox.test(`${t.getAttribute('aria-label') || ''} ${t.getAttribute('placeholder') || ''}`))
  out.chatBox = mark(box, 'chatBox')
  out.chatDisabled = !!box && (box.disabled || box.getAttribute('aria-disabled') === 'true')
  out.chatOpen = mark(!box && buttons.find(b => P.chatOpen.test(label(b))), 'chatOpen')
  out.chatSend = mark(buttons.find(b => P.chatBox.test(label(b))), 'chatSend')
  // The lobby: the badge that says people wait (it opens the list), and their Admit buttons.
  const badge = buttons.find(b => P.lobby.test(text(b)))
  out.lobbyBadge = badge ? text(badge).replace(/\s+/g, ' ') : ''
  out.lobbyOpen = mark(badge, 'lobby')
  // Presenting: Meet's share button, and how it reads while this browser presents.
  out.presentBtn = mark(buttons.find(b => P.present.test(label(b))), 'present')
  out.presenting = !!buttons.find(b => P.presenting.test(label(b)))
  out.stopPresent = mark(buttons.find(b => P.stopPresent.test(last(b))), 'stopPresent')
  out.waitingNames = buttons.filter(b => P.admitText.test(text(b)) && P.admitLabel.test(label(b))).map(b => label(b).replace(P.admitLabel, '').trim()).filter(Boolean)
  if (!out.captionsOn) out.captionsOff = mark(buttons.find(b => P.captionsOn.test(label(b))) || menu, 'captions')
  if (out.ended) {
    const h = document.querySelector('h1, [role="heading"]')
    out.endText = (h ? text(h) : (body.match(P.ended) || [''])[0]).slice(0, 120)
  }
  return out
}

const PATTERNS = {
  join: '^(join now|ask to join|join|gabung sekarang|bergabung sekarang|minta (untuk )?bergabung|gabung)$',
  continueWithout: 'continue without (microphone|camera|mic)|lanjutkan tanpa',
  micOff: 'turn off microphone|matikan mikrofon',
  camOff: 'turn off camera|matikan kamera',
  captionsOn: 'turn on captions|aktifkan (teks|subtitel)',
  captionsOff: 'turn off captions|nonaktifkan (teks|subtitel)',
  captionsMenu: '^(captions (and|&) translations?|teks dan terjemahan|subtitel dan terjemahan)$',
  leave: 'leave call|end call|tinggalkan panggilan|keluar dari panggilan|tutup panggilan|akhiri panggilan',
  signIn: '^(sign in|login|masuk)$',
  companion: '^(use companion mode|gunakan mode pendamping)$',
  joinHere: '^(join here too|bergabung juga di sini|gabung juga di sini)$',
  otherWays: 'other ways to join|cara lain untuk bergabung',
  notice: '^(ok|oke|got it|mengerti|dismiss|tutup)$',
  // "… - New messages" is added while there are unread ones.
  chatOpen: '^(chat with everyone|chat dengan semua orang)',
  lobby: '\\d+ (tamu menunggu|orang menunggu|guests? waiting|people waiting|waiting to join)',
  admitText: '^(izinkan|admit)$',
  admitLabel: '^(izinkan|admit) ',
  chatBox: '^(send a message|kirim pesan)',
  present: '^(present now|share screen|bagikan layar|presentasikan sekarang)$',
  presenting: 'you are presenting|sedang memberikan presentasi|anda sedang mempresentasikan',
  stopPresent: '^(stop presenting|hentikan presentasi)$',
  waiting: 'asking to be let in|waiting for the host|someone in the call will let you in|meminta izin|menunggu (host|tuan rumah|seseorang)',
  ended: "you left the meeting|you've left the meeting|the call has ended|call ended|you've been removed|you were removed|you can't join this (video )?call|meeting has ended|anda telah keluar|anda keluar dari rapat|panggilan telah berakhir|anda telah dikeluarkan|tidak dapat bergabung",
}

const CAPTIONS = sel => {
  const q = (root, s) => { try { return root.querySelector(s) } catch { return null } }
  const qa = (root, s) => { try { return [...root.querySelectorAll(s)] } catch { return [] } }
  let region = sel.region ? q(document, sel.region) : null
  if (!region) region = qa(document, '[role="region"][aria-label]').find(e => /caption|subtitle|teks|subtitel|transkrip/i.test(e.getAttribute('aria-label') || ''))
  if (!region) return { found: false, blocks: [] }
  window.__mmhubN = window.__mmhubN || 0
  let blocks
  if (sel.block) blocks = qa(region, sel.block)
  else {
    let box = region
    while (box.children.length === 1) box = box.children[0]
    blocks = [...box.children]
  }
  const out = []
  let last = window.__mmhubLastSpeaker || ''
  for (const b of blocks) {
    if (!(b instanceof HTMLElement) || b.matches('button, [role="button"]')) continue
    let speaker = '', text = ''
    if (sel.speaker || sel.text) {
      speaker = ((sel.speaker && q(b, sel.speaker)) || {}).innerText || ''
      text = ((sel.text && q(b, sel.text)) || {}).innerText || ''
    } else {
      // Meet draws a header (photo and name) above what was said. Between utterances the
      // words are blank: then the block has the name only, which is not a caption.
      const head = [...b.children].find(ch => ch.querySelector('img'))
      if (head) {
        speaker = (head.innerText || '').trim()
        text = [...b.children].filter(ch => ch !== head).map(ch => ch.innerText || '').join(' ').trim()
      } else {
        const lines = (b.innerText || '').split('\n').map(s => s.trim()).filter(Boolean)
        if (lines.length >= 2) { speaker = lines[0]; text = lines.slice(1).join(' ') }
        else if (lines.length === 1) text = lines[0]
      }
    }
    if (!text.trim()) continue
    if (speaker) last = speaker
    else speaker = last
    if (!b.dataset.mmhubId) b.dataset.mmhubId = String(++window.__mmhubN)
    out.push({ id: b.dataset.mmhubId, speaker, text })
  }
  window.__mmhubLastSpeaker = last
  return { found: true, blocks: out }
}

// The meeting's chat as Meet draws it: messages (div[data-message-id]) in groups whose
// first child is a header, "name, time" for others and the time alone for this browser.
const READ_CHAT = () => {
  const time = /^\d{1,2}[.:]\d{2}/
  const out = []
  const ids = new Set()
  for (const m of document.querySelectorAll('div[data-message-id]')) {
    const id = m.getAttribute('data-message-id')
    if (!id || ids.has(id)) continue
    ids.add(id)
    let sender = null
    for (let g = m.parentElement, i = 0; g && i < 6; g = g.parentElement, i++) {
      const head = g.firstElementChild
      if (!head || head.contains(m)) continue
      const lines = (head.innerText || '').split('\n').map(x => x.trim()).filter(Boolean)
      if (lines.length && lines.some(l => time.test(l))) { sender = lines.filter(l => !time.test(l)).join(' '); break }
    }
    const body = m.querySelector('[jsname="dTKtvb"]') || m
    const copy = body.cloneNode(true)
    copy.querySelectorAll('button, [role="button"]').forEach(b => b.remove())
    const text = (copy.textContent || '').replace(/\s+/g, ' ').trim()
    if (text) out.push({ id, sender, text })
  }
  return out
}

// ---------------------------------------------------------------- the run

const task = await taskSpace(CFG.space)
const page = (await task.pages())[0] ?? task.page('p1')
log(`capture of ${CFG.url} in task space ${task.spaceId}, page ${page.label}`)

const look = async () => {
  try {
    return await page.evaluate(LOOK, PATTERNS)
  } catch (e) {
    log('look failed:', e && e.message)
    return undefined
  }
}
const click = async (name, what) => {
  try {
    await page.click(`[data-mmhub-act="${name}"]`, { label: what })
    return true
  } catch (e) {
    log(`click ${name} failed:`, e && e.message)
    return false
  }
}

let endReason = ''   // the page or the tab ended it: tell the hub
let hubDone = false  // the hub ended it: leave the call

async function finish() {
  // Another run's start reloads this tab, which looks like being out of the call: ask the
  // hub first, so a replaced run neither ends the meeting nor closes the tab it shares.
  if (!superseded) await api('GET', base)
  if (superseded) {
    log('done: a newer run of this capture took over')
    return
  }
  if (endReason) await api('POST', `${base}/end`, { reason: endReason })
  await closePresentation()
  if (hubDone || endReason) {
    const s = await look()
    if (s && s.inCall) await click('leave', 'leave the call')
  }
  try {
    await task.finish({ keep: [] })
  } catch (e) {
    log('finish failed:', e && e.message)
  }
  log('done:', endReason || (hubDone ? 'the hub ended the meeting' : 'stopped'))
}

// ---- join, or take over the tab an earlier run left in the call (no reload: the
// capture stays in the meeting, and what it already sent is not sent again)
const before = await look()
const adopted = !!(before && before.inCall && before.url.includes(CFG.code))
if (adopted) log('took over the tab already in the call')
else {
  try {
    await page.goto(CFG.url, { timeout: 60000 })
  } catch (e) {
    log('goto:', e && e.message)
  }
  await report('joining')
}
const joinStart = Date.now()
let joinClicked = 0
let otherWaysAt = 0
for (;;) {
  if (await hubEnded()) { hubDone = true; break }
  const s = await look()
  if (s && s.inCall) break
  if (s && s.signIn) { endReason = 'ego browser is not signed in to Google'; await report('problem', 'ego browser is not signed in to Google: sign in there, then join the meeting again'); break }
  if (s && s.ended) { endReason = `could not join: ${s.endText}`; await report('problem', endReason); break }
  if (s) {
    if (s.notice) await click('notice', 'close a notice')
    if (s.continueWithout) await click('continue', 'continue without mic and camera')
    if (s.micOn) await click('mic', 'turn microphone off')
    if (s.camOn) await click('cam', 'turn camera off')
    const choice = s.companion ? ['companion', 'join in companion mode (no sound)'] : s.joinHere ? ['joinHere', 'join here too'] : s.joinable ? ['join', 'join the meeting'] : undefined
    if (choice && Date.now() - joinClicked > 30000) {
      if (await click(choice[0], choice[1])) joinClicked = Date.now()
    } else if (!choice && s.otherWays && Date.now() - otherWaysAt > 10000) {
      if (await click('otherWays', 'show other ways to join')) otherWaysAt = Date.now()
    }
    if (s.waiting) await report('waiting', 'asked to join; waiting for someone in the call to let it in')
  }
  if (Date.now() - joinStart > CFG.joinWaitMs) {
    endReason = `not let into the call within ${Math.round(CFG.joinWaitMs / 60000)} minutes`
    await report('problem', endReason)
    break
  }
  await sleep(2000)
}

// ---- captions
if (!endReason && !hubDone) {
  let on = false
  for (let i = 0; i < 6 && !on; i++) {
    const s = await look()
    const c = await page.evaluate(CAPTIONS, CFG.selectors).catch(() => ({ found: false }))
    on = !!(s && s.captionsOn) || !!(c && c.found && c.blocks.length)
    if (on) {
      if (s && s.captionsMenuOpen) await page.keyboard.press('Escape').catch(() => {})
      break
    }
    if (s && s.captionsOff) await click('captions', 'turn captions on')
    else await page.keyboard.press('c').catch(() => {})
    await sleep(2500)
  }
  await report(on ? 'captions_on' : 'problem', on ? 'in the call with microphone and camera off, reading the live captions' : "in the call, but couldn't turn captions on: turn them on in ego browser (CC button)")
}

// ---- the router's replies, into the meeting's chat
const posted = new Set() // posted here: never twice, even if the hub didn't hear so

async function say(text) {
  let s = await look()
  if (s && !s.chatBox && s.chatOpen) {
    await click('chatOpen', 'open the meeting chat')
    await sleep(1200)
    s = await look()
  }
  if (!s || !s.chatBox) throw new Error("the meeting's chat isn't open to the capture browser")
  if (s.chatDisabled) throw new Error('the host turned off chat for participants')
  await page.fill('[data-mmhub-act="chatBox"]', text, { clearFirst: true })
  s = await look()
  if (!s || !s.chatSend) throw new Error("no send button in the meeting's chat")
  await page.click('[data-mmhub-act="chatSend"]', { label: 'send the reply in the meeting chat' })
  await sleep(800)
  const left = await page.evaluate(() => {
    const t = document.querySelector('[data-mmhub-act="chatBox"]')
    return t ? t.value : ''
  }).catch(() => '')
  if (left && left.trim()) throw new Error("the meeting's chat didn't take the message")
}

const norm = t => String(t).replace(/\s+/g, ' ').trim()
const postedTexts = new Set() // what this browser wrote: never read back as someone's message

async function postChat() {
  const r = await api('GET', `${base}/chat`)
  const msgs = (r.status === 200 && Array.isArray(r.j.messages) && r.j.messages) || []
  if (!msgs.length || superseded) return
  for (const m of msgs) postedTexts.add(norm(m.text))
  const sent = []
  const failed = []
  for (const m of msgs) {
    if (posted.has(m.id)) { sent.push(m.id); continue }
    try {
      await say(m.text)
      posted.add(m.id)
      sent.push(m.id)
      log(`posted message ${m.id} in the meeting chat`)
    } catch (e) {
      failed.push({ id: m.id, why: String((e && e.message) || e).slice(0, 200) })
      log(`message ${m.id} not posted:`, failed.at(-1).why)
    }
  }
  await api('POST', `${base}/chat`, { sent, failed })
}

// ---- what people write in the meeting's chat: to the hub, judged like captions. The
// panel is kept open (Meet only draws messages there).
let chatSeen = null // message ids already read (kept on the page, for a takeover)

async function readChat() {
  const s = await look()
  if (s && !s.chatBox && s.chatOpen) {
    await click('chatOpen', 'open the meeting chat to read it')
    await sleep(800)
  }
  let msgs
  try {
    msgs = await page.evaluate(READ_CHAT)
  } catch (e) {
    log('chat read failed:', e && e.message)
    return
  }
  if (!chatSeen) {
    // First read: an earlier run's list, or what was there before this run (not news).
    const kept = await page.evaluate(() => window.__mmhubChatSeen || null).catch(() => null)
    chatSeen = new Set(kept || msgs.map(m => m.id))
  }
  const fresh = msgs.filter(m => !chatSeen.has(m.id))
  if (!fresh.length) return
  const lines = fresh
    .filter(m => m.sender !== '' && !postedTexts.has(norm(m.text)))
    .map(m => ({ user: m.sender || 'Unknown', text: m.text, at: Date.now(), via: 'chat' }))
  if (lines.length) {
    const r = await api('POST', `${base}/lines`, { lines })
    if (r.status !== 200) return // read again next time
    log(`chat: ${lines.length} message(s) sent to the hub`)
  }
  for (const m of fresh) chatSeen.add(m.id)
  await page.evaluate(ids => { window.__mmhubChatSeen = ids }, [...chatSeen].slice(-500)).catch(() => {})
}

// ---- sharing a tab of the meeting session's browser (meeting_present)
// A real tab share: ego lite runs with --auto-select-tab-capture-source-by-title=<marker>,
// so when Meet asks for a screen, Chrome shares the tab whose title has the marker, with
// no dialog. The capture marks the session's active tab for those few seconds (one meeting
// at a time, by the hub's share lock), then takes the marker off. It never opens, clicks,
// types in or closes anything in the session's browser.
let showing = null       // { id, space } being shared
let presentSince = 0

// In the shared tab: keep the marker in its title until UNMARK, whatever the page does.
const MARK = m => {
  if (window.__mmhubMark) return
  const apply = () => { if (!document.title.includes(m)) document.title = `${m} ${document.title}` }
  apply()
  const obs = new MutationObserver(apply)
  obs.observe(document.head || document.documentElement, { subtree: true, childList: true, characterData: true })
  window.__mmhubMark = obs
}
const UNMARK = m => {
  if (window.__mmhubMark) window.__mmhubMark.disconnect()
  delete window.__mmhubMark
  document.title = document.title.split(`${m} `).join('')
}

// In the Meet tab: Meet asks Chrome for the tab's video and sound; ask for the video only,
// so the shared tab's sound never reaches the call.
const NO_SOUND = () => {
  if (window.__mmhubNoSound) return
  const md = navigator.mediaDevices
  const ask = md.getDisplayMedia.bind(md)
  md.getDisplayMedia = o => ask({ ...(o || {}), audio: false, systemAudio: 'exclude' })
  window.__mmhubNoSound = true
}

async function closePresentation() {
  const s = await look()
  if (s && s.presenting && s.stopPresent) await click('stopPresent', 'stop presenting')
  showing = null
  await page.evaluate(() => { window.__mmhubShowing = null }).catch(() => {})
}

async function activeTab(space) {
  const entry = (await listTaskSpaces()).find(x => x.id === space)
  if (!entry) throw new Error(`there is no browser space ${space}: open the page in ego-browser first, and keep the space open (don't finish() it) while you share it`)
  if (entry.ownership !== 'agent') throw new Error(`browser space ${space} is with the user now, not an agent's: work in a space of your own`)
  const t = await taskSpace(space)
  const tabs = await t.tabs()
  const tab = tabs.find(x => x.active) ?? tabs[0]
  if (!tab || !tab.page) throw new Error(`browser space ${space} has no open tab`)
  return tab
}

async function shareLock(release) {
  const r = await api('POST', `${base}/sharelock`, release ? { release: true } : {})
  return r.status === 200 && r.j && r.j.ok === true
}

async function present(space, marker) {
  if (!marker) throw new Error("ego lite wasn't started with tab sharing on: the hub's owner runs `mmhub ego restart` (while no meeting is live)")
  const tab = await activeTab(space)
  let locked = false
  for (let i = 0; i < 40 && !(locked = await shareLock()); i++) await sleep(500)
  if (!locked) throw new Error('another meeting kept sharing busy: try again in a moment')
  try {
    let s = await look()
    if (s && s.presenting && s.stopPresent) {
      await click('stopPresent', 'stop the earlier presentation')
      for (let i = 0; i < 10 && s && s.presenting; i++) { await sleep(500); s = await look() }
    }
    if (!s || !s.presentBtn) throw new Error("Meet shows no present button (has the host turned presenting off?)")
    await page.evaluate(NO_SOUND)
    await tab.page.evaluate(MARK, marker)
    await click('present', 'share the tab')
    for (let i = 0; i < 16 && !(s && s.presenting); i++) {
      await sleep(600)
      s = await look()
    }
    if (!s || !s.presenting) {
      if (s && s.notice) await click('notice', 'close the error')
      throw new Error("Meet didn't start presenting")
    }
  } finally {
    await tab.page.evaluate(UNMARK, marker).catch(e => log('unmark:', e && e.message))
    await shareLock(true).catch(() => {})
  }
  return { title: String(tab.title || '').replace(`${marker} `, '').slice(0, 200), url: String(tab.url || '').slice(0, 500) }
}

async function presents() {
  const r = await api('GET', `${base}/present`)
  if (r.status !== 200 || superseded) return
  const want = { id: Number(r.j.id) || 0, space: Number.isInteger(r.j.space) && r.j.space > 0 ? r.j.space : null }
  const marker = typeof r.j.marker === 'string' && r.j.marker ? r.j.marker : null
  if (!want.id || (showing && showing.id === want.id)) return
  let done
  try {
    if (want.space) {
      const shown = await present(want.space, marker)
      showing = want
      presentSince = Date.now()
      done = { id: want.id, ok: true, shown }
      log(`sharing browser space ${want.space}: ${shown.url} (request ${want.id})`)
    } else {
      await closePresentation()
      showing = want
      done = { id: want.id, ok: true }
      log(`stopped sharing (request ${want.id})`)
    }
  } catch (e) {
    done = { id: want.id, ok: false, why: String((e && e.message) || e).slice(0, 300) }
    log(`request ${want.id} not done:`, done.why)
    // An earlier share Meet still shows goes on; otherwise nothing is shared.
    const still = !!(await look() || {}).presenting
    if (!still) await closePresentation().catch(() => {})
    showing = { id: want.id, space: still && showing ? showing.space : null }
  }
  await page.evaluate(v => { window.__mmhubShowing = v }, showing).catch(() => {})
  await api('POST', `${base}/present`, done)
}

// ---- looking at what someone presents (meeting_screen)
// In the Meet tab: a frame of the biggest live video on screen (a presentation is shown
// big), as a JPEG at most 1600 px wide, and who Meet says is presenting.
const SCREEN = () => {
  const vids = [...document.querySelectorAll('video')].filter(v => v.videoWidth > 0 && v.readyState >= 2)
  const area = v => { const r = v.getBoundingClientRect(); return Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) * Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0)) }
  const v = vids.sort((a, b) => area(b) - area(a))[0]
  let presenter = ''
  const re = /^(.{1,60}?)\s+(?:is presenting|sedang (?:melakukan |memberikan )?presentasi|sedang mempresentasikan)/i
  for (const el of document.querySelectorAll('[aria-label], div, span')) {
    const t = ((el.childElementCount === 0 ? el.textContent : '') || el.getAttribute('aria-label') || '').trim()
    const m = re.exec(t)
    if (m && !/^(you|anda)$/i.test(m[1])) { presenter = m[1]; break }
  }
  if (!v || area(v) < 20000) return { presenter }
  const k = Math.min(1, 1600 / v.videoWidth)
  const c = document.createElement('canvas')
  c.width = Math.round(v.videoWidth * k)
  c.height = Math.round(v.videoHeight * k)
  c.getContext('2d').drawImage(v, 0, 0, c.width, c.height)
  return { presenter, data: c.toDataURL('image/jpeg', 0.8).split(',')[1], w: c.width, h: c.height }
}

const looked = new Set()

async function screens() {
  const r = await api('GET', `${base}/screen`)
  const reqs = (r.status === 200 && Array.isArray(r.j.requests) && r.j.requests) || []
  for (const q of reqs) {
    if (looked.has(q.id) || superseded) continue
    looked.add(q.id)
    let done
    try {
      const got = await page.evaluate(SCREEN)
      if (got && got.data) done = { id: q.id, ok: true, how: 'video', presenter: got.presenter || '', data: got.data }
      else {
        // No presentation video to read: the meeting as the capture sees it.
        const shot = await page.cdp('Page.captureScreenshot', { format: 'jpeg', quality: 70 })
        done = { id: q.id, ok: true, how: 'tab', presenter: (got && got.presenter) || '', data: shot.data }
      }
    } catch (e) {
      done = { id: q.id, ok: false, why: String((e && e.message) || e).slice(0, 200) }
    }
    log(`screen request ${q.id}: ${done.ok ? `${done.how}${done.presenter ? ` (${done.presenter} presents)` : ''}` : done.why}`)
    await api('POST', `${base}/screen`, done)
  }
}

// ---- the lobby: who waits to join is told to the hub
let lobbyReported = null // names last told to the hub
let badgeOpened = ''     // the badge text the list was last opened for

async function lobby() {
  let s = await look()
  if (!s) return
  // The list shows once opened; open it again only when the badge changes (someone new).
  if (!s.waitingNames.length && s.lobbyOpen && s.lobbyBadge !== badgeOpened) {
    badgeOpened = s.lobbyBadge
    await click('lobby', 'show who is waiting to join')
    await sleep(1200)
    s = (await look()) || s
  }
  const names = [...new Set(s.waitingNames)]
  if (JSON.stringify(names) !== JSON.stringify(lobbyReported)) {
    const r = await api('POST', `${base}/lobby`, { waiting: names })
    if (r.status === 200) lobbyReported = names
  }
}

async function admit(name) {
  let s = await look()
  if (s && !s.waitingNames.length && s.lobbyOpen) {
    await click('lobby', 'show who is waiting to join')
    await sleep(1200)
    s = await look()
  }
  const waiting = (s && s.waitingNames) || []
  const who = name || (waiting.length === 1 ? waiting[0] : '')
  if (!who) throw new Error(waiting.length ? `${waiting.length} people wait (${waiting.join(', ')}): say which` : 'nobody is waiting to join')
  const found = await page.evaluate(([who, re]) => {
    const b = [...document.querySelectorAll('button')].find(x => new RegExp(re, 'i').test(x.getAttribute('aria-label') || '') && (x.getAttribute('aria-label') || '').replace(new RegExp(re, 'i'), '').trim().toLowerCase() === who.toLowerCase())
    if (b) b.setAttribute('data-mmhub-act', 'admitOne')
    return !!b
  }, [who, PATTERNS.admitLabel])
  if (!found) throw new Error(`${who} is not waiting to join${waiting.length ? ` (waiting: ${waiting.join(', ')})` : ''}`)
  await page.click('[data-mmhub-act="admitOne"]', { label: `admit ${who} into the meeting` })
  return who
}

const admitted = new Set() // requests done here: never twice

async function admits() {
  const r = await api('GET', `${base}/admit`)
  const reqs = (r.status === 200 && Array.isArray(r.j.requests) && r.j.requests) || []
  if (!reqs.length || superseded) return
  const done = []
  const failed = []
  for (const q of reqs) {
    if (admitted.has(q.id)) continue
    try {
      const who = await admit(q.name || '')
      admitted.add(q.id)
      done.push({ id: q.id, name: who })
      log(`admitted ${who} (request ${q.id})`)
    } catch (e) {
      failed.push({ id: q.id, why: String((e && e.message) || e).slice(0, 200) })
      log(`request ${q.id} not done:`, failed.at(-1).why)
    }
  }
  await api('POST', `${base}/admit`, { done, failed })
  lobbyReported = null // tell the hub who still waits
}

// ---- follow the captions
const tracker = createTracker(CFG.settleMs)
if (adopted) {
  const kept = await page.evaluate(() => window.__mmhubSent || {}).catch(() => ({}))
  seed(tracker, kept, Date.now())
  log(`carried on from the earlier run: ${Object.keys(kept).length} caption block(s) already sent`)
}
if (adopted) {
  // Carry on presenting what the earlier run presented.
  const was = await page.evaluate(() => window.__mmhubShowing || null).catch(() => null)
  if (was && was.space) {
    showing = was
    presentSince = Date.now()
    log(`carried on with the share of browser space ${was.space}`)
  }
}
const keepSent = () => page.evaluate(s => { window.__mmhubSent = s }, sentState(tracker)).catch(() => {})
let unsentLines = []
let failures = 0
let checkedHubAt = 0
let chatAt = 0
let lobbyAt = 0
let readAt = 0
let lookedAt = 0
let missingSince = 0
let debugLeft = CFG.debug ? 5 : 0

async function send(lines) {
  unsentLines.push(...lines)
  if (!unsentLines.length) return
  const r = await api('POST', `${base}/lines`, { lines: unsentLines })
  if (r.status === 200) unsentLines = []
  else if (r.status === 404) { hubDone = true; unsentLines = [] }
  else log(`lines not taken (HTTP ${r.status}): ${unsentLines.length} kept for the next try`)
}

while (!endReason && !hubDone && !superseded) {
  const now = Date.now()
  let c
  try {
    c = await page.evaluate(CAPTIONS, CFG.selectors)
    failures = 0
  } catch (e) {
    log('captions read failed:', e && e.message)
    if (++failures >= 5) { endReason = 'the capture tab was closed or taken over'; break }
    await sleep(2000)
    continue
  }
  if (debugLeft > 0 && c.blocks.length) { debugLeft--; log('caption blocks:', JSON.stringify(c.blocks)) }
  const ready = observe(tracker, c.blocks, now)
  await send(ready)
  if (ready.length) await keepSent()

  if (c.found) missingSince = 0
  else if (!missingSince) missingSince = now
  else if (now - missingSince > 20000) {
    const s = await look()
    if (s && s.captionsOff) await click('captions', 'turn captions on again')
    missingSince = now
  }

  if (now - lookedAt > 3000) {
    lookedAt = now
    const s = await look()
    if (s && !s.inCall && (s.ended || !s.joinable)) { endReason = s.endText || 'the capture browser is no longer in the call'; break }
    // Someone stopped the presentation in Meet (or presented over it).
    if (s && showing && showing.space && !s.presenting && now - presentSince > 8000) {
      const { id, space } = showing
      const gone = !(await listTaskSpaces().catch(() => [])).some(x => x.id === space)
      await closePresentation()
      showing = { id, space: null }
      await page.evaluate(v => { window.__mmhubShowing = v }, showing).catch(() => {})
      await api('POST', `${base}/present`, { id, ok: false, stopped: true, why: gone ? `browser space ${space} was closed (finish() ends sharing)` : 'the shared tab was closed, or the presentation was stopped in Meet' })
    }
  }
  if (now - readAt > 2000) {
    readAt = now
    await readChat()
  }
  if (now - chatAt > 1500) {
    chatAt = now
    await postChat()
    await admits()
    await presents()
    await screens()
  }
  if (now - lobbyAt > 4000) {
    lobbyAt = now
    await lobby()
  }
  if (now - checkedHubAt > 5000) {
    checkedHubAt = now
    if (await hubEnded()) { hubDone = true; break }
  }
  await sleep(CFG.pollMs)
}

if (!superseded) await send(flushAll(tracker))
await finish()
