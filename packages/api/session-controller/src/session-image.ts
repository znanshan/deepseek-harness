/** Durable image occurrence admission for the Session Controller. */
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-agent/types'

/**
 * Whether a retained exact Session log contains the requested image identity.
 * Only typed message content and admitted Inbox insertions are authority;
 * arbitrary tool arguments, opaque metadata and text are not references.
 * Fork-inherited events count in the same log without a separate lineage ACL.
 * @param events - exact live or prepared Session events.
 * @param ref - requested image reference (the store separately verifies bytes).
 * @returns whether the intrinsic image identity occurs in that log.
 */
export function hasSessionImage(events: readonly SessionEvent[], ref: ImageAttachmentRef): boolean {
  const contains = (content: readonly ContentBlock[]): boolean => content.some((block) => {
    if (block.type !== 'image') return false
    const image = block.attachment
    return image.attachmentId === ref.attachmentId && image.mediaType === ref.mediaType
      && image.bytes === ref.bytes && image.width === ref.width && image.height === ref.height
  })
  return events.some((event) => {
    switch (event.type) {
      case 'user/message': return contains(event.data.content)
      case 'system/message':
      case 'developer/message':
      case 'assistant/message':
      case 'tool/result': return contains(event.data.message.content)
      case 'agent/inbox/spliced': return event.data.inserted.some(message => contains(message.content))
      default: return false
    }
  })
}
