/** Gitea outbound channel: posts issue/PR comments and review thread replies under the agent account. */
import type { OutboundMessage } from '../core/index.ts'
import { GiteaError } from '../infra/gitea.ts'
import type { SourceContext } from './host.ts'
import type { ChannelLink, ChannelLinks } from './kind.ts'
import { giteaClient, type GiteaConfig } from './gitea-config.ts'
import { CommentSchema } from './gitea-trigger.ts'

/** True when the issue or PR can never take another comment: deleted (410), missing (404), or locked (403). */
const gone = (error: unknown): boolean => error instanceof GiteaError
  && (error.status === 410 || error.status === 404 || (error.status === 403 && /locked/i.test(error.message)))
/** Posts a comment or review-thread reply with an embedded marker so a retried send does not duplicate it. */
export async function sendGitea(host: Pick<SourceContext, 'commands'>, message: OutboundMessage, config?: GiteaConfig): Promise<'sent' | 'gone'> {
  if (!config) throw new Error('The Gitea Source is not configured')
  const client = giteaClient(config)
  const number = Number(message.channel.address.number)
  if (!number) throw new Error('Missing Gitea reply target')
  const marker = `<!-- dsh-superagent:${message.id} -->`
  try {
    const discussion = Number(message.channel.address.discussion)
    if (discussion) {
      await client.request('POST', `/repos/${config.repository}/pulls/${number}/comments/${discussion}/replies`,
        { body: `${message.text}\n\n${marker}` })
      return 'sent'
    }
    const comments = await client.pages(`/repos/${config.repository}/issues/${number}/comments`, CommentSchema)
    if (comments.some(comment => (comment.body ?? '').includes(marker))) return 'sent'
    await client.request('POST', `/repos/${config.repository}/issues/${number}/comments`, { body: `${message.text}\n\n${marker}` })
    return 'sent'
  } catch (error) {
    if (gone(error)) return 'gone'
    throw error
  }
}
/** Link and label for a Gitea thread address; the URL is stored on the address when the Trigger was built. */
export function giteaLink(address: Record<string, string>, _links: ChannelLinks): ChannelLink {
  const number = address.number ?? ''
  return { url: address.url ?? '', label: { zh: `Gitea #${number}`, en: `Gitea #${number}` } }
}