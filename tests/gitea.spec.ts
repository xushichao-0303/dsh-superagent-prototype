import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine, key, type Assessor, type Executor, type OutboundMessage } from '../src/core/index.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { Store } from '../src/app/store.ts'
import { Commands } from '../src/infra/commands.ts'
import { HealthBoard } from '../src/infra/health.ts'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'
import { KV } from '../src/kv.ts'
import { giteaKind, pollRound } from '../src/sources/gitea.ts'
import { giteaThreadContext } from '../src/sources/gitea-read.ts'
import { sendGitea } from '../src/sources/gitea-channel.ts'
import { commentTrigger, giteaAddress, issueTrigger } from '../src/sources/gitea-trigger.ts'
import { Gitea, GiteaError } from '../src/infra/gitea.ts'
import { testDeployment } from './fixtures/deployment.ts'

const BASE = 'http://gitea.test:3000', REPO = 'acme/widgets'
const cleanups: (() => void)[] = []
afterEach(() => { vi.unstubAllGlobals(); for (const clean of cleanups.splice(0)) clean() })
function token(): string {
  const directory = mkdtempSync(join(tmpdir(), 'gitea-token-'))
  const file = join(directory, 'token')
  writeFileSync(file, 'secret-token\n')
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }))
  return file
}
const config = (over: Record<string, unknown> = {}) => ({ baseUrl: BASE, repository: REPO, tokenFile: token(), account: 'agent',
  bots: [], pollSeconds: 60, failuresBeforeError: 3, observeIssues: false, observePulls: false, observeComments: false, observeCi: false, ...over })
function host(over: Record<string, unknown> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'gitea-'))
  const store = new Store(join(directory, 'db.sqlite'))
  store.saveSettings(SettingsSchema.parse({ sources: { gitea: { enabled: true, config: config(over) } },
    policy: { sources: { gitea: { allowed: [{ id: 'alice' }] } } } }))
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  sources.register(giteaKind)
  const assessor: Assessor = { request: vi.fn() }
  const executor: Executor = { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() }
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources), assessor, executor,
    outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() } })
  const commands = new Commands(() => testDeployment(), {}, new AbortController().signal)
  const receive = vi.fn((trigger: Parameters<Engine['receive']>[0]) => engine.receive(trigger))
  const deps: SourceContextDeps = { store, engine, outbox: { send: vi.fn() }, commands, sources, deployment: testDeployment(),
    ready: Promise.resolve(), configured: () => true, receive }
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  return { store, sources, engine, receive, ctx: sourceContextOf(deps, giteaKind), config: store.settings().sources.gitea!.config as ReturnType<typeof config> }
}
/** Stubs fetch with per-path handlers; a handler receives the URL and returns a JSON value or a Response. */
function routes(table: Record<string, (url: URL) => unknown>) {
  const calls: string[] = []
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
    const path = url.pathname.replace('/api/v1', '')
    calls.push(`${init?.method ?? 'GET'} ${path}`)
    const handler = table[path]
    if (!handler) return new Response(JSON.stringify({ message: 'not found' }), { status: 404 })
    const value = handler(url)
    if (value instanceof Response) return value
    return new Response(JSON.stringify(value ?? null), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })
  return calls
}
const issue = (over: Record<string, unknown> = {}) => ({ id: 1, number: 1, title: 'Fix it', body: '@agent please look', state: 'open',
  user: { login: 'alice' }, created_at: '2026-01-01T00:00:00Z', html_url: `${BASE}/${REPO}/issues/1`, pull_request: null, ...over })
const comment = (id: number, login: string, body: string, at = '2026-01-02T00:00:00Z') => ({ id, body, user: { login },
  created_at: at, updated_at: at, html_url: `${BASE}/${REPO}/issues/1#issuecomment-${id}` })

describe('gitea source install', () => {
  it('accepts an instance with no stored configuration, so a fresh install is valid', () => {
    // Installing the kind stores nothing; the Settings view and the registry both parse an empty config.
    expect(giteaKind.schema.parse({})).toMatchObject({ baseUrl: '', repository: '', tokenFile: '', account: '', bots: [] })
    const registry = new SourceRegistry(() => SettingsSchema.parse({}))
    registry.register(giteaKind)
    expect(registry.instances().find(instance => instance.id === 'gitea')).toMatchObject({ installed: true, enabled: true,
      config: { baseUrl: '', repository: '' } })
  })
})

describe('gitea trigger translation', () => {
  it('maps an issue mention to a trigger with the repository thread and reply address', () => {
    const trigger = issueTrigger(issue() as never, 'agent', [], BASE, REPO)
    expect(trigger).toMatchObject({ source: 'gitea', threads: [{ source: 'gitea', id: '1' }], actor: { source: 'gitea', id: 'alice' },
      human: true, addressed: 'mention', channel: { source: 'gitea', thread: 'gitea:1', address: { number: '1' } } })
    expect(issueTrigger(issue({ body: 'no mention' }) as never, 'agent', [], BASE, REPO)).not.toHaveProperty('addressed')
    // A title mention addresses the agent too: Gitea may not notify one written only there.
    expect(issueTrigger(issue({ title: '@agent fix it', body: '' }) as never, 'agent', [], BASE, REPO)).toMatchObject({ addressed: 'mention' })
    expect(issueTrigger(issue({ user: { login: 'robot' } }) as never, 'agent', [{ id: 'robot' }], BASE, REPO).human).toBe(false)
  })
  it('keeps comment ids stable across polls and names the review thread on an inline reply', () => {
    const first = commentTrigger(comment(10, 'alice', 'thanks') as never, { number: 1, isPr: true }, 'conversation', 'agent', [], BASE, REPO)
    const second = commentTrigger(comment(10, 'alice', 'thanks') as never, { number: 1, isPr: true }, 'conversation', 'agent', [], BASE, REPO)
    expect(first.id).toBe(second.id)
    const inline = commentTrigger({ ...comment(11, 'alice', 'nit'), path: 'a.ts', position: 4 } as never,
      { number: 1, isPr: true }, 'inline', 'agent', [], BASE, REPO)
    expect(inline.channel?.address).toEqual({ number: '1', url: inline.url, discussion: '11' })
    expect(inline.text).toContain('a.ts:4')
  })
  it('parses API and web addresses for the configured repository only', () => {
    expect(giteaAddress(`${BASE}/api/v1/repos/${REPO}/issues/3`, BASE, REPO)).toEqual({ number: 3, pr: false })
    expect(giteaAddress(`${BASE}/${REPO}/pulls/4#issuecomment-1`, BASE, REPO)).toEqual({ number: 4, pr: true })
    expect(giteaAddress(`${BASE}/other/repo/issues/3`, BASE, REPO)).toBeUndefined()
  })
})

describe('gitea client', () => {
  it('reads every page at 50 items and reports HTTP failures with their status', async () => {
    const first = Array.from({ length: 50 }, (_, index) => ({ id: index + 1, body: 'x', user: { login: 'a' } }))
    const calls = routes({ [`/repos/${REPO}/issues/1/comments`]: url => Number(url.searchParams.get('page')) === 1 ? first : [first[0]] })
    const client = new Gitea({ baseUrl: BASE, tokenFile: token() })
    const items = await client.pages(`/repos/${REPO}/issues/1/comments`, (await import('../src/sources/gitea-trigger.ts')).CommentSchema)
    expect(items).toHaveLength(51)
    expect(calls.filter(call => call.startsWith('GET'))).toHaveLength(2)
    routes({ '/repos/x/y': () => new Response(JSON.stringify({ message: 'denied' }), { status: 401 }) })
    await expect(client.request('GET', '/repos/x/y')).rejects.toMatchObject({ status: 401 })
    expect(GiteaError).toBeDefined()
  })
})

describe('gitea polling', () => {
  it('turns a notification into an issue trigger and its new comments, skipping the agent\'s own', async () => {
    const h = host()
    // Put the cursor before the fixtures so their messages count as new.
    h.store.set(KV.gitea.since, '2025-12-01T00:00:00Z')
    routes({
      [`/repos/${REPO}/notifications`]: () => [{ id: 7, unread: true, updated_at: '2026-01-02T00:00:00Z',
        subject: { url: `${BASE}/api/v1/repos/${REPO}/issues/1`, type: 'Issue', title: 'Fix it' } }],
      [`/repos/${REPO}/issues/1`]: () => issue(),
      [`/repos/${REPO}/issues/1/comments`]: () => [comment(10, 'alice', '@agent go'), comment(11, 'agent', 'working')],
    })
    await pollRound(h.ctx)
    const ids = h.receive.mock.calls.map(call => call[0].id)
    expect(ids).toContain(key('gitea-issue', '1'))
    expect(ids).toContain(key('gitea-comment', `${BASE}/${REPO}/issues/1#issuecomment-10`, '10', '2026-01-02T00:00:00Z'))
    expect(ids.some(id => String(id).includes('issuecomment-11'))).toBe(false)
    expect(h.store.get(KV.gitea.since)).toBeTruthy()
    expect(h.store.get(KV.gitea.cursor(1))).toBeTruthy()
  })

  it('re-reads an Issue whose Thread metadata names another instance or repository', async () => {
    const h = host()
    const now = new Date().toISOString()
    // A state directory reused for another instance leaves same-numbered threads behind; this one claims a PR elsewhere.
    h.store.threads.save({ key: 'gitea:1', ref: { source: 'gitea', id: '1' }, createdAt: now, lastAt: now,
      subscriptions: ['t1'], correlated: [], pending: [],
      meta: { number: 1, isPr: true, title: 'Fix it', url: 'http://stale.test:3000/other/repo/pulls/1' } })
    h.store.tickets.save({ id: 't1', title: 'Fix it', decisionId: 'd',
      mandate: { strength: 'explicit', policyVersion: '', basis: { via: 'listed' }, actor: { source: 'gitea', id: 'alice' }, scope: '' },
      channels: [], assignments: [], inputs: [], undelivered: [], createdAt: now, updatedAt: now,
      origin: { triggerId: 'tr', triggerIds: ['tr'] } })
    const calls = routes({
      [`/repos/${REPO}/notifications`]: () => [],
      [`/repos/${REPO}/issues/1`]: () => issue(),
      [`/repos/${REPO}/issues/1/comments`]: () => [],
    })
    await pollRound(h.ctx)
    expect(h.store.threads.get('gitea:1')?.meta).toMatchObject({ isPr: false, url: `${BASE}/${REPO}/issues/1` })
    expect(h.store.threads.get('gitea:1')?.meta.pollError).toBeUndefined()
    // The stale metadata said this number was a PR; reading its reviews would have failed with 404.
    expect(calls.some(call => call.includes('/pulls/1/reviews'))).toBe(false)
  })
})

describe('gitea channel', () => {
  const message: OutboundMessage = { id: 'reply-1', kind: 'reply', text: 'done',
    channel: { source: 'gitea', thread: 'gitea:1', address: { number: '1' } } }
  it('posts once, then recognises its marker instead of posting again', async () => {
    const h = host()
    let posted = 0
    let existing: unknown[] = []
    routes({
      [`/repos/${REPO}/issues/1/comments`]: (url) => url.pathname.includes('/comments') && url.searchParams.has('limit') ? existing : existing,
    })
    // The same path serves GET (list) and POST (create); replace the stub with a method-aware handler.
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      if ((init?.method ?? 'GET') === 'POST') { posted += 1; return new Response(JSON.stringify({ id: 5 }), { status: 201 }) }
      return new Response(JSON.stringify(existing), { status: 200 })
    })
    expect(await sendGitea({} as never, message, h.config)).toBe('sent')
    existing = [{ id: 5, body: `done\n\n<!-- dsh-superagent:reply-1 -->`, user: { login: 'agent' } }]
    expect(await sendGitea({} as never, message, h.config)).toBe('sent')
    expect(posted).toBe(1)
  })
  it('reports a deleted issue as gone', async () => {
    const h = host()
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ message: 'not found' }), { status: 404 }))
    expect(await sendGitea({} as never, message, h.config)).toBe('gone')
  })
})

describe('gitea thread context', () => {
  it('reads conversation comments and reviews oldest first', async () => {
    const h = host()
    routes({
      [`/repos/${REPO}/issues/1/comments`]: () => [comment(10, 'alice', 'first', '2026-01-02T00:00:00Z')],
      [`/repos/${REPO}/pulls/1/reviews`]: () => [{ id: 3, body: 'ok', state: 'APPROVED', user: { login: 'bob' },
        submitted_at: '2026-01-03T00:00:00Z', created_at: '2026-01-03T00:00:00Z', html_url: `${BASE}/${REPO}/pulls/1#review-3` }],
      [`/repos/${REPO}/pulls/1/reviews/3/comments`]: () => [],
    })
    const trigger = { id: 't', source: 'gitea', threads: [{ source: 'gitea', id: '1' }], actor: { source: 'gitea', id: 'alice' },
      human: true, at: '2026-01-02T00:00:00Z', text: 'x', meta: { number: 1, isPr: true, commentId: 10 } }
    const part = await giteaThreadContext.read(null as never, trigger, 'thread', undefined, h.config)
    expect(part.messages.map(message => message.from)).toEqual(['alice', 'bob'])
    expect(part.messages.map(message => message.text)).toEqual(['first', 'ok'])
  })
})
