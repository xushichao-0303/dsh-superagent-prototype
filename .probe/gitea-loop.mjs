// Minimal Gitea connector PoC: poll repo notifications, gate by allowlist+mention, reply, mark read.
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
const BASE = process.env.GITEA_BASE
const API = BASE + '/api/v1'
const REPO = process.env.GITEA_REPO
const AGENT = process.env.AGENT_TOKEN
const AGENT_LOGIN = process.env.AGENT_LOGIN
const ALLOW = (process.env.ALLOW ?? '').split(',').filter(Boolean)
const STATE = new URL('./loop-state.json', import.meta.url).pathname
const seen = new Set(existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : [])
const log = (...a) => console.log(new Date().toISOString(), ...a)
async function api(method, path, body, token = AGENT) {
  const headers = { Authorization: 'token ' + token }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text(); let json = null
  try { json = text ? JSON.parse(text) : null } catch { json = text.slice(0, 200) }
  if (!res.ok && res.status !== 205 && res.status !== 204) throw new Error(method + ' ' + path + ' -> ' + res.status + ' ' + JSON.stringify(json).slice(0, 300))
  return { status: res.status, json }
}
const issueNumber = u => { const m = /\/(?:issues|pulls)\/(\d+)$/.exec(u || ''); return m ? Number(m[1]) : 0 }
const [owner, repo] = REPO.split('/')
const notes = await api('GET', `/repos/${owner}/${repo}/notifications?all=false&limit=50`)
log('unread notifications:', notes.json.length)
let handled = 0, skipped = 0
for (const n of notes.json) {
  const s = n.subject || {}
  const number = issueNumber(s.url)
  if (!number) { skipped++; log('skip no number', n.id, s.type); continue }
  let author, body, dedupe
  if (s.latest_comment_url) {
    const c = await api('GET', s.latest_comment_url.replace(API, ''))
    author = c.json.user?.login ?? ''; body = c.json.body || ''; dedupe = 'c' + c.json.id
  } else {
    const e = await api('GET', s.url.replace(API, ''))
    author = e.json.user?.login ?? ''; body = e.json.body || ''; dedupe = 'i' + e.json.id
  }
  const mentioned = body.includes('@' + AGENT_LOGIN)
  log('candidate', { notif: n.id, number, author, mentioned, hasComment: !!s.latest_comment_url, type: s.type })
  if (seen.has(dedupe)) { skipped++; log('skip seen', dedupe); continue }
  if (author === AGENT_LOGIN) { seen.add(dedupe); skipped++; log('skip self'); continue }
  if (!ALLOW.includes(author)) { seen.add(dedupe); skipped++; log('skip not allowed', author); continue }
  if (!mentioned) { seen.add(dedupe); skipped++; log('skip not addressed'); continue }
  const reply = await api('POST', `/repos/${owner}/${repo}/issues/${number}/comments`, { body: `收到 @${author}，这是 Gitea connector PoC 的自动回复（针对 #${number} ${s.latest_comment_url ? '评论' : '正文'}）。` })
  await api('PATCH', `/notifications/threads/${n.id}`)
  seen.add(dedupe)
  handled++
  log('replied', { number, dedupe, replyId: reply.json.id, markedRead: true })
}
writeFileSync(STATE, JSON.stringify([...seen]))
log('done', { handled, skipped, unreadLeft: (await api('GET', `/repos/${owner}/${repo}/notifications?all=false`)).json.length })