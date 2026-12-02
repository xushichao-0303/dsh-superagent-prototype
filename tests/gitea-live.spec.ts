/**
 * Live check against a real Gitea instance, skipped unless GITEA_LIVE_URL, GITEA_LIVE_TOKEN, GITEA_LIVE_REPO,
 * GITEA_LIVE_ACCOUNT and GITEA_LIVE_HUMAN_TOKEN are set. It creates one issue, polls it through the real Source,
 * replies through the real Channel, then deletes the issue.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Engine, key, type Assessor, type Executor, type Trigger } from '../src/core/index.ts'
import { SettingsSchema, settingsPolicy } from '../src/policy.ts'
import { SourceRegistry } from '../src/sources/registry.ts'
import { Store } from '../src/app/store.ts'
import { Commands } from '../src/infra/commands.ts'
import { sourceContextOf, type SourceContextDeps } from '../src/app/source-context.ts'
import { KV } from '../src/kv.ts'
import { giteaKind, pollRound } from '../src/sources/gitea.ts'
import { sendGitea } from '../src/sources/gitea-channel.ts'
import type { OutboundMessage } from '../src/core/index.ts'
import { testDeployment } from './fixtures/deployment.ts'

const BASE = process.env.GITEA_LIVE_URL ?? ''
const TOKEN = process.env.GITEA_LIVE_TOKEN ?? ''
const HUMAN = process.env.GITEA_LIVE_HUMAN_TOKEN ?? ''
const REPO = process.env.GITEA_LIVE_REPO ?? ''
const ACCOUNT = process.env.GITEA_LIVE_ACCOUNT ?? ''
const enabled = Boolean(BASE && TOKEN && HUMAN && REPO && ACCOUNT)
const directory = enabled ? mkdtempSync(join(tmpdir(), 'gitea-live-')) : ''
const tokenFile = enabled ? join(directory, 'token') : ''
if (enabled) writeFileSync(tokenFile, TOKEN, { mode: 0o600 })
afterAll(() => { if (directory) rmSync(directory, { recursive: true, force: true }) })
const api = async (method: string, path: string, body?: unknown, token = HUMAN) => {
  const response = await fetch(`${BASE}/api/v1${path}`, { method,
    headers: { Authorization: `token ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { status: response.status, json: await response.json().catch(() => null) }
}

describe.skipIf(!enabled)('gitea live instance', () => {
  it('turns a new issue mention into a trigger and posts a reply once', async () => {
    const store = new Store(join(directory, 'db.sqlite'))
    const config = { baseUrl: BASE, repository: REPO, tokenFile, account: ACCOUNT, bots: [], pollSeconds: 60,
      failuresBeforeError: 3, observeIssues: false, observePulls: false, observeComments: false, observeCi: false }
    store.saveSettings(SettingsSchema.parse({ sources: { gitea: { enabled: true, config } },
      policy: { sources: { gitea: { allowed: [{ id: process.env.GITEA_LIVE_HUMAN ?? '' }] } } } }))
    const sources = new SourceRegistry(() => store.settings())
    sources.register(giteaKind)
    const assessor: Assessor = { request: () => {} }
    const executor: Executor = { start: () => {}, deliver: () => {}, stop: () => {} }
    const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources), assessor, executor,
      outbox: { send: () => {}, status: () => undefined, withdraw: () => {} } })
    const received: Trigger[] = []
    const deps: SourceContextDeps = { store, engine, outbox: { send: () => {} },
      commands: new Commands(() => testDeployment(), {}, new AbortController().signal), sources, deployment: testDeployment(),
      ready: Promise.resolve(), configured: () => true, receive: trigger => { received.push(trigger); return engine.receive(trigger) } }
    const ctx = sourceContextOf(deps, giteaKind)
    const mark = `probe-${Date.now()}`
    const created = await api('POST', `/repos/${REPO}/issues`, { title: `live probe ${mark}`, body: `@${ACCOUNT} ${mark}` })
    expect(created.status).toBe(201)
    const number = created.json.number as number
    store.set(KV.gitea.since, new Date(Date.now() - 60_000).toISOString())
    try {
      // Gitea creates the mention notification asynchronously; give it a few seconds.
      for (let attempt = 0; attempt < 10 && !received.length; attempt++) {
        if (attempt) await new Promise(resolve => setTimeout(resolve, 1000))
        await pollRound(ctx)
      }
      expect(received.map(trigger => trigger.id)).toContain(key('gitea-issue', String(number)))
      const message: OutboundMessage = { id: `live-${mark}`, kind: 'reply', text: `收到 ${mark}`,
        channel: { source: 'gitea', thread: `gitea:${number}`, address: { number: String(number) } } }
      expect(await sendGitea({} as never, message, config)).toBe('sent')
      expect(await sendGitea({} as never, message, config)).toBe('sent')
      const comments = await api('GET', `/repos/${REPO}/issues/${number}/comments`)
      const mine = (comments.json as { body: string }[]).filter(comment => comment.body.includes(`live-${mark}`))
      expect(mine).toHaveLength(1)
    } finally {
      await api('DELETE', `/repos/${REPO}/issues/${number}`).catch(() => undefined)
      store.close()
    }
  }, 30_000)
})