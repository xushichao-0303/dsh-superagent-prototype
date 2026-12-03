/** Normalizes Gitea issues, pull requests, comments, and reviews into domain Triggers. */
import { z } from 'zod'
import { key, type ChannelRef, type Trigger } from '../core/index.ts'
import { escapeRegExp, sameName } from '../infra/text.ts'

export const SOURCE = 'gitea'
/** Gitea reply address: issue/PR conversation, or a review thread when `discussion` names its root comment. */
export const giteaChannel = (number: number, url?: string, discussion?: number): ChannelRef =>
  ({ source: SOURCE, thread: `${SOURCE}:${number}`,
    address: { number: String(number), ...(url ? { url } : {}), ...(discussion ? { discussion: String(discussion) } : {}) } })
/** Web page of an issue or pull request on the instance. */
/** The web root of one repository on an instance, with one trailing slash. */
export const giteaRoot = (baseUrl: string, repository: string): string => `${baseUrl.replace(/\/+$/, '')}/${repository}/`
export const giteaPage = (baseUrl: string, repository: string, number: number, pr = false): string =>
  `${giteaRoot(baseUrl, repository)}${pr ? 'pulls' : 'issues'}/${number}`
/**
 * Parses a web or API URL for an Issue or PR in `repository`; returns undefined for other URLs or repositories.
 * The instance may sit under a sub-path, so the instance root given in the configuration is matched literally.
 */
export function giteaAddress(url: string, baseUrl: string, repository: string): { number: number; pr: boolean } | undefined {
  const root = escapeRegExp(baseUrl.replace(/\/+$/, ''))
  const address = new RegExp(`^(?:${root}/api/v1/repos|${root})/([^/]+/[^/]+)/(issues|pulls)/(\\d+)(?:[/#?].*)?$`, 'i')
  const match = address.exec(url)
  if (!match || !sameName(match[1]!, repository)) return undefined
  return { number: Number(match[3]), pr: match[2]!.toLowerCase() !== 'issues' }
}
/** Gitea returns a deleted account as `null`; it is shown as `ghost`. */
export const UserSchema = z.looseObject({ login: z.string(), id: z.number().optional(), type: z.string().optional() }).nullable()
  .transform(user => user ?? { login: 'ghost' })
/** A comment in an issue or pull-request conversation. */
export const CommentSchema = z.looseObject({
  id: z.number(), body: z.string().nullish(), user: UserSchema, html_url: z.string().nullish(),
  issue_url: z.string().nullish(), pull_request_url: z.string().nullish(),
  created_at: z.string().nullish(), updated_at: z.string().nullish(),
})
export type GiteaComment = z.infer<typeof CommentSchema>
/** An Issue as `issues/<number>` returns it; Gitea sets `pull_request` when the number is a pull request. */
export const IssueSchema = CommentSchema.extend({
  number: z.number(), title: z.string(), state: z.string(), created_at: z.string(), html_url: z.string(),
  pull_request: z.looseObject({}).nullish(),
})
export type GiteaIssue = z.infer<typeof IssueSchema>
/** A pull request; `merged` and `merged_at` say whether it was merged rather than closed unmerged. */
export const PullSchema = z.looseObject({
  number: z.number(), title: z.string(), body: z.string().nullish(), state: z.string(), merged: z.boolean().default(false),
  merged_at: z.string().nullish(), closed_at: z.string().nullish(), user: UserSchema, created_at: z.string(), html_url: z.string(),
  head: z.looseObject({ ref: z.string(), sha: z.string(), repo: z.looseObject({ full_name: z.string() }).nullish() }),
  base: z.looseObject({ ref: z.string() }),
})
export type GiteaPull = z.infer<typeof PullSchema>
/** A review; a decision without a body still carries its state and must reach the ticket. */
export const ReviewSchema = z.looseObject({
  id: z.number(), body: z.string().nullish(), state: z.string().nullish(), user: UserSchema,
  submitted_at: z.string().nullish(), created_at: z.string().nullish(), commit_id: z.string().nullish(), html_url: z.string().nullish(),
})
export type GiteaReview = z.infer<typeof ReviewSchema>
/** An inline review comment; Gitea has no `in_reply_to_id`, so a thread is identified by its review and path. */
export const ReviewCommentSchema = CommentSchema.extend({
  path: z.string().nullish(), position: z.number().nullish(), original_position: z.number().nullish(),
  diff_hunk: z.string().nullish(), pull_request_review_id: z.number().nullish(),
})
export type GiteaReviewComment = z.infer<typeof ReviewCommentSchema>
/** A notification of the agent account; `subject.url` is the API address of its Issue or PR. */
export const NotificationSchema = z.looseObject({
  id: z.number(), unread: z.boolean().default(true), updated_at: z.string().nullish(),
  subject: z.looseObject({ title: z.string().nullish(), url: z.string().nullish(), html_url: z.string().nullish(),
    latest_comment_url: z.string().nullish(), type: z.string().nullish(), state: z.string().nullish() }).nullish(),
})
export type GiteaNotification = z.infer<typeof NotificationSchema>

/** True when a Gitea account is a person for the gate: not the agent and not on the configured bot list. */
export const isHumanLogin = (login: string, account: string, bots: readonly { id: string }[]): boolean =>
  !sameName(login, account) && !bots.some(bot => sameName(bot.id, login))
/** Builds a trigger for a pull request's CI transition; the PR keeps the conversation a reply would go to. */
export function ciTrigger(pr: { number: number; html_url: string; user: { login: string } }, revision: number, summary: string,
  baseUrl: string, repository: string): Trigger {
  return { id: key('gitea-ci', String(pr.number), String(revision)), source: SOURCE, threads: [{ source: SOURCE, id: String(pr.number) }],
    actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(), text: summary, channel: giteaChannel(pr.number),
    url: pr.html_url, meta: { number: pr.number, isPr: true, prAuthor: pr.user.login, ci: true, revision } }
}
/** Builds a trigger for a default-branch CI transition; it has no person to reply to, so it has no channel. */
export function branchCiTrigger(branch: string, sha: string, revision: number, summary: string, url: string): Trigger {
  return { id: key('gitea-ci', `branch:${branch}`, String(revision)), source: SOURCE, threads: [{ source: SOURCE, id: `ci:${branch}` }],
    actor: { source: SOURCE, id: '' }, human: false, at: new Date().toISOString(), text: summary, url,
    meta: { ci: true, branch, sha, revision } }
}
export const mentions = (text: string, login: string): boolean =>
  new RegExp(`(?:^|[^a-zA-Z0-9_@])@${escapeRegExp(login)}(?![a-zA-Z0-9_-])`, 'i').test(text)
const author = (user: { login: string }, account: string, bots: readonly { id: string }[]) =>
  ({ actor: { source: SOURCE, id: user.login }, human: isHumanLogin(user.login, account, bots) })
/** Formats an inline review comment's file:line and the trailing lines of its diff hunk. */
export function reviewPlace(comment: GiteaReviewComment): string {
  const line = comment.position ?? comment.original_position
  const hunk = (comment.diff_hunk ?? '').split('\n').slice(-3).join('\n')
  return [`${comment.path}${line != null ? `:${line}` : ''}`, hunk].filter(Boolean).join('\n')
}
function commentText(comment: { body?: string | null; state?: string | null; commit_id?: string | null }, kind: 'conversation' | 'inline' | 'review',
  place: string): string {
  const decided = kind === 'review' && comment.state && comment.state !== 'COMMENTED'
  const decision = decided ? `${comment.state} review of commit ${comment.commit_id ?? 'unknown'}` : ''
  return [decision, kind === 'inline' ? place : '', comment.body ?? ''].filter(Boolean).join('\n\n')
}
/** Builds a trigger for a comment or review; text is empty for a bodyless comment or a `COMMENTED` review without a body. */
export function commentTrigger(comment: GiteaComment | GiteaReview, ref: { number: number; isPr: boolean; url?: string }, kind: 'conversation' | 'inline' | 'review',
  account: string, bots: readonly { id: string }[], baseUrl: string, repository: string): Trigger {
  const inline = comment as GiteaReviewComment
  const times = comment as { updated_at?: string | null; submitted_at?: string | null; created_at?: string | null }
  const at = times.updated_at ?? times.submitted_at ?? times.created_at ?? new Date().toISOString()
  const place = kind === 'inline' && inline.path ? reviewPlace(inline) : ''
  const url = comment.html_url ?? ref.url ?? giteaPage(baseUrl, repository, ref.number, ref.isPr)
  const discussion = kind === 'inline' ? comment.id : undefined
  return { id: key('gitea-comment', url, String(comment.id), times.updated_at ?? times.submitted_at ?? ''), source: SOURCE,
    threads: [{ source: SOURCE, id: String(ref.number) }], ...author(comment.user, account, bots), at,
    text: commentText(comment, kind, place),
    ...(mentions(comment.body ?? '', account) ? { addressed: 'mention' as const } : {}),
    channel: giteaChannel(ref.number, url, discussion), url,
    meta: { number: ref.number, isPr: ref.isPr, commentId: comment.id, kind,
      ...(kind === 'inline' ? { path: inline.path ?? '', line: inline.position ?? inline.original_position ?? null } : {}) } }
}
/** Builds the trigger for a newly opened Issue's title and body. */
export function issueTrigger(issue: Pick<GiteaIssue, 'number' | 'title' | 'body' | 'user' | 'created_at' | 'html_url'>, account: string,
  bots: readonly { id: string }[], baseUrl: string, repository: string): Trigger {
  const body = issue.body ?? ''
  // Gitea parses mentions in the body, and its notification timer may miss one written only in the title; the issue's own
  // text is the title and the body, so a mention in either addresses the agent.
  const addressedToAgent = mentions(`${issue.title}\n${body}`, account)
  const url = issue.html_url || giteaPage(baseUrl, repository, issue.number)
  return { id: key('gitea-issue', String(issue.number)), source: SOURCE, threads: [{ source: SOURCE, id: String(issue.number) }],
    ...author(issue.user, account, bots), at: issue.created_at, text: `${issue.title}\n\n${body}`,
    ...(addressedToAgent ? { addressed: 'mention' as const } : {}),
    channel: giteaChannel(issue.number, url), url, meta: { number: issue.number, isPr: false, kind: 'issue' } }
}
/** Builds the trigger for a newly opened PR's title and description. */
export function pullTrigger(pull: Pick<GiteaPull, 'number' | 'title' | 'body' | 'user' | 'created_at' | 'html_url'>, account: string,
  bots: readonly { id: string }[], baseUrl: string, repository: string): Trigger {
  return { ...issueTrigger(pull, account, bots, baseUrl, repository),
    meta: { number: pull.number, isPr: true, prAuthor: pull.user.login, kind: 'pull' } }
}
