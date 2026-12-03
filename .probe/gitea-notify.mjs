// Gitea notification semantics and webhook delivery probe.
import { createServer } from 'node:http'
import { createHmac } from 'node:crypto'
const BASE = 'http://172.10.0.90:3000'
const API = BASE + '/api/v1'
const TOKEN = process.env.GITEA_TOKEN
const AGENT_TOKEN = process.env.AGENT_TOKEN
const OWNER = 'xushichao', REPO = 'dsh-probe', AGENT = 'dsh-agent'
const HOOK_URL = process.env.HOOK_URL || ''
async function call(method, path, body, token = TOKEN) {
  const headers = { Authorization: 'token ' + token }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text(); let json = null
  try { json = text ? JSON.parse(text) : null } catch { json = text.slice(0, 200) }
  return { status: res.status, headers: res.headers, json }
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
const log = (...a) => console.log(...a)

const issue = await call('POST', `/repos/${OWNER}/${REPO}/issues`, { title: 'probe: notification shape', body: `@${AGENT} notification probe` })
const n = issue.json.number
log('issue', issue.status, '#' + n)
for (const delay of [0, 500, 1500]) {
  if (delay) await sleep(delay)
  const repoN = await call('GET', `/repos/${OWNER}/${REPO}/notifications?all=false`, undefined, AGENT_TOKEN)
  const globN = await call('GET', '/notifications?all=false', undefined, AGENT_TOKEN)
  log(`t+${delay}ms repo=${repoN.status}/${Array.isArray(repoN.json) ? repoN.json.length : '?'} global=${globN.status}/${Array.isArray(globN.json) ? globN.json.length : '?'}`)
}
const repoN = await call('GET', `/repos/${OWNER}/${REPO}/notifications?all=true`, undefined, AGENT_TOKEN)
const first = Array.isArray(repoN.json) ? repoN.json[0] : null
log('notification object:', JSON.stringify(first, null, 1).slice(0, 1400))

const comments = await call('GET', `/repos/${OWNER}/${REPO}/issues/${n}/comments`)
const c0 = Array.isArray(comments.json) ? comments.json[0] : null
log('comment keys:', c0 ? Object.keys(c0).join(',') : 'none')
log('comment sample:', c0 ? JSON.stringify(c0).slice(0, 500) : 'none')
const reply = await call('POST', `/repos/${OWNER}/${REPO}/issues/${n}/comments`, { body: 'agent reply in notification probe' }, AGENT_TOKEN)
log('agent reply:', reply.status, reply.json?.id, reply.json?.user?.login)

if (first?.id) {
  const read = await call('PATCH', `/notifications/threads/${first.id}`, undefined, AGENT_TOKEN)
  log('mark read:', read.status)
  await sleep(300)
  const unread = await call('GET', `/repos/${OWNER}/${REPO}/notifications?all=false`, undefined, AGENT_TOKEN)
  const all = await call('GET', `/repos/${OWNER}/${REPO}/notifications?all=true`, undefined, AGENT_TOKEN)
  log('after read: unread=' + (Array.isArray(unread.json) ? unread.json.length : '?') + ' all=' + (Array.isArray(all.json) ? all.json.length : '?'))
}

const issueOfPr = await call('GET', `/repos/${OWNER}/${REPO}/issues/2`)
log('issues/2 pull_request field:', JSON.stringify(issueOfPr.json?.pull_request))
const pr = await call('GET', `/repos/${OWNER}/${REPO}/pulls/2`)
log('pull keys:', pr.json ? Object.keys(pr.json).join(',') : null)
log('pull shape:', JSON.stringify({ number: pr.json?.number, state: pr.json?.state, merged: pr.json?.merged, head: { ref: pr.json?.head?.ref, sha: pr.json?.head?.sha }, base: { ref: pr.json?.base?.ref }, user: pr.json?.user?.login }).slice(0, 600))

if (HOOK_URL) {
  let received = null
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', c => body += c)
    req.on('end', () => {
      received = { headers: { event: req.headers['x-gitea-event'], signature: req.headers['x-gitea-signature'], delivery: req.headers['x-gitea-delivery'] }, body }
      res.writeHead(200); res.end('ok')
    })
  })
  await new Promise(r => server.listen(18099, '0.0.0.0', r))
  log('listening on 172.10.0.101:18099')
  const hook = await call('POST', `/repos/${OWNER}/${REPO}/hooks`, { type: 'gitea', active: true, events: ['issues', 'issue_comment'], config: { url: HOOK_URL, content_type: 'json', secret: 'probe-secret' } })
  log('hook create:', hook.status, hook.json?.id)
  await call('POST', `/repos/${OWNER}/${REPO}/issues/${n}/comments`, { body: 'webhook delivery probe comment' })
  for (let i = 0; i < 20 && !received; i++) await sleep(500)
  if (received) {
    const sig = createHmac('sha256', 'probe-secret').update(received.body).digest('hex')
    let payload = null; try { payload = JSON.parse(received.body) } catch {}
    log('webhook received:', JSON.stringify({ event: received.headers.event, delivery: received.headers.delivery, signatureMatches: sig === received.headers.signature, keys: payload ? Object.keys(payload).join(',') : null, action: payload?.action, commentKeys: payload?.comment ? Object.keys(payload.comment).join(',') : null }))
  } else log('webhook NOT received within 10s')
  if (hook.json?.id) await call('DELETE', `/repos/${OWNER}/${REPO}/hooks/${hook.json.id}`)
  await new Promise(r => server.close(r))
}

log('done')