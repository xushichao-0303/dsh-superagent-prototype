import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Ticket, Trigger } from '../src/core/index.ts'
import type { SourceContext } from '../src/sources/host.ts'
import { agentPull, claimPull, observePull, pullEndNotices, pullsOf, ticketBranch, type GiteaPull } from '../src/sources/gitea-pull.ts'
import { giteaChecks } from '../src/sources/gitea-read.ts'
import { Gitea } from '../src/infra/gitea.ts'

const repo = 'acme/widgets'
const pr = (over: Partial<GiteaPull> = {}): GiteaPull => ({ number: 2, title: 'Fix it', body: '', state: 'open', merged: false,
  merged_at: null, closed_at: null, user: { login: 'alice' }, created_at: '2026-01-01T00:00:00Z',
  html_url: 'http://gitea.test:3000/acme/widgets/pulls/2',
  head: { ref: 'fix', sha: 'abc', repo: { full_name: repo } }, base: { ref: 'main' }, ...over })
const ticket = (over: Partial<Ticket> = {}): Ticket => ({ id: 't1', title: 'T', decisionId: 'd',
  mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'gitea', id: 'alice' }, scope: '' },
  channels: [], assignments: [], inputs: [], undelivered: [], createdAt: '', updatedAt: '',
  origin: { triggerId: 'src', triggerIds: [] }, ...over })
const origin = (meta: Record<string, unknown>): Trigger => ({ id: 'src', source: 'gitea', threads: [{ source: 'gitea', id: '2' }],
  actor: { source: 'gitea', id: 'alice' }, human: true, at: '', text: '', meta })
function context(value: Ticket, trigger: Trigger | undefined, over: Record<string, unknown> = {}) {
  return {
    deployment: { repository: repo, provider: 'gitea', github: { login: 'agent', cli: '/x', noreply: 'agent@local' },
      gitea: { baseUrl: 'http://gitea.test:3000', tokenFile: '/t', login: 'agent', email: 'agent@local' } },
    tickets: { get: (id: string) => id === value.id ? value : undefined, open: () => [value],
      bindThread: vi.fn(), threadClosed: vi.fn() },
    triggers: { get: () => trigger },
    threads: { patch: vi.fn(), describe: vi.fn() },
    atomic: <T>(work: () => T) => work(),
    ...over,
  } as unknown as SourceContext
}

describe('gitea pull rules', () => {
  it('recognises an agent PR on the ticket branch in the repository', () => {
    const deployment = { repository: repo, github: { login: 'agent' } }
    expect(agentPull(pr({ user: { login: 'agent' }, head: { ref: 'agent/t1', sha: 'a', repo: { full_name: repo } } }), deployment)).toBe(true)
    expect(agentPull(pr(), deployment)).toBe(false)
    expect(ticketBranch(ticket({ execution: { name: 't1', directory: '/w', assignment: '' } }), 'agent/t1')).toBe(true)
    expect(pullsOf(ticket({ follows: [{ thread: 'gitea:2', own: true }] }), true)).toEqual([2])
  })
  it('binds the origin PR to its ticket and names the thread', () => {
    const value = ticket()
    const ctx = context(value, origin({ isPr: true, number: 2 }))
    expect(claimPull(ctx, value.id, pr())).toBeUndefined()
    // A PR the ticket started on is followed, but the ticket did not open it (`own` is only for agent PRs).
    expect(ctx.tickets.bindThread).toHaveBeenCalledWith('t1', { source: 'gitea', id: '2' }, false)
    expect(ctx.threads.patch).toHaveBeenCalledWith('gitea:2', expect.objectContaining({ isPr: true, prAuthor: 'alice' }))
  })
  it('refuses a PR that is neither the origin PR nor on the ticket branch', () => {
    const value = ticket()
    const ctx = context(value, origin({ isPr: false, number: 1 }))
    expect(claimPull(ctx, value.id, pr({ user: { login: 'alice' } }))).toContain('does not belong')
    expect(ctx.tickets.bindThread).not.toHaveBeenCalled()
  })
  it('ends the tickets that follow a merged PR', async () => {
    const value = ticket({ follows: [{ thread: 'gitea:2', own: true }] })
    const ctx = context(value, undefined)
    expect(await observePull(ctx, pr({ state: 'closed', merged: true, merged_at: '2026-01-02T00:00:00Z' }))).toBe(true)
    expect(ctx.tickets.threadClosed).toHaveBeenCalledWith({ source: 'gitea', id: '2' }, 'merged', '2026-01-02T00:00:00Z')
  })
  it('builds one terminal notice for the non-Gitea channels of a merged ticket', () => {
    const value = ticket({ ended: { at: '', by: 'executor', outcome: 'merged' },
      follows: [{ thread: 'gitea:2', own: true, closed: { at: '2026-01-02T00:00:00Z', outcome: 'merged' } }],
      channels: [{ source: 'feishu', thread: 'f1', address: { chatId: 'c1' } }] })
    const messages = pullEndNotices(value, '请修一下', 'http://gitea.test:3000', repo)
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({ kind: 'notice', ticketId: 't1', channel: { source: 'feishu' } })
    expect(messages[0]!.text).toContain('已合并')
    expect(messages[0]!.text).toContain('http://gitea.test:3000/acme/widgets/pulls/2')
  })
})

describe('gitea checks', () => {
  it('maps Gitea commit statuses to the shared CI snapshot, newest per context', async () => {
    const directory = { value: 'x' }
    const state = mkdtempSync(join(tmpdir(), 'gitea-checks-'))
    const tokenFile = join(state, 'token')
    writeFileSync(tokenFile, 'secret')
    const client = new Gitea({ baseUrl: 'http://gitea.test:3000', tokenFile, fetch: async () => new Response(JSON.stringify([
      { context: 'ci', status: 'failure', created_at: '2026-01-01T00:00:00Z' },
      { context: 'ci', status: 'success', created_at: '2026-01-02T00:00:00Z' },
      { context: 'lint', status: 'pending', created_at: '2026-01-01T00:00:00Z' },
    ]), { status: 200 }) })
    const snapshot = await giteaChecks(client, repo, 'abc')
    expect(snapshot.checks).toEqual([])
    expect(snapshot.statuses).toEqual([{ context: 'ci', state: 'success' }, { context: 'lint', state: 'pending' }])
    expect(directory.value).toBe('x')
    rmSync(state, { recursive: true, force: true })
  })
})