// The Ask conversation, kept outside the view: leaving Ask and coming back, or
// an answer still arriving while it's closed, never loses a turn. It's saved
// on this computer each time a turn settles, and stays until New conversation.
import type {
  AskAnswer,
  AskApproval,
  AskApprovalOutcome,
  AskAttachment,
  AskEvent,
  AskFile,
  AskSource,
  AskTurn,
  ChatToolCall
} from '@shared/ipc'
import { ASK_STOPPED } from '@shared/ipc'
import { errorMessage, reportError, reportThrown } from '../../errorReport'

/** The error kept for a question Ask couldn't answer and gave no reason for. */
export const ASK_FAILED = 'Ask could not answer.'
/** Exchanges kept on disk. Older ones fall off the top. */
const MAX_SAVED = 30
/** Settling is followed by a save; a burst of settles writes once. */
const SAVE_DELAY_MS = 400
const SAVED_VERSION = 1

/** A call waiting for (or given) the user's approval. */
export interface ApprovalCard {
  approval: AskApproval
  outcome?: AskApprovalOutcome
  /** The answer is on its way to the app. */
  sending?: boolean
}

/**
 * Whether two of an answer's sources are the same: the same connector of an
 * app, whichever way it was read, or the app's own data read the same way.
 */
export function sameSource(a: AskSource, b: AskSource): boolean {
  return (
    a.projectId === b.projectId &&
    a.connector === b.connector &&
    (a.connector !== undefined || a.source === b.source)
  )
}

/** One question and its answer. */
export interface AskExchange {
  id: string
  question: string
  /** The files attached to the question. */
  files?: AskFile[]
  /** Answer text so far; grows as deltas arrive. */
  answer: string
  tools: ChatToolCall[]
  sources: AskSource[]
  /** What the answer shows: pictures, audio, video, documents and charts. */
  attachments: AskAttachment[]
  approvals: ApprovalCard[]
  status: 'thinking' | 'streaming' | 'done' | 'error' | 'stopped'
  error?: string
  elapsedMs?: number
  /** From an earlier session, picked up again. */
  restored?: boolean
}

export interface AskConversationState {
  exchanges: AskExchange[]
  /** A question is being answered. */
  busy: boolean
  /** The saved conversation is back, or there was none. */
  historyReady: boolean
}

/** How a question is asked: the model, and the files attached to it. */
export interface AskOptions {
  model?: string
  effort?: string
  files?: AskFile[]
  /** The model can't see pictures. */
  noImages?: boolean
}

export interface AskConversation {
  getState(): AskConversationState
  subscribe(listener: () => void): () => void
  /** Restore the saved conversation. Runs once; later calls wait on the first. */
  load(): Promise<void>
  /** Ask a question, after anything restored, in place of any answer still arriving. */
  ask(question: string, options?: AskOptions): Promise<void>
  stop(): void
  /** Answer a call waiting for approval. */
  approve(approvalId: string, approved: boolean): Promise<void>
  /**
   * Forget the conversation, on disk too, with the files attached to it, but
   * not `keep`: the files waiting for the next question.
   */
  startNew(keep?: string[]): void
  dispose(): void
}

export function settled(exchange: AskExchange): boolean {
  return exchange.status === 'done' || exchange.status === 'error' || exchange.status === 'stopped'
}

/** A settled exchange leaves no approval waiting. */
function closeApprovals(exchange: AskExchange): AskExchange {
  if (!exchange.approvals.some((a) => !a.outcome)) return exchange
  return {
    ...exchange,
    approvals: exchange.approvals.map((a) =>
      a.outcome ? a : { ...a, outcome: 'expired', sending: false }
    )
  }
}

function applyAnswer(prev: AskExchange, answer: AskAnswer): AskExchange {
  return closeApprovals({
    ...prev,
    answer: answer.text || prev.answer,
    sources: answer.sources.length ? answer.sources : prev.sources,
    attachments: answer.attachments?.length ? answer.attachments : prev.attachments,
    elapsedMs: answer.elapsedMs,
    status: 'done'
  })
}

/** Whether a saved attachment looks like one. */
function isAttachment(value: unknown): value is AskAttachment {
  const a = value as Partial<AskAttachment> | null
  return (
    !!a &&
    typeof a === 'object' &&
    typeof a.id === 'string' &&
    typeof a.kind === 'string' &&
    typeof a.title === 'string'
  )
}

/** Whether a saved file looks like one. */
function isFile(value: unknown): value is AskFile {
  const f = value as Partial<AskFile> | null
  return (
    !!f &&
    typeof f === 'object' &&
    typeof f.id === 'string' &&
    typeof f.name === 'string' &&
    typeof f.kind === 'string' &&
    typeof f.size === 'number'
  )
}

/** What's kept on disk: settled exchanges that said something, without step output. */
export function toSaved(exchanges: AskExchange[]): unknown {
  return {
    version: SAVED_VERSION,
    exchanges: exchanges
      .filter((e) => e.answer.trim() || e.status === 'error')
      .slice(-MAX_SAVED)
      .map((e) => {
        const kept = closeApprovals({ ...e, status: settled(e) ? e.status : 'stopped' })
        return {
          ...kept,
          restored: undefined,
          tools: kept.tools.map((t) => ({ ...t, output: undefined }))
        }
      })
  }
}

/** The exchanges in what was on disk, dropping anything that doesn't look like one. */
export function fromSaved(data: unknown): AskExchange[] {
  const rows = (data as { version?: number; exchanges?: unknown } | null)?.exchanges
  if ((data as { version?: number } | null)?.version !== SAVED_VERSION || !Array.isArray(rows))
    return []
  const out: AskExchange[] = []
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const e = row as Partial<AskExchange>
    if (typeof e.id !== 'string' || typeof e.question !== 'string') continue
    const status = e.status === 'done' || e.status === 'error' ? e.status : 'stopped'
    const files = Array.isArray(e.files) ? e.files.filter(isFile) : []
    out.push(
      closeApprovals({
        id: e.id,
        question: e.question,
        files: files.length ? files : undefined,
        answer: typeof e.answer === 'string' ? e.answer : '',
        tools: Array.isArray(e.tools) ? e.tools : [],
        sources: Array.isArray(e.sources) ? e.sources : [],
        attachments: Array.isArray(e.attachments) ? e.attachments.filter(isAttachment) : [],
        approvals: Array.isArray(e.approvals)
          ? e.approvals.filter((a) => a && typeof a === 'object' && a.approval)
          : [],
        status,
        error: typeof e.error === 'string' ? e.error : undefined,
        elapsedMs: typeof e.elapsedMs === 'number' ? e.elapsedMs : undefined,
        restored: true
      })
    )
  }
  return out.slice(-MAX_SAVED)
}

function newId(): string {
  return `ask-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

export function createAskConversation(): AskConversation {
  let state: AskConversationState = { exchanges: [], busy: false, historyReady: false }
  const listeners = new Set<() => void>()
  let loading: Promise<void> | null = null
  let saveTimer: ReturnType<typeof setTimeout> | null = null
  let unsubscribe: (() => void) | null = null
  let inflight: Promise<void> | null = null
  /**
   * The question events go to. Kept after a turn ends: Tauri can deliver the
   * terminal event after the command resolves. A new question replaces it.
   */
  let liveId: string | null = null

  function set(patch: Partial<AskConversationState>): void {
    state = { ...state, ...patch }
    for (const listener of listeners) listener()
  }

  function patchExchange(id: string, change: (prev: AskExchange) => AskExchange): void {
    if (!state.exchanges.some((e) => e.id === id)) return
    set({ exchanges: state.exchanges.map((e) => (e.id === id ? change(e) : e)) })
    if (!state.busy) scheduleSave()
  }

  function save(): void {
    if (state.exchanges.length === 0) return
    void window.api.ask.saveHistory(toSaved(state.exchanges)).catch(() => {
      // Losing the thread is a small harm; interrupting the user is a bigger one.
    })
  }

  function scheduleSave(): void {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = null
    if (state.busy || state.exchanges.length === 0) return
    saveTimer = setTimeout(() => {
      saveTimer = null
      save()
    }, SAVE_DELAY_MS)
  }

  function onEvent(askId: string, event: AskEvent): void {
    if (askId !== liveId) return
    switch (event.type) {
      case 'delta':
        patchExchange(askId, (prev) =>
          settled(prev) ? prev : { ...prev, answer: prev.answer + event.text, status: 'streaming' }
        )
        break
      case 'activity':
        patchExchange(askId, (prev) => {
          const tools = [...prev.tools]
          const at = tools.findIndex((t) => t.id === event.tool.id)
          if (at >= 0) tools[at] = event.tool
          else tools.push(event.tool)
          return { ...prev, tools }
        })
        break
      case 'source':
        patchExchange(askId, (prev) =>
          prev.sources.some((s) => sameSource(s, event.source))
            ? prev
            : { ...prev, sources: [...prev.sources, event.source] }
        )
        break
      case 'attachment':
        patchExchange(askId, (prev) =>
          prev.attachments.some((a) => a.id === event.attachment.id)
            ? prev
            : { ...prev, attachments: [...prev.attachments, event.attachment] }
        )
        break
      case 'approval':
        patchExchange(askId, (prev) =>
          prev.approvals.some((a) => a.approval.id === event.approval.id)
            ? prev
            : { ...prev, approvals: [...prev.approvals, { approval: event.approval }] }
        )
        break
      case 'approval-settled':
        patchExchange(askId, (prev) => ({
          ...prev,
          approvals: prev.approvals.map((a) =>
            a.approval.id === event.id ? { ...a, outcome: event.outcome, sending: false } : a
          )
        }))
        break
      case 'done':
        patchExchange(askId, (prev) => applyAnswer(prev, event.answer))
        break
      case 'error':
        patchExchange(askId, (prev) =>
          settled(prev) ? prev : closeApprovals({ ...prev, status: 'error', error: event.message })
        )
        break
    }
  }

  function subscribeToEvents(): void {
    unsubscribe ??= window.api.ask.onEvent(({ askId, event }) => onEvent(askId, event))
  }

  const conversation: AskConversation = {
    getState: () => state,

    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    load() {
      loading ??= (async () => {
        try {
          const saved = await window.api.ask.loadHistory()
          const restored = fromSaved(saved)
          if (restored.length) set({ exchanges: [...restored, ...state.exchanges] })
        } catch (reason) {
          reportThrown(reason, { operation: 'ask_history_load', area: 'app' })
        } finally {
          set({ historyReady: true })
        }
      })()
      return loading
    },

    async ask(question, options) {
      const text = question.trim()
      if (!text) return
      await conversation.load()
      if (inflight) {
        conversation.stop()
        await inflight
      }
      subscribeToEvents()
      const id = newId()
      liveId = id
      const history: AskTurn[] = state.exchanges
        .filter((e) => e.status === 'done' && e.answer.trim())
        .map((e) => ({ question: e.question, answer: e.answer, files: e.files?.map((f) => f.id) }))
      const files = options?.files?.length ? options.files : undefined
      if (saveTimer) {
        clearTimeout(saveTimer)
        saveTimer = null
        save()
      }
      set({
        busy: true,
        exchanges: [
          ...state.exchanges,
          {
            id,
            question: text,
            files,
            answer: '',
            tools: [],
            sources: [],
            attachments: [],
            approvals: [],
            status: 'thinking'
          }
        ]
      })
      const run = (async () => {
        try {
          const answer = await window.api.ask.ask({
            askId: id,
            question: text,
            history,
            model: options?.model,
            effort: options?.effort,
            files: files?.map((f) => f.id),
            noImages: options?.noImages || undefined
          })
          patchExchange(id, (prev) => applyAnswer(prev, answer))
        } catch (reason) {
          const message = errorMessage(reason, ASK_FAILED)
          if (message === ASK_STOPPED) {
            patchExchange(id, (prev) => closeApprovals({ ...prev, status: 'stopped' }))
          } else {
            reportError({ message, operation: 'ask_ask', area: 'app', surface: 'inline' })
            patchExchange(id, (prev) =>
              closeApprovals({ ...prev, status: 'error', error: message })
            )
          }
        } finally {
          if (liveId === id) set({ busy: false })
          scheduleSave()
        }
      })()
      inflight = run
      await run
      if (inflight === run) inflight = null
    },

    stop() {
      void window.api.ask.cancel()
    },

    async approve(approvalId, approved) {
      const owner = state.exchanges.find((e) =>
        e.approvals.some((a) => a.approval.id === approvalId)
      )
      if (!owner) return
      const mark = (sending: boolean): void =>
        patchExchange(owner.id, (prev) => ({
          ...prev,
          approvals: prev.approvals.map((a) =>
            a.approval.id === approvalId ? { ...a, sending } : a
          )
        }))
      mark(true)
      try {
        const taken = await window.api.ask.approve(approvalId, approved)
        if (!taken) {
          patchExchange(owner.id, (prev) => ({
            ...prev,
            approvals: prev.approvals.map((a) =>
              a.approval.id === approvalId && !a.outcome
                ? { ...a, outcome: 'expired', sending: false }
                : a
            )
          }))
        }
      } catch (reason) {
        mark(false)
        reportThrown(reason, { operation: 'ask_approve', area: 'app' })
      }
    },

    startNew(keep) {
      if (state.busy) conversation.stop()
      if (saveTimer) clearTimeout(saveTimer)
      saveTimer = null
      liveId = null
      set({ exchanges: [] })
      void window.api.ask.clearHistory(keep?.length ? keep : undefined).catch(() => {})
    },

    dispose() {
      unsubscribe?.()
      unsubscribe = null
      if (saveTimer) {
        clearTimeout(saveTimer)
        saveTimer = null
        save()
      }
    }
  }
  return conversation
}

let shared: AskConversation | null = null

/** The one Ask conversation, for as long as Fabricator runs. */
export function askConversation(): AskConversation {
  shared ??= createAskConversation()
  return shared
}
