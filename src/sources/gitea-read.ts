/** Reads Gitea conversations and inline review comments for the poller and for assessment context. */
import { z } from 'zod'
import type { Commands } from '../infra/commands.ts'
import type { CiSnapshot } from './github-read.ts'
import type { ContextMessage, ContextPart, ContextPartName, ThreadContext } from './kind.ts'
import type { Gitea } from '../infra/gitea.ts'
import type { Trigger } from '../core/index.ts'
import { giteaClient, type GiteaConfig } from './gitea-config.ts'
import { CommentSchema, IssueSchema, PullSchema, ReviewCommentSchema, ReviewSchema, giteaPage,
  type GiteaComment, type GiteaIssue, type GiteaPull, type GiteaReview, type GiteaReviewComment } from './gitea-trigger.ts'

/** One conversation entry, with the raw object its Trigger is built from. */
export interface GiteaEntry { kind: 'conversation' | 'review' | 'inline'; comment: GiteaComment | GiteaReview | GiteaReviewComment }
/** Largest number of messages one assessment page shows; older messages need the Thread page. */
const CONTEXT_LIMIT = 200
export const entryAt = (entry: GiteaEntry): string => {
  const comment = entry.comment as { updated_at?: string | null; submitted_at?: string | null; created_at?: string | null }
  return comment.updated_at ?? comment.submitted_at ?? comment.created_at ?? ''
}

/** Reads an issue or pull request; `pull_request` tells whether the number is a pull request. */
export async function readIssue(client: Gitea, repository: string, number: number): Promise<GiteaIssue> {
  return client.request('GET', `/repos/${repository}/issues/${number}`, undefined, IssueSchema)
}
export async function readPull(client: Gitea, repository: string, number: number): Promise<GiteaPull> {
  return client.request('GET', `/repos/${repository}/pulls/${number}`, undefined, PullSchema)
}
/** Reads every conversation comment, review, and inline review comment of one Issue or PR, oldest first. */
export async function readEntries(client: Gitea, repository: string, number: number, isPr: boolean,
  tally?: { skipped: number }): Promise<GiteaEntry[]> {
  const entries: GiteaEntry[] = (await client.pages(`/repos/${repository}/issues/${number}/comments`, CommentSchema, tally))
    .map(comment => ({ kind: 'conversation' as const, comment }))
  if (isPr) {
    const reviews = await client.pages(`/repos/${repository}/pulls/${number}/reviews`, ReviewSchema, tally)
    for (const review of reviews) entries.push({ kind: 'review', comment: review })
    // Gitea 28 no longer lists a PR's review comments in one call: each review carries its own.
    for (const review of reviews) {
      const comments = await client.pages(`/repos/${repository}/pulls/${number}/reviews/${review.id}/comments`, ReviewCommentSchema, tally)
      for (const comment of comments) entries.push({ kind: 'inline', comment })
    }
  }
  return entries.sort((a, b) => Date.parse(entryAt(a)) - Date.parse(entryAt(b)))
}
const StatusSchema = z.looseObject({ context: z.string(), status: z.string(), created_at: z.string().nullish() })
/** Reads a commit's statuses as the shared CI snapshot; Gitea has no check runs, so only statuses contribute. */
export async function giteaChecks(client: Gitea, repository: string, head: string, tally?: { skipped: number }): Promise<CiSnapshot> {
  const rows = await client.pages(`/repos/${repository}/commits/${head}/statuses`, StatusSchema, tally)
  // The newest report of each context wins; sorting by creation time keeps the result stable across page order.
  rows.sort((a, b) => Date.parse(a.created_at ?? '') - Date.parse(b.created_at ?? ''))
  const latest = new Map<string, string>()
  for (const row of rows) latest.set(row.context, row.status)
  return { head, checks: [], statuses: [...latest].map(([context, state]) => ({ context, state })).sort((a, b) => a.context.localeCompare(b.context)) }
}
const messageOf = (entry: GiteaEntry): ContextMessage => {
  const comment = entry.comment
  const inline = comment as GiteaReviewComment
  return { id: String(comment.id), from: comment.user.login, at: entryAt(entry), text: comment.body ?? '',
    ...(comment.html_url ? { url: comment.html_url } : {}),
    ...(entry.kind === 'inline' ? { path: inline.path ?? '', line: inline.position ?? inline.original_position ?? undefined } : {}) }
}
/** Reads the Thread around a Trigger: its conversation, and for a PR its reviews and inline comments. */
export const giteaThreadContext: ThreadContext<GiteaConfig> = {
  messageId: trigger => String(trigger.meta.commentId ?? trigger.meta.number ?? ''),
  async read(_commands: Commands, trigger: Trigger, part: ContextPartName, _cursor: string | undefined, config: GiteaConfig): Promise<ContextPart> {
    const client = giteaClient(config)
    const number = Number(trigger.meta.number)
    const isPr = trigger.meta.isPr === true
    if (part === 'root') {
      const issue = isPr ? await readPull(client, config.repository, number) : await readIssue(client, config.repository, number)
      const message: ContextMessage = { id: String(issue.number), from: issue.user.login, at: issue.created_at,
        text: 'body' in issue ? `${issue.title}\n\n${issue.body ?? ''}` : issue.title, url: issue.html_url }
      return { messages: [message], body: { messages: [message] } }
    }
    const entries = (await readEntries(client, config.repository, number, isPr)).slice(-CONTEXT_LIMIT)
    const messages = entries.map(entry => messageOf(entry))
    return { messages, body: { messages, url: giteaPage(config.baseUrl, config.repository, number, isPr) } }
  },
}
