/**
 * A small `gh`-compatible command line backed by a Gitea instance. Workers and the host call it as `gh`: it implements the
 * `api`, `pr`, `issue` and `auth git-credential` subcommands dsh-superagent uses, reading the instance, repository, login and
 * token file from environment variables the generated wrapper sets.
 */
import { readFile } from 'node:fs/promises'

interface Env { url: string; tokenFile: string; repo: string; login: string }
const env = (): Env => ({
  url: (process.env.DSH_GITEA_URL ?? '').replace(/\/+$/, ''),
  tokenFile: process.env.DSH_GITEA_TOKEN_FILE ?? '',
  repo: process.env.DSH_GITEA_REPO ?? '',
  login: process.env.DSH_GITEA_LOGIN ?? '',
})
/** A failed call; `status` is the HTTP status when Gitea answered. */
class CliError extends Error { constructor(message: string, readonly status?: number) { super(message) } }
const token = async (file: string): Promise<string> => {
  try { return (await readFile(file, 'utf8')).trim() }
  catch (error) { throw new CliError(`Cannot read the Gitea token file ${file}: ${String(error)}`) }
}
/** Calls one Gitea API path (without `/api/v1`) and returns the answer, throwing a CliError with Gitea's message. */
async function call<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const { url, tokenFile } = env()
  if (!url) throw new CliError('DSH_GITEA_URL is not set')
  const headers: Record<string, string> = { Authorization: `token ${await token(tokenFile)}` }
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const response = await fetch(`${url}/api/v1${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const text = await response.text()
  if (!response.ok) {
    let message = text.slice(0, 500)
    try { const parsed = JSON.parse(text) as { message?: string }; if (parsed.message) message = parsed.message } catch { /* Keep the raw text. */ }
    throw new CliError(message, response.status)
  }
  return (text ? JSON.parse(text) : undefined) as T
}
const repoPath = (path = ''): string => {
  const { repo } = env()
  if (!repo) throw new CliError('DSH_GITEA_REPO is not set')
  return `/repos/${repo}${path}`
}
/** Runs a list read across pages of 50, which the instance returns at most. */
async function pages<T = unknown>(path: string): Promise<T[]> {
  const items: T[] = []
  for (let page = 1; page <= 100; page++) {
    const separator = path.includes('?') ? '&' : '?'
    const list = await call<T[]>('GET', `${path}${separator}limit=50&page=${page}`)
    if (!Array.isArray(list)) return items
    items.push(...list)
    if (list.length < 50) break
  }
  return items
}
/** Read the `--jq` expression subset workers use: a dotted path such as `.permissions.push`, with array indexing. */
function jq(expression: string, value: unknown): string {
  let current: unknown = value
  for (const part of expression.replace(/^\./, '').split('.').filter(Boolean)) {
    const match = /^([A-Za-z0-9_-]*)((?:\[\d+\])*)$/.exec(part)
    if (!match) throw new CliError(`Unsupported --jq expression: ${expression}`)
    if (match[1]) current = (current as Record<string, unknown> | undefined)?.[match[1]!]
    for (const index of match[2]!.match(/\d+/g) ?? []) current = (current as unknown[] | undefined)?.[Number(index)]
  }
  return typeof current === 'string' ? current : JSON.stringify(current ?? null)
}
interface ApiFlags { method: string; fields: string[]; paginate: boolean; slurp: boolean; include: boolean; jq?: string }
const flagValue = (args: string[], index: number): string => {
  const value = args[index + 1]
  if (value === undefined) throw new CliError(`Missing value for ${args[index]}`)
  return value
}
/** `gh api <path> [--method M] [-f key=value] [--paginate] [--slurp] [--include] [--jq expr]`. */
async function api(args: string[]): Promise<void> {
  const flags: ApiFlags = { method: 'GET', fields: [], paginate: false, slurp: false, include: false }
  let path = ''
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === '--method' || arg === '-X') { flags.method = flagValue(args, index).toUpperCase(); index++ }
    else if (arg === '-f' || arg === '--raw-field' || arg === '-F') { flags.fields.push(flagValue(args, index)); index++ }
    else if (arg === '--paginate') flags.paginate = true
    else if (arg === '--slurp') flags.slurp = true
    else if (arg === '--include' || arg === '-i') flags.include = true
    else if (arg === '--jq' || arg === '-q') { flags.jq = flagValue(args, index); index++ }
    else if (arg === '-H' || arg === '--header') index++
    else if (!arg.startsWith('-') && !path) path = arg.replace(/^\/+/, '')
  }
  if (!path) throw new CliError('Missing API path')
  // Gitea has no check-runs; the host reads commit statuses separately, so an empty list keeps the GitHub-shaped reader working.
  if (/(?:^|\/)commits\/[^/]+\/check-runs(?:\?.*)?$/.test(path)) {
    const value = { check_runs: [] }
    const text = flags.paginate && flags.slurp ? JSON.stringify([value]) : JSON.stringify(value)
    process.stdout.write(flags.include ? `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n${text}\n` : `${text}\n`)
    return
  }
  const body = flags.fields.length
    ? Object.fromEntries(flags.fields.map(field => { const at = field.indexOf('='); if (at < 0) throw new CliError(`Missing = in ${field}`); return [field.slice(0, at), field.slice(at + 1)] }))
    : undefined
  let value: unknown
  if (flags.method === 'GET' && flags.paginate) value = await pages(`/${path}`.replace(/^\/api\/v1/, ''))
  else value = await call(flags.method, `/${path}`.replace(/^\/api\/v1/, ''), body)
  let text = flags.jq ? jq(flags.jq, value) : JSON.stringify(value === undefined ? null : value)
  if (flags.paginate && flags.slurp) text = JSON.stringify([Array.isArray(value) ? value : [value]])
  process.stdout.write(flags.include ? `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n${text}\n` : `${text}\n`)
}
const option = (args: string[], names: string[], fallback = ''): string => {
  for (let index = 0; index < args.length; index++) if (names.includes(args[index]!)) return args[index + 1] ?? fallback
  return fallback
}
/** `gh pr create`, `pr view`, `pr comment`, `pr merge`, and `gh issue comment`. */
async function pr(args: string[]): Promise<void> {
  const [command, ...rest] = args
  if (command === 'create') {
    const head = option(rest, ['--head', '-H'])
    const base = option(rest, ['--base', '-B'])
    const fill = rest.includes('--fill')
    const title = option(rest, ['--title', '-t']) || head.split(':').at(-1) || head
    const body = option(rest, ['--body', '-b'])
    if (!head) throw new CliError('pr create needs --head')
    const pull = await call<{ html_url: string }>('POST', repoPath('/pulls'), { head, base: base || 'main', title, body,
      draft: rest.includes('--draft') })
    process.stdout.write(`${pull.html_url}\n`)
    return
  }
  const number = Number(rest.find(arg => /^\d+$/.test(arg)))
  if (!number) throw new CliError('Missing pull request number')
  if (command === 'view') {
    const pull = await call<Record<string, unknown>>('GET', repoPath(`/pulls/${number}`))
    const fields = option(rest, ['--json']).split(',').filter(Boolean)
    if (!fields.length) { process.stdout.write(`${String(pull.title ?? '')} #${number} ${String(pull.state ?? '')}\n`); return }
    const map: Record<string, unknown> = { number, title: pull.title, state: pull.state, merged: pull.merged, url: pull.html_url,
      body: pull.body, isDraft: pull.draft, headRefName: (pull.head as { ref?: string } | undefined)?.ref,
      baseRefName: (pull.base as { ref?: string } | undefined)?.ref }
    process.stdout.write(`${JSON.stringify(Object.fromEntries(fields.map(field => [field, map[field] ?? null])))}\n`)
    return
  }
  if (command === 'comment') {
    await call('POST', repoPath(`/issues/${number}/comments`), { body: option(rest, ['--body', '-b']) })
    return
  }
  if (command === 'merge') {
    const method = rest.includes('--squash') ? 'squash' : rest.includes('--rebase') ? 'rebase' : rest.includes('--merge') ? 'merge' : 'merge'
    // The prompts separate enabling auto-merge from merging; never turn `--auto` into an immediate merge.
    if (rest.includes('--disable-auto')) { await call('DELETE', repoPath(`/pulls/${number}/merge`)); return }
    const auto = rest.includes('--auto')
    const head = option(rest, ['--match-head-commit'])
    await call('POST', repoPath(`/pulls/${number}/merge`), {
      Do: method,
      ...(auto ? { merge_when_checks_succeed: true } : {}),
      ...(head ? { head_commit_id: head } : {}),
    })
    return
  }
  throw new CliError(`Unsupported pr command: ${command}`)
}
async function issue(args: string[]): Promise<void> {
  const [command, ...rest] = args
  const number = Number(rest.find(arg => /^\d+$/.test(arg)))
  if (command === 'comment' && number) {
    await call('POST', repoPath(`/issues/${number}/comments`), { body: option(rest, ['--body', '-b']) })
    return
  }
  throw new CliError(`Unsupported issue command: ${command}`)
}
/** `gh auth git-credential`: answers git's credential protocol with the agent account and its token. */
async function auth(args: string[]): Promise<void> {
  if (args[0] === 'status') {
    const who = env().login
    process.stdout.write(`Logged in to ${env().url} as ${who}\n`)
    return
  }
  if (args[0] !== 'git-credential') throw new CliError(`Unsupported auth command: ${args[0]}`)
  const input = await new Promise<string>(resolve => {
    let text = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', chunk => { text += chunk })
    process.stdin.on('end', () => resolve(text))
  })
  // git runs a `!` helper with the operation as an argument, and older callers send it on stdin.
  const action = args[1] ?? input.split('\n')[0]?.trim()
  if (action !== 'get') return
  process.stdout.write(`username=${env().login}\npassword=${await token(env().tokenFile)}\n`)
}
const main = async (): Promise<void> => {
  const [command, ...args] = process.argv.slice(2)
  if (command === 'api') await api(args)
  else if (command === 'pr') await pr(args)
  else if (command === 'issue') await issue(args)
  else if (command === 'auth') await auth(args)
  else if (command === '--version' || command === 'version') process.stdout.write('gh version dsh-superagent-gitea\n')
  else if (!command) throw new CliError('Usage: gh api|pr|issue|auth ...')
  else throw new CliError(`Unsupported command: ${command}`)
}
main().catch((error: unknown) => {
  const status = error instanceof CliError ? error.status : undefined
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`${JSON.stringify({ error: { ...(status ? { code: status } : {}), message } })}\n`)
  process.exit(status === 401 || status === 403 ? 1 : 1)
})