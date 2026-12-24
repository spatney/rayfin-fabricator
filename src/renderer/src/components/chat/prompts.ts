import type { UIChatMessage } from './types'

/**
 * The prompt behind "Try again". The Copilot session keeps its context and the
 * previous attempt's file changes stay, so the request is framed as a fresh
 * attempt rather than silently repeated.
 */
export function tryAgainPrompt(original: string): string {
  return `Let's try that again. Take a fresh approach to my previous request, improving on your last attempt:\n\n${original}`
}

/**
 * Goes ahead of the next message once the user undid the last turn's changes:
 * Copilot's session still remembers making them.
 */
export const UNDONE_NOTE =
  "[Fabricator: The user undid the file changes from your last turn, so the app's files are back to how they were before it. Read files again before you rely on those changes, and don't make them again unless the user asks.]\n\n"

/**
 * Whether Copilot still has to hear that: no message since has got through to
 * it. One that failed before Copilot did anything, such as while offline, hasn't.
 */
export function owesUndoneNote(messages: readonly UIChatMessage[]): boolean {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const turn = messages[i]
    if (turn.role !== 'assistant') continue
    if (turn.undone) return true
    const did = turn.tools.length > 0 || turn.segments?.some((s) => s.kind !== 'interjection')
    if (did || turn.text || !(turn.error || turn.stopped || turn.interrupted)) return false
  }
  return false
}
