/** Gitea source kind definition, notification and repository polling loops, and Cordis plugin entry. */
import type { Context } from '@deepseek-ai/cordis'
import { key, type Thread } from '../core/index.ts'
import { GiteaError } from '../infra/gitea.ts'
import type { Tally } from '../infra/commands.ts'
import { health, sourceContext, type Health, type SourceContext } from './host.ts'
import { KV } from '../kv.ts'
import { cursorAt, pause, POLL_HORIZON_MS, pollThreads as pollEach } from './poll.ts'
import type { Localized, SourceKind } from './kind.ts'
import { z } from 'zod'
import { GiteaConfigSchema, giteaClient, type GiteaConfig } from './gitea-config.ts'
import { CommentSchema, IssueSchema, NotificationSchema, SOURCE, branchCiTrigger, ciTrigger, commentTrigger, giteaAddress, giteaPage,
  giteaRoot, issueTrigger, pullTrigger, type GiteaNotification } from './gitea-trigger.ts'
import { entryAt, giteaChecks, giteaThreadContext, readEntries, readIssue, readPull } from './gitea-read.ts'
import { observePull, pullsOf, readGiteaPull } from './gitea-pull.ts'
import { ciCounts, ciFact, ciFailures, ciSummary } from './github-read.ts'
import { giteaLink, sendGitea } from './gitea-channel.ts'

const OBSERVED = { issues: 'observeIssues', pulls: 'observePulls', comments: 'observeComments', ci: 'observeCi' } as const
type Scope = keyof typeof OBSERVED
function scopeOf(meta: Record<string, unknown>): Scope | undefined {
  if (meta.ci === true) return typeof meta.branch === 'string' ? 'ci' : undefined
  if (meta.kind === 'issue') return 'issues'
  if (meta.kind === 'pull') return 'pulls'
  return meta.kind === 'conversation' || meta.kind === 'inline' || meta.kind === 'review' ? 'comments' : undefined
}
export const giteaKind: SourceKind<GiteaConfig> = {
  kind: SOURCE,
  title: { zh: 'Gitea', en: 'Gitea' },
  description: { zh: '智能体的 Gitea 账号；接收仓库里发给它的通知、已订阅 Issue 与 PR 的讨论，以及按开关接收的新 Issue、PR 和评论。',
    en: 'The agent\'s Gitea account; receives notifications to it in the repository, discussion on subscribed Issues and PRs, and, when switched on, new Issues, pull requests, and comments.' },
  schema: GiteaConfigSchema,
  fields: [
    { key: 'baseUrl', type: 'text', pattern: 'https?://.+', label: { zh: '实例地址', en: 'Instance URL' },
      hint: { zh: '写作 http://主机:端口，不带 /api/v1。', en: 'Written as http://host:port, without /api/v1.' } },
    { key: 'repository', type: 'text', pattern: '[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+', label: { zh: '监听的仓库', en: 'Repository' },
      hint: { zh: '写作 owner/name。这个来源接收这个仓库的通知和讨论；保存时检查智能体账号能否推送到它。', en: 'Written owner/name. This Source receives the repository\'s notifications and discussion; saving checks that the agent account can push to it.' } },
    { key: 'tokenFile', type: 'text', label: { zh: '令牌文件', en: 'Token file' },
      hint: { zh: '读权限 0600 的绝对路径，文件里只放一个 Gitea 访问令牌；每次请求都会重新读取，换令牌不用重启。', en: 'Absolute path of a 0600 file holding one Gitea access token; reread on every request, so rotating it needs no restart.' } },
    { key: 'account', type: 'text', label: { zh: '智能体的 Gitea 账号', en: 'Agent Gitea account' },
      hint: { zh: '令牌所属的账号名。智能体以自己的名义评论，这个账号自己的消息不会成为触发。', en: 'Login owning the token. The agent comments as this account, and this account\'s own messages never become triggers.' } },
    { key: 'bots', type: 'rows', label: { zh: '按机器人处理的账号', en: 'Accounts treated as bots' },
      hint: { zh: 'Gitea 不区分机器人账号，这里列出的账号按机器人处理：它们的消息最多成为推断的候选，不能发起明确的请求。', en: 'Gitea does not distinguish bot accounts; accounts listed here are treated as bots: their messages are inferred candidates at most and never an explicit request.' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9_.-]+' }] },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 10, max: 3600, label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' } },
    { key: 'failuresBeforeError', type: 'number', advanced: true, min: 1, max: 20, label: { zh: '连续失败几次后报告异常', en: 'Failed polls before reporting an error' },
      hint: { zh: '单次网络中断会在下一次轮询时自动重试，不必报告。', en: 'A single network interruption is retried on the next poll and need not be reported.' } },
    { key: 'observeIssues', type: 'switch', label: { zh: '接收仓库里的新 Issue', en: 'Receive new Issues in the repository' },
      hint: { zh: '打开后，没有 @ 智能体的新 Issue 也会收到，由策略的接收表决定是否成为候选。从打开的时候开始，不读以前的。', en: 'New Issues that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates. Starts when switched on; earlier ones are not read.' } },
    { key: 'observePulls', type: 'switch', label: { zh: '接收仓库里的新 PR', en: 'Receive new pull requests in the repository' },
      hint: { zh: '打开后，没有 @ 智能体的新 PR 也会收到，由策略的接收表决定是否成为候选。', en: 'New pull requests that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observeComments', type: 'switch', label: { zh: '接收仓库里的评论', en: 'Receive comments in the repository' },
      hint: { zh: '打开后，Issue 和 PR 上没有 @ 智能体的评论也会收到，由策略的接收表决定是否成为候选。', en: 'Comments on Issues and pull requests that do not mention the agent are received too, and the Policy\'s admission table decides whether they become candidates.' } },
    { key: 'observeCi', type: 'switch', label: { zh: '接收默认分支的 CI', en: 'Receive the default branch\'s CI' },
      hint: { zh: '打开后，默认分支提交状态的变化会收到，由策略的接收表决定是否成为候选。Gitea 没有 check-runs，CI 取自提交状态。', en: 'Changes to the default branch\'s commit statuses are received, and the Policy\'s admission table decides whether they become candidates. Gitea has no check runs, so CI comes from commit statuses.' } },
  ],
  // What the Source observes across the repository it receives in full; elsewhere, only what addresses the agent.
  scope: ({ meta }, config) => {
    const row = scopeOf(meta)
    return { listened: true, observed: row !== undefined && config[OBSERVED[row]], ...row ? { row } : {} }
  },
  health: ['gitea'],
  facts: (deployment): Record<string, Localized | string> => deployment?.provider === 'gitea'
    ? { account: { zh: `当前账号 @${deployment.github.login}`, en: `Current account @${deployment.github.login}` } }
    : {},
  channel: { send: sendGitea, link: giteaLink },
  threadContext: giteaThreadContext,
  // `#12`, `12`, or the page of an Issue or PR names Thread 12.
  find: query => {
    const number = (/^#?(\d+)$/.exec(query.trim()) ?? /\/(?:issues|pulls)\/(\d+)$/.exec(query))?.[1]
    return { threads: number ? [`${SOURCE}:${number}`] : [], terms: [] }
  },
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9_.-]+$/) }).strict()).default([]),
      bots: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9_.-]+$/) }).strict()).optional() }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的 Gitea 账号', en: 'Gitea accounts that may originate work' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9_.-]+' }] },
    { key: 'bots', type: 'rows', label: { zh: '评论可以成为候选的机器人', en: 'Bots whose comments may become candidates' },
      hint: { zh: '名单里的账号的评论在来源收到时成为推断的候选，交给评估；它们不能发起明确的请求，也不能停止工单。', en: 'A comment of an account on this list becomes an inferred candidate for an assessment when the Source receives it; it never makes an explicit request or stops a ticket.' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' }, pattern: '[A-Za-z0-9_.-]+' }] }],
    explicit: { zh: '名单里的账号在 Issue 或评论里 @ 智能体的账号。', en: 'An account on the list mentions the agent\'s account in an Issue or a comment.' },
    rows(stored) {
      const config = GiteaConfigSchema.partial().parse(stored)
      const note = (observed: boolean | undefined) => observed ? { zh: '全部', en: 'All' } : { zh: '仅 @', en: '@ only' }
      const row = (id: Scope, label: { zh: string; en: string }) => ({ id, label, note: note(config[OBSERVED[id]]),
        cells: { listedUnaddressed: !!config[OBSERVED[id]], unlistedAddressed: true, unlistedUnaddressed: !!config[OBSERVED[id]] } })
      return [row('issues', { zh: '新 Issue', en: 'New Issues' }), row('pulls', { zh: '新 PR', en: 'New pull requests' }),
        row('comments', { zh: '评论', en: 'Comments' }),
        // CI has no sender, so only the cell of a sender off the list who does not address the agent applies.
        { id: 'ci', label: { zh: '默认分支的 CI', en: 'Default branch CI' }, note: config.observeCi ? { zh: '接收', en: 'Received' } : { zh: '不接收', en: 'Not received' },
          cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: !!config.observeCi } }]
    },
  },
  environment: {
    variables: [
      { key: 'DSH_SUPERAGENT_GITEA_BASE_URL', description: { zh: '这个来源所在的 Gitea 实例地址。', en: 'The Gitea instance this Source watches.' } },
      { key: 'DSH_SUPERAGENT_GITEA_REPOSITORY', description: { zh: '这个来源监听的仓库，owner/name。', en: 'The repository this Source watches, as owner/name.' } },
      { key: 'DSH_SUPERAGENT_GITEA_ACCOUNT', description: { zh: '智能体的 Gitea 账号；评论和 PR 都用它。', en: 'The agent\'s Gitea account, used for comments and pull requests.' } },
      { key: 'DSH_SUPERAGENT_GITEA_NUMBER', description: { zh: '接下工单的 Issue 或 PR 编号；工单不是从 Gitea 来的时为空。', en: 'Number of the Issue or PR that started the ticket; empty when the ticket did not start on Gitea.' } },
      // The built-in worker prompts name the forge with these neutral-for-binding variables; a Gitea deployment fills them too.
      { key: 'DSH_SUPERAGENT_GITHUB_REPOSITORY', description: { zh: '这个来源监听的仓库，owner/name（与 GitHub 部署同名，便于提示词通用）。', en: 'The repository this Source watches, as owner/name (the same name the GitHub deployment uses, so prompts stay shared).' } },
      { key: 'DSH_SUPERAGENT_GITHUB_ACCOUNT', description: { zh: '智能体的 Gitea 账号；gh 包装脚本以它行事。', en: 'The agent\'s Gitea account; the gh wrapper acts as it.' } },
      { key: 'DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL', description: { zh: '智能体账号的提交邮箱。这里的 git 没有身份：按提示词写明的作者提交，没有写明时用智能体账号和这个邮箱。', en: 'Commit email of the agent\'s account. git has no identity here: commit as the author these instructions name, or as the agent\'s account with this email when they name none.' } },
      { key: 'DSH_SUPERAGENT_GITHUB_NUMBER', description: { zh: '接下工单的 Issue 或 PR 编号；工单不是从 Gitea 来的时为空。', en: 'Number of the Issue or PR that started the ticket; empty when the ticket did not start on Gitea.' } },
    ],
    values: ({ deployment, config, trigger }) => {
      const number = trigger?.threads[0]?.source === SOURCE ? Number(trigger.meta.number) || 0 : 0
      const email = deployment.gitea?.email ?? deployment.github.noreply
      return { DSH_SUPERAGENT_GITEA_BASE_URL: config.baseUrl, DSH_SUPERAGENT_GITEA_REPOSITORY: config.repository,
        DSH_SUPERAGENT_GITEA_ACCOUNT: config.account, DSH_SUPERAGENT_GITEA_NUMBER: number ? String(number) : '',
        DSH_SUPERAGENT_GITHUB_REPOSITORY: config.repository, DSH_SUPERAGENT_GITHUB_ACCOUNT: config.account,
        DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL: email, DSH_SUPERAGENT_GITHUB_NUMBER: number ? String(number) : '' }
    },
  },
}
export const name = 'dsh-superagent-gitea'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(giteaKind), 'gitea: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, giteaKind)
    const controller = new AbortController()
    // Unhandled rejections terminate the DSH process, so a failure escaping the polling loop is reported as source health instead.
    const running = watch(source, controller.signal)
      .catch((error: unknown) => { source.report('gitea', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
export function pollFailure(failures: number, threshold: number, error: unknown): Health | undefined {
  return failures >= threshold ? health('error', 'pollFailures', { count: String(failures), error: String(error) }) : undefined
}
async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  let failures = 0
  await ctx.ready
  // Setup restarts dsh-superagent once it resolves the accounts; until then nothing is polled.
  if (!ctx.configured()) { ctx.report('gitea', health('paused', 'setupPending')); return }
  while (!signal.aborted) {
    const config = ctx.config<GiteaConfig>(SOURCE)
    try {
      if (config) await pollRound(ctx, signal)
      else ctx.report('gitea', health('paused', 'sourceOff'))
      failures = 0
    } catch (error) {
      failures += 1
      const failed = pollFailure(failures, config?.failuresBeforeError ?? 1, error)
      if (!signal.aborted && failed) ctx.report('gitea', failed)
    }
    await pause(Math.max(ctx.config<GiteaConfig>(SOURCE)?.pollSeconds ?? 60, 10) * 1000, signal)
  }
}
interface Round { started: string; signal?: AbortSignal | undefined; read: Set<number>; failures: string[]; tally: Tally }
const newRound = (signal?: AbortSignal): Round => ({ started: new Date().toISOString(), signal, read: new Set(), failures: [], tally: { skipped: 0 } })
const stopped = (ctx: SourceContext, round: Round): boolean => !!round.signal?.aborted || !ctx.config(SOURCE)
/** One polling round: notifications, observed repository streams, then subscribed Threads; each step fails independently. */
export async function pollRound(ctx: SourceContext, signal?: AbortSignal): Promise<void> {
  const config = ctx.config<GiteaConfig>(SOURCE)
  if (!config) return
  const round = newRound(signal)
  const counted = await pollNotifications(ctx, round, config).then(value => ({ value }), (error: unknown) => ({ error }))
  await pollRepository(ctx, round, config)
  await pollTicketPulls(ctx, round, config)
  await pollThreads(ctx, round, config)
  if ('error' in counted) throw counted.error
  if (signal?.aborted) return
  if (round.failures.length) throw new Error(`${round.failures.length} Gitea reads failed: ${round.failures.slice(0, 3).join('; ')}`)
  const skipped = round.tally.skipped ? `; ${round.tally.skipped} unreadable items skipped` : ''
  ctx.report('gitea', { state: 'ready', detail: `${counted.value} notifications${skipped}`, at: round.started })
}
/** Reads notifications since the cursor and each Issue or PR they name, advancing the cursor only when every read succeeded. */
async function pollNotifications(ctx: SourceContext, round: Round, config: GiteaConfig): Promise<number> {
  const client = giteaClient(config)
  const { state } = ctx
  const since = state.get(KV.gitea.since) ?? round.started
  if (state.get(KV.gitea.since) === undefined) state.set(KV.gitea.since, since)
  const path = `/repos/${config.repository}/notifications?all=true&since=${encodeURIComponent(since)}`
  const notifications = await client.pages(path, NotificationSchema, round.tally)
  let failed = 0
  for (const notification of notifications.slice().reverse()) {
    if (stopped(ctx, round)) return notifications.length
    const address = notificationAddress(notification, config)
    if (!address) continue
    round.read.add(address.number)
    try { await readNotified(ctx, round, config, address.number, since) }
    catch (error) {
      if (stopped(ctx, round)) return notifications.length
      failed += 1
      round.failures.push(`#${address.number}: ${String(error)}`)
      ctx.threads.patch(`${SOURCE}:${address.number}`, { pollError: String(error) })
    }
  }
  // A failed read leaves the cursor where it was, so the next round reads it again; Trigger IDs make the replay harmless.
  if (!failed) state.set(KV.gitea.since, cursorAt(round.started))
  return notifications.length
}
function notificationAddress(notification: GiteaNotification, config: GiteaConfig): { number: number; pr: boolean } | undefined {
  const url = notification.subject?.url ?? ''
  return giteaAddress(url, config.baseUrl, config.repository)
}
async function readNotified(ctx: SourceContext, round: Round, config: GiteaConfig, number: number, since: string): Promise<void> {
  const client = giteaClient(config)
  const issue = await readIssue(client, config.repository, number)
  const isPr = !!issue.pull_request
  const fromSince = (at: string | null | undefined) => Date.parse(at ?? '') >= Date.parse(since)
  if (isPr) {
    const pr = await readPull(client, config.repository, number)
    if (fromSince(pr.created_at) && !sameAccount(pr.user.login, config.account)) await ctx.receive(pullTrigger(pr, config.account, config.bots, config.baseUrl, config.repository))
    nameThread(ctx, number, pr.title)
    await observePull(ctx, pr)
    await intake(ctx, round, config, { number, isPr: true, url: pr.html_url }, since)
  } else {
    if (fromSince(issue.created_at) && !sameAccount(issue.user.login, config.account)) await ctx.receive(issueTrigger(issue, config.account, config.bots, config.baseUrl, config.repository))
    nameThread(ctx, number, issue.title)
    await intake(ctx, round, config, { number, isPr: false, url: issue.html_url }, since)
  }
  ctx.state.set(KV.gitea.cursor(number), cursorAt(round.started))
  ctx.threads.patch(`${SOURCE}:${number}`, { pollError: undefined })
}
const sameAccount = (login: string, account: string): boolean => login.toLowerCase() === account.toLowerCase()
/** Receives comments, reviews, and inline comments newer than `since`, skipping the agent's own. */
async function intake(ctx: SourceContext, round: Round, config: GiteaConfig, ref: { number: number; isPr: boolean; url?: string }, since: string): Promise<void> {
  const entries = await readEntries(giteaClient(config), config.repository, ref.number, ref.isPr, round.tally)
  for (const entry of entries) {
    if (stopped(ctx, round)) throw new Error('The Gitea Source stopped during the poll')
    const at = Date.parse(entryAt(entry))
    if (!Number.isFinite(at) || at < Date.parse(since)) continue
    if (sameAccount(entry.comment.user.login, config.account)) continue
    const trigger = commentTrigger(entry.comment, ref, entry.kind, config.account, config.bots, config.baseUrl, config.repository)
    if (trigger.text) await ctx.receive(trigger)
  }
}
/** Polls repository-wide streams; each reads from when it was switched on and resets when switched off. */
async function pollRepository(ctx: SourceContext, round: Round, config: GiteaConfig): Promise<void> {
  const client = giteaClient(config)
  const streams = [
    { id: 'issues', observed: config.observeIssues, path: `/repos/${config.repository}/issues?state=all&type=issues&sort=updated&direction=asc` },
    { id: 'pulls', observed: config.observePulls, path: `/repos/${config.repository}/issues?state=all&type=pulls&sort=updated&direction=asc` },
    { id: 'comments', observed: config.observeComments, path: `/repos/${config.repository}/issues/comments` },
  ]
  for (const stream of streams) {
    if (stopped(ctx, round)) return
    if (!stream.observed) { ctx.state.set(KV.gitea.stream(stream.id), undefined); continue }
    try { await readStream(ctx, round, config, stream.id, stream.path) }
    catch (error) { if (!stopped(ctx, round)) round.failures.push(`${stream.id}: ${String(error)}`) }
  }
  // Turning CI observation off clears the failure baseline but keeps the revision, so later triggers stay unique.
  if (!config.observeCi) {
    const seen = ctx.state.get(KV.gitea.branchCi)
    ctx.state.set(KV.gitea.branchCi, seen && { revision: seen.revision })
    return
  }
  try { await pollBranchCi(ctx, round, config) }
  catch (error) { if (!stopped(ctx, round)) round.failures.push(`default branch CI: ${String(error)}`) }
}
/** Polls the default branch's commit statuses and emits a trigger when the set of failing contexts changes. */
async function pollBranchCi(ctx: SourceContext, round: Round, config: GiteaConfig): Promise<void> {
  const client = giteaClient(config)
  const repo = await client.request('GET', `/repos/${config.repository}`, undefined, z.looseObject({ default_branch: z.string() }))
  const branch = repo.default_branch
  const info = await client.request('GET', `/repos/${config.repository}/branches/${encodeURIComponent(branch)}`,
    undefined, z.looseObject({ commit: z.looseObject({ id: z.string() }) }))
  const snapshot = await giteaChecks(client, config.repository, info.commit.id, round.tally)
  const previous = ctx.state.get(KV.gitea.branchCi)
  const known = previous?.branch === branch ? previous.failures : undefined
  const failures = ciFailures(snapshot)
  const counts = ciCounts(snapshot)
  // Keep the previous failures while statuses still run, so a recovery is reported only once everything passed.
  const now = failures.length || !counts.running ? failures : known ?? []
  let revision = previous?.revision ?? 0
  if (known && JSON.stringify(now) !== JSON.stringify(known)) {
    revision += 1
    await ctx.receive(branchCiTrigger(branch, info.commit.id, revision,
      ciSummary(snapshot, branch, `gitea/commits/${info.commit.id}/statuses`),
      `${config.baseUrl}/${config.repository}/commit/${info.commit.id}`))
    ctx.threads.describe(`${SOURCE}:ci:${branch}`, { label: `CI on ${branch}`, facts: { ci: ciFact(counts) } })
  }
  ctx.state.set(KV.gitea.branchCi, { branch, failures: now, revision })
}
/** Polls the PRs of open tickets: binding, merge/close, and their commit statuses. */
export async function pollTicketPulls(ctx: SourceContext, round: Round, config: GiteaConfig): Promise<void> {
  const numbers = [...new Set(ctx.tickets.open().flatMap(ticket => pullsOf(ticket, true)))]
  for (const number of numbers) {
    if (stopped(ctx, round)) return
    try {
      const pr = await readGiteaPull(ctx, number)
      await observePull(ctx, pr)
      if (pr.state !== 'closed' && !pr.merged) await pollChecks(ctx, round, config, pr)
    } catch (error) { if (!stopped(ctx, round)) round.failures.push(`#${number}: ${String(error)}`) }
  }
}
/** Emits a PR CI trigger when its commit statuses change after the first baseline read. */
async function pollChecks(ctx: SourceContext, round: Round, config: GiteaConfig, pr: { number: number; head: { sha: string }; html_url: string; user: { login: string } }): Promise<void> {
  const snapshot = await giteaChecks(giteaClient(config), config.repository, pr.head.sha, round.tally)
  const fingerprint = key(JSON.stringify(snapshot))
  const previous = ctx.state.get(KV.gitea.ci(pr.number))
  if (previous?.fingerprint === fingerprint) return
  const revision = previous ? previous.revision + 1 : 0
  if (previous) await ctx.receive(ciTrigger(pr, revision, ciSummary(snapshot, `PR #${pr.number}`, `gitea/pulls/${pr.number}/statuses`), config.baseUrl, config.repository))
  ctx.state.set(KV.gitea.ci(pr.number), { fingerprint, revision })
  ctx.threads.describe(`${SOURCE}:${pr.number}`, { facts: { ci: ciFact(ciCounts(snapshot)) } })
}
async function readStream(ctx: SourceContext, round: Round, config: GiteaConfig, id: string, path: string): Promise<void> {
  const client = giteaClient(config)
  const name = KV.gitea.stream(id)
  const stored = ctx.state.get(name)
  const since = stored?.since ?? round.started
  const window = Date.parse(round.started) - POLL_HORIZON_MS
  const cursor = Date.parse(since) < window ? new Date(window).toISOString() : since
  if (id === 'comments') {
    const comments = await client.pages(`${path}?since=${encodeURIComponent(cursor)}`, CommentSchema, round.tally)
    for (const comment of comments) {
      if (stopped(ctx, round)) return
      const number = Number(/\/issues\/(\d+)(?:\/comments\/\d+)?$/.exec(comment.issue_url ?? '')?.[1] ?? 0)
      if (!number || Date.parse(comment.updated_at ?? comment.created_at ?? '') < Date.parse(cursor)) continue
      if (sameAccount(comment.user.login, config.account)) continue
      const trigger = commentTrigger(comment, { number, isPr: /\/pulls\//.test(comment.pull_request_url ?? '') }, 'conversation',
        config.account, config.bots, config.baseUrl, config.repository)
      if (trigger.text) await ctx.receive(trigger)
    }
  } else {
    const issues = await client.pages(`${path}&since=${encodeURIComponent(cursor)}`, IssueSchema, round.tally)
    for (const issue of issues) {
      if (stopped(ctx, round)) return
      if (Date.parse(issue.created_at) < Date.parse(cursor)) continue
      if (sameAccount(issue.user.login, config.account)) continue
      await ctx.receive(issue.pull_request ? pullTrigger(issue, config.account, config.bots, config.baseUrl, config.repository)
        : issueTrigger(issue, config.account, config.bots, config.baseUrl, config.repository))
      nameThread(ctx, issue.number, issue.title)
    }
  }
  ctx.state.set(name, { since: cursorAt(round.started), started: stored?.started ?? round.started })
}
/** Polls subscribed Issue and PR Threads not already read in this round. */
async function pollThreads(ctx: SourceContext, round: Round, config: GiteaConfig): Promise<void> {
  await pollEach(ctx, SOURCE, () => stopped(ctx, round), async (thread: Thread) => {
    const number = Number(thread.ref.id)
    if (!number) return
    round.read.add(number)
    const since = ctx.state.get(KV.gitea.cursor(number)) ?? thread.createdAt
    let isPr = thread.meta.isPr === true
    // A state directory reused for another instance or repository leaves same-numbered threads behind: a URL outside this
    // repository names the one it CAME from, so read the Issue again rather than trusting that thread's `isPr`.
    const foreign = typeof thread.meta.url === 'string' && !thread.meta.url.startsWith(giteaRoot(config.baseUrl, config.repository))
    if (foreign || typeof thread.meta.isPr !== 'boolean' || typeof thread.meta.title !== 'string') {
      const issue = await readIssue(giteaClient(config), config.repository, number)
      isPr = !!issue.pull_request
      ctx.threads.patch(thread.key, { number, isPr, url: issue.html_url })
      if (issue.title) nameThread(ctx, number, issue.title)
    }
    await intake(ctx, round, config, { number, isPr, url: giteaPage(config.baseUrl, config.repository, number, isPr) }, since)
    if (isPr) {
      const pr = await readGiteaPull(ctx, number)
      await observePull(ctx, pr)
      if (pr.state !== 'closed' && !pr.merged) await pollChecks(ctx, round, config, pr)
    }
    ctx.state.set(KV.gitea.cursor(number), cursorAt(round.started))
  }, thread => round.read.has(Number(thread.ref.id)))
}
function nameThread(ctx: SourceContext, number: number, title: string): void {
  ctx.threads.patch(`${SOURCE}:${number}`, { title })
  ctx.threads.describe(`${SOURCE}:${number}`, { label: `#${number} ${title}`, facts: { number: { value: `#${number}` } } })
}
