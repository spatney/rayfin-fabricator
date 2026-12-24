import type { UIChatMessage } from './types'

/** What a running turn needs from the user: a plan's decision, an answer, or an approval. */
export type AwaitedInput = 'decision' | 'answer' | 'approval'

/** What `message`'s turn waits on the user for, or null while it works (or has ended). */
export function awaitedInput(message: UIChatMessage): AwaitedInput | null {
  if (!message.pending || message.stopped) return null
  if (message.plan?.phase === 'review' || message.plan?.phase === 'clarifying') return 'decision'
  if (message.questions?.some((q) => q.state === 'pending')) return 'answer'
  if (message.supportingReviews?.some((r) => r.state === 'pending')) return 'approval'
  return null
}
