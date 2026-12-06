/** Canonical v1 ordered wire intent, shared by Host and Client before receipt resolution. */
import { assertNever } from '@deepseek-ai/dsh-util-values'
import type { SessionPromptRequest } from './types.ts'

export function promptProofInput(request: SessionPromptRequest): string {
  const parts = request.content.map((part) => {
    switch (part.type) {
      case 'text': return ['text', part.text]
      case 'file': return ['file', part.receiptId]
      case 'image': return ['image', part.mediaType, part.data, part.name ?? null]
      default: return assertNever(part)
    }
  })
  return JSON.stringify([request.sessionId, request.requestId, request.mode, parts])
}
