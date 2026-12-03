// Gitea 28.1.0 end-to-end probe for dsh-superagent source mapping.
const BASE = process.env.GITEA_BASE ?? 'http://172.10.0.90:3000'
const API = BASE + '/api/v1'
const TOKEN = process.env.GITEA_TOKEN
const OWNER = 'xushichao'
const REPO = 'dsh-probe'
const AGENT = 'dsh-agent'
const AGENT_PASS = 'Dsh-agent-2026!'
const R = []
let agentToken = ''
async function call(method, path, body, token = TOKEN) {
  const headers = { Authorization: 'token ' + token }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  let json = null
  try { json = text ? JSON.parse(text) : null } catch { json = text.slice(0, 300) }
  return { status: res.status, headers: res.headers, json }
}
function note(name, ok, detail) { R.push({ name, ok, detail }); console.log((ok ? 'PASS ' : 'FAIL ') + name + ' :: ' + JSON.stringify(detail)) }
async function step(name, fn) { try { const d = await fn(); note(name, true, d) } catch (e) { note(name, false, String(e && e.message || e)) } }

const main = async () => {
  const me = await call('GET', '/user')
  note('auth /user', me.status === 200, { status: me.status, login: me.json?.login, is_admin: me.json?.is_admin })

  const repo = await call('POST', '/user/repos', { name: REPO, private: true, auto_init: true, default_branch: 'main', description: 'dsh-superagent Gitea probe' })
  note('create repo', repo.status === 201 || repo.status === 409, { status: repo.status, default_branch: repo.json?.default_branch })
  const repoInfo = await call('GET', '/repos/' + OWNER + '/' + REPO)
  note('repo fields', repoInfo.status === 200, { default_branch: repoInfo.json?.default_branch, permissions: repoInfo.json?.permissions, has_issues: repoInfo.json?.has_issues })

  const user = await call('POST', '/admin/users', { username: AGENT, email: AGENT + '@localhost', password: AGENT_PASS, must_change_password: false, send_notify: false })
  note('create agent user', user.status === 201 || user.status === 422, { status: user.status, login: user.json?.login })
  const collab = await call('PUT', '/repos/' + OWNER + '/' + REPO + '/collaborators/' + AGENT, { permission: 'write' })
  note('add collaborator', collab.status === 204 || collab.status === 201, { status: collab.status })
  agentToken = process.env.AGENT_TOKEN ?? ''
  note('agent token supplied', !!agentToken, { token_prefix: agentToken ? agentToken.slice(0, 6) + '...' : null })
  if (!agentToken) throw new Error('no agent token, cannot continue')

  const issue = await call('POST', '/repos/' + OWNER + '/' + REPO + '/issues', { title: 'probe: mention test', body: '@' + AGENT + ' please take a look at this.' })
  note('create issue (mention)', issue.status === 201, { status: issue.status, number: issue.json?.number })
  const n = issue.json.number
  const comment = await call('POST', '/repos/' + OWNER + '/' + REPO + '/issues/' + n + '/comments', { body: 'probe reply from agent' }, agentToken)
  note('agent comment', comment.status === 201, { status: comment.status, id: comment.json?.id, author: comment.json?.user?.login })

  const notif = await call('GET', '/notifications?all=false&limit=10', undefined, agentToken)
  const subject = notif.json?.[0]?.subject
  note('agent notifications', notif.status === 200 && Array.isArray(notif.json) && notif.json.length > 0, { status: notif.status, count: notif.json?.length, subject: subject && { type: subject.type, state: subject.state, title: subject.title, latest_comment_url: subject.latest_comment_url } })
  const rnotif = await call('GET', '/repos/' + OWNER + '/' + REPO + '/notifications', undefined, agentToken)
  note('repo notifications', rnotif.status === 200, { status: rnotif.status, count: Array.isArray(rnotif.json) ? rnotif.json.length : null })

  const paged = await call('GET', '/repos/' + OWNER + '/' + REPO + '/issues?state=all&limit=1&page=1')
  note('pagination headers', paged.status === 200, { status: paged.status, total: paged.headers.get('x-total-count'), items: paged.json?.length, etag: paged.headers.get('etag') })
  const etag = paged.headers.get('etag')
  const conditional = await fetch(API + '/repos/' + OWNER + '/' + REPO + '/issues?state=all&limit=1', { headers: { Authorization: 'token ' + TOKEN, ...(etag ? { 'If-None-Match': etag } : {}) } })
  note('conditional GET', conditional.status === 304 || conditional.status === 200, { status: conditional.status, etag })

  const tl = await call('GET', '/repos/' + OWNER + '/' + REPO + '/issues/' + n + '/timeline')
  note('issue timeline', tl.status === 200, { status: tl.status, count: tl.json?.length, types: [...new Set((tl.json || []).map(x => x.type))] })

  const br = await call('POST', '/repos/' + OWNER + '/' + REPO + '/branches', { new_branch_name: 'probe-branch', old_branch_name: 'main' })
  note('create branch', br.status === 201 || br.status === 409, { status: br.status, name: br.json?.name })
  const content = Buffer.from('# probe\nline two\nline three\n').toString('base64')
  const file = await call('POST', '/repos/' + OWNER + '/' + REPO + '/contents/PROBE.md', { content, message: 'probe: add file', branch: 'probe-branch' })
  note('commit file', file.status === 201, { status: file.status, sha: file.json?.commit?.sha })
  const pr = await call('POST', '/repos/' + OWNER + '/' + REPO + '/pulls', { head: 'probe-branch', base: 'main', title: 'probe PR', body: 'probe body' })
  note('create pull', pr.status === 201, { status: pr.status, number: pr.json?.number, head: pr.json?.head?.sha })
  const prn = pr.json.number, headSha = pr.json.head?.sha

  const listPc = await call('GET', '/repos/' + OWNER + '/' + REPO + '/pulls/' + prn + '/comments')
  note('GET pulls/{n}/comments', listPc.status === 200, { status: listPc.status, body: listPc.json?.message ?? null })

  const review = await call('POST', '/repos/' + OWNER + '/' + REPO + '/pulls/' + prn + '/reviews', { commit_id: headSha, body: 'probe review', event: 'COMMENT', comments: [{ path: 'PROBE.md', body: 'probe inline comment', new_position: 2 }] })
  note('create review w/ inline comment', review.status === 200 || review.status === 201, { status: review.status, id: review.json?.id, state: review.json?.state, message: review.json?.message })
  const reviews = await call('GET', '/repos/' + OWNER + '/' + REPO + '/pulls/' + prn + '/reviews')
  const reviewId = Array.isArray(reviews.json) && reviews.json.length ? reviews.json[0].id : null
  note('list reviews', reviews.status === 200, { status: reviews.status, count: reviews.json?.length, first_state: reviews.json?.[0]?.state })
  let rcId = null
  if (reviewId) {
    const rcs = await call('GET', '/repos/' + OWNER + '/' + REPO + '/pulls/' + prn + '/reviews/' + reviewId + '/comments')
    rcId = Array.isArray(rcs.json) && rcs.json.length ? rcs.json[0].id : null
    note('review comments', rcs.status === 200, { status: rcs.status, count: rcs.json?.length, keys: rcs.json?.[0] ? Object.keys(rcs.json[0]).join(',') : null, in_reply_to_id: rcs.json?.[0]?.in_reply_to_id ?? null })
  }
  if (rcId) {
    const reply = await call('POST', '/repos/' + OWNER + '/' + REPO + '/pulls/' + prn + '/comments/' + rcId + '/replies', { body: 'probe threaded reply' })
    note('reply to review comment', reply.status === 201, { status: reply.status, id: reply.json?.id, body: reply.json?.body })
  }

  const status = await call('POST', '/repos/' + OWNER + '/' + REPO + '/statuses/' + headSha, { state: 'success', context: 'probe/ci', description: 'probe ok', target_url: BASE + '/' + OWNER + '/' + REPO })
  note('post commit status', status.status === 201, { status: status.status, state: status.json?.status })
  const statuses = await call('GET', '/repos/' + OWNER + '/' + REPO + '/commits/' + headSha + '/statuses')
  note('list commit statuses', statuses.status === 200, { status: statuses.status, count: statuses.json?.length })
  const checks = await call('GET', '/repos/' + OWNER + '/' + REPO + '/commits/' + headSha + '/check-runs')
  note('check-runs endpoint', checks.status === 200, { status: checks.status, message: checks.json?.message ?? null })
  const runs = await call('GET', '/repos/' + OWNER + '/' + REPO + '/actions/runs')
  note('actions runs', runs.status === 200, { status: runs.status, total: runs.headers.get('x-total-count') })

  const hook = await call('POST', '/repos/' + OWNER + '/' + REPO + '/hooks', { type: 'gitea', active: true, events: ['issues', 'issue_comment', 'pull_request', 'pull_request_comment'], config: { url: 'http://127.0.0.1:9/probe', content_type: 'json', secret: 'probe-secret' } })
  note('create webhook', hook.status === 201, { status: hook.status, id: hook.json?.id, events: hook.json?.events, type: hook.json?.type })
  if (hook.json?.id) await call('DELETE', '/repos/' + OWNER + '/' + REPO + '/hooks/' + hook.json.id)

  const thread = notif.json?.[0]?.id
  if (thread) {
    const read = await call('PATCH', '/notifications/threads/' + thread, undefined, agentToken)
    note('mark notification read', read.status === 205 || read.status === 204 || read.status === 200, { status: read.status })
  }
  const after = await call('GET', '/notifications?all=false', undefined, agentToken)
  note('notifications after read', after.status === 200, { status: after.status, count: after.json?.length })

  const health = { repo: repoInfo.json?.default_branch, pushes: repoInfo.json?.permissions?.push }
  console.log('\n=== SUMMARY ===')
  console.log(JSON.stringify({ passed: R.filter(x => x.ok).length, failed: R.filter(x => !x.ok).length, health }, null, 1))
  console.log(JSON.stringify(R, null, 1))
  console.log('\nPROBE_REPO=' + OWNER + '/' + REPO, 'AGENT=' + AGENT, 'AGENT_TOKEN=' + agentToken.slice(0, 6) + '...')
}
main().catch(e => { console.error('FATAL', e); process.exit(1) })
