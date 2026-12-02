import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveGitea } from '../src/deployment.ts'
import { writeEnvironment } from '../src/infra/environment.ts'
import { giteaKind } from '../src/sources/gitea.ts'
import { SetupError } from '../src/setup.ts'
import { testMachine } from './fixtures/deployment.ts'

const cleanups: (() => void)[] = []
afterEach(() => { vi.unstubAllGlobals(); for (const clean of cleanups.splice(0)) clean() })
function workspace(): { stateDir: string; tokenFile: string; config: Record<string, string> } {
  const stateDir = mkdtempSync(join(tmpdir(), 'gitea-deploy-'))
  const tokenFile = join(stateDir, 'token')
  writeFileSync(tokenFile, 'secret\n', { mode: 0o600 })
  cleanups.push(() => rmSync(stateDir, { recursive: true, force: true }))
  return { stateDir, tokenFile, config: { baseUrl: 'http://gitea.test:3000', repository: 'acme/widgets', tokenFile, account: 'agent' } }
}
const replies = (table: Record<string, unknown>) => vi.stubGlobal('fetch', async (input: string | URL | Request) => {
  const path = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url).pathname.replace('/api/v1', '')
  const value = table[path]
  return value === undefined
    ? new Response(JSON.stringify({ message: 'not found' }), { status: 404 })
    : new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } })
})

describe('gitea deployment', () => {
  it('resolves the instance, the token account, and push access', async () => {
    const { stateDir, config } = workspace()
    replies({
      '/user': { login: 'agent', email: '' },
      '/repos/acme/widgets': { full_name: 'acme/widgets', default_branch: 'main', permissions: { push: true } },
    })
    const deployment = await resolveGitea(testMachine({ stateDir }), config)
    expect(deployment).toMatchObject({ provider: 'gitea', repository: 'acme/widgets',
      github: { cli: join(stateDir, 'gitea-gh'), login: 'agent', noreply: 'agent@gitea.test' },
      gitea: { baseUrl: 'http://gitea.test:3000', tokenFile: config.tokenFile, login: 'agent', email: 'agent@gitea.test' } })
  })
  it('refuses a mismatched account and a read-only repository', async () => {
    const { stateDir, config } = workspace()
    replies({ '/user': { login: 'someone-else' }, '/repos/acme/widgets': { full_name: 'acme/widgets', default_branch: 'main', permissions: { push: true } } })
    await expect(resolveGitea(testMachine({ stateDir }), config)).rejects.toMatchObject({ code: 'giteaAccountMismatch' })
    replies({ '/user': { login: 'agent' }, '/repos/acme/widgets': { full_name: 'acme/widgets', default_branch: 'main', permissions: { push: false } } })
    await expect(resolveGitea(testMachine({ stateDir }), config)).rejects.toMatchObject({ code: 'giteaRepositoryReadOnly' })
  })
  it('writes a gh wrapper and a Gitea credential helper for workers', async () => {
    const { stateDir, config } = workspace()
    replies({ '/user': { login: 'agent' }, '/repos/acme/widgets': { full_name: 'acme/widgets', default_branch: 'main', permissions: { push: true } } })
    const deployment = await resolveGitea(testMachine({ stateDir }), config)
    await writeEnvironment(deployment, [])
    const wrapper = readFileSync(join(stateDir, 'gitea-gh'), 'utf8')
    expect(wrapper).toContain("DSH_GITEA_URL='http://gitea.test:3000'")
    expect(wrapper).toContain("DSH_GITEA_LOGIN='agent'")
    expect(wrapper).toContain('gitea-cli.js')
    const gitconfig = readFileSync(join(stateDir, 'worker-gitconfig'), 'utf8')
    expect(gitconfig).toContain('[credential "http://gitea.test:3000"]')
    expect(gitconfig).toContain('gitea-gh')
    expect(gitconfig).not.toContain('github.com')
    // The built-in prompts name the forge through these variables; a Gitea deployment fills them with its own account.
    const forge = deployment.gitea!
    const values = giteaKind.environment!.values({ deployment, config: { baseUrl: forge.baseUrl, repository: deployment.repository,
      tokenFile: forge.tokenFile, account: forge.login, bots: [], pollSeconds: 60, failuresBeforeError: 3,
      observeIssues: false, observePulls: false, observeComments: false, observeCi: false } })
    expect(values).toMatchObject({ DSH_SUPERAGENT_GITHUB_REPOSITORY: 'acme/widgets', DSH_SUPERAGENT_GITHUB_ACCOUNT: 'agent',
      DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL: 'agent@gitea.test', DSH_SUPERAGENT_GITHUB_NUMBER: '' })
  })
  it('reports a missing token file as a setup problem', async () => {
    const { stateDir, config } = workspace()
    replies({ '/user': { login: 'agent' } })
    const missing = { ...config, tokenFile: join(stateDir, 'missing') }
    await expect(resolveGitea(testMachine({ stateDir }), missing)).rejects.toBeInstanceOf(SetupError)
  })
})