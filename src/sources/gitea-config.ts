/** Gitea Source configuration: instance, repository, token file, agent account, and polling switches. */
import { z } from 'zod'
import { Gitea } from '../infra/gitea.ts'

// Every field defaults to empty so a freshly installed instance, which has no stored configuration, is still valid:
// the registry parses an unconfigured kind and must not fail. Setup treats an incomplete set as "not configured".
export const GiteaConfigSchema = z.object({
  baseUrl: z.string().trim().regex(/^(https?:\/\/\S+)?$/, 'http(s)://host[:port]').default('')
    .describe('Instance root, such as http://gitea.example:3000'),
  repository: z.string().trim().regex(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)?$/, 'owner/name').default(''),
  tokenFile: z.string().trim().default(''),
  account: z.string().trim().regex(/^[A-Za-z0-9_.-]*$/).default(''),
  bots: z.array(z.object({ id: z.string().trim().min(1) }).strict()).default([]),
  pollSeconds: z.number().int().min(10).max(3600).default(60),
  failuresBeforeError: z.number().int().min(1).max(20).default(3),
  observeIssues: z.boolean().default(false),
  observePulls: z.boolean().default(false),
  observeComments: z.boolean().default(false),
  observeCi: z.boolean().default(false),
}).strict()
export type GiteaConfig = z.infer<typeof GiteaConfigSchema>

const clients = new Map<string, Gitea>()
/** Returns the client for one configuration, reusing it so a polling loop keeps one object per instance. */
export function giteaClient(config: Pick<GiteaConfig, 'baseUrl' | 'tokenFile'>): Gitea {
  const key = `${config.baseUrl}\u0000${config.tokenFile}`
  let client = clients.get(key)
  if (!client) { client = new Gitea({ baseUrl: config.baseUrl, tokenFile: config.tokenFile }); clients.set(key, client) }
  return client
}