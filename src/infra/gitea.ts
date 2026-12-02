/** Minimal Gitea REST client for the Gitea Source: token file, JSON in and out, and bounded page reads. */
import { readFile } from 'node:fs/promises'
import type { z } from 'zod'

/** A failed Gitea call; `status` is the HTTP status when the instance answered. */
export class GiteaError extends Error {
  constructor(message: string, readonly status?: number) { super(message) }
}

export interface GiteaOptions {
  /** Instance root such as `http://gitea.example:3000`, without `/api/v1`. */
  baseUrl: string
  /** Absolute path of a file holding an access token; reread on every request so rotating it needs no restart. */
  tokenFile: string
  /** Injected for tests; defaults to the global `fetch`. */
  fetch?: typeof fetch
}

/** Reads a token file and returns its trimmed contents; a missing or empty file is reported with its path. */
export async function readTokenFile(path: string): Promise<string> {
  let text: string
  try { text = await readFile(path, 'utf8') }
  catch (error) { throw new GiteaError(`Cannot read the Gitea token file ${path}: ${String(error)}`) }
  const token = text.trim()
  if (!token) throw new GiteaError(`The Gitea token file ${path} is empty`)
  return token
}

/** Appends `params` to a path without replacing query parameters the caller already set. */
function withQuery(path: string, params: Record<string, string>): string {
  const [base = path, query = ''] = path.split('?')
  const search = new URLSearchParams(query)
  for (const [name, value] of Object.entries(params)) if (!search.has(name)) search.set(name, value)
  return `${base}?${search.toString()}`
}

/** One Gitea instance and the account a token file belongs to; every call reads the token again. */
export class Gitea {
  private readonly root: string
  private readonly fetchImpl: typeof fetch
  constructor(private readonly options: GiteaOptions) {
    this.root = options.baseUrl.replace(/\/+$/, '')
    // Resolve the global lazily so tests can replace it after the client is built.
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init))
  }
  get baseUrl(): string { return this.root }
  /** Instance web page of an issue or pull request. */
  page(repository: string, number: number, pr = false): string {
    return `${this.root}/${repository}/${pr ? 'pulls' : 'issues'}/${number}`
  }
  /** Calls one API path such as `/repos/owner/name/issues/1`, parses the JSON answer, and validates it with `schema` when given. */
  async request<T>(method: string, path: string, body?: unknown, schema?: z.ZodType<T>): Promise<T> {
    const token = await readTokenFile(this.options.tokenFile)
    const headers: Record<string, string> = { Authorization: `token ${token}` }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    let response: Response
    try {
      response = await this.fetchImpl(`${this.root}/api/v1${path}`, { method, headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    } catch (error) { throw new GiteaError(`Gitea ${method} ${path} failed: ${String(error)}`) }
    const text = await response.text()
    if (!response.ok) {
      let message = text.slice(0, 300)
      try { const parsed = JSON.parse(text) as { message?: string }; if (parsed.message) message = parsed.message } catch { /* Non-JSON diagnostics are kept. */ }
      throw new GiteaError(`Gitea ${method} ${path} returned ${response.status}: ${message}`, response.status)
    }
    const value: unknown = text ? JSON.parse(text) : undefined
    return schema ? schema.parse(value) : value as T
  }
  /** Reads every page of a list path, 50 items per page (the instance's default maximum), skipping and counting invalid items. */
  async pages<T>(path: string, item: z.ZodType<T>, tally?: { skipped: number }): Promise<T[]> {
    const items: T[] = []
    for (let page = 1; page <= 100; page++) {
      const list = await this.request<unknown[]>('GET', withQuery(path, { limit: '50', page: String(page) }))
      if (!Array.isArray(list)) throw new GiteaError(`Gitea ${path} did not return a list`)
      for (const value of list) {
        const parsed = item.safeParse(value)
        if (parsed.success) items.push(parsed.data)
        else if (tally) tally.skipped++
      }
      if (list.length < 50) break
    }
    return items
  }
}