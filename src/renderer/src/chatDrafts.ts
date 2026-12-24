const SAVE_DELAY_MS = 400

const keyOf = (projectId: string): string => `rayfin.chat.draft.${projectId}`

/**
 * What's typed in each project's message box but not sent. It outlives the chat
 * leaving the screen and, saved shortly after typing stops, Fabricator closing.
 * Not React state: only a chat that opens reads it, so typing renders nothing else.
 */
export class ChatDrafts {
  private readonly texts = new Map<string, string>()
  private readonly saves = new Map<string, number>()

  read(projectId: string): string {
    const typed = this.texts.get(projectId)
    if (typed !== undefined) return typed
    try {
      return localStorage.getItem(keyOf(projectId)) ?? ''
    } catch {
      return ''
    }
  }

  write(projectId: string, text: string): void {
    this.texts.set(projectId, text)
    window.clearTimeout(this.saves.get(projectId))
    this.saves.set(
      projectId,
      window.setTimeout(() => this.save(projectId), SAVE_DELAY_MS)
    )
  }

  /** Save what still waits to be. */
  flush(): void {
    for (const projectId of [...this.saves.keys()]) this.save(projectId)
  }

  private save(projectId: string): void {
    window.clearTimeout(this.saves.get(projectId))
    this.saves.delete(projectId)
    const text = this.texts.get(projectId) ?? ''
    try {
      if (text.trim()) localStorage.setItem(keyOf(projectId), text)
      else localStorage.removeItem(keyOf(projectId))
    } catch {
      // Storage is full or off: the draft lasts until Fabricator closes.
    }
  }
}
