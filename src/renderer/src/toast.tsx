import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type JSX,
} from 'react'
import { inferArea, reportError, reportEvent } from './errorReport'
import { inEnglish, useTranslation } from './i18n'

export type ToastKind = 'success' | 'error' | 'info'

/** What a toast offers to do. Doing it dismisses the toast. */
export interface ToastAction {
  label: string
  run: () => void
}

export interface ToastOptions {
  /** Optional bold title shown above the message. */
  title?: string
  /** A step to take from here, such as opening what the toast is about. */
  action?: ToastAction
  /** Milliseconds before auto-dismiss; `0` keeps it until dismissed. Defaults by kind. */
  duration?: number
  /**
   * Set `false` when the caller already recorded this (usually via
   * `reportThrown`, which keeps the stack trace, or `reportEvent` with more
   * context). Stops the same thing being written to the activity journal twice,
   * which would crowd out other entries in the recent window the Help assistant
   * reads.
   */
  record?: boolean
}

interface Toast {
  id: number
  kind: ToastKind
  message: string
  title?: string
  action?: ToastAction
  duration: number
}

export interface ToastApi {
  show: (kind: ToastKind, message: string, opts?: ToastOptions) => number
  success: (message: string, opts?: ToastOptions) => number
  error: (message: string, opts?: ToastOptions) => number
  info: (message: string, opts?: ToastOptions) => number
  dismiss: (id: number) => void
}

/** Errors linger longer than confirmations; both auto-dismiss by default. */
const DEFAULT_DURATION: Record<ToastKind, number> = {
  success: 4000,
  info: 5000,
  error: 8000
}

/** A toast with something to do leaves time to reach its button. */
const ACTION_DURATION = 10_000

/** Most recent toasts win; the stack is capped so it can't grow without bound. */
const MAX_TOASTS = 3

/** A countdown paused while you read the toast resumes with at least this long left. */
const MIN_RESUME_MS = 1500

const ICON: Record<ToastKind, string> = {
  success: 'pass',
  error: 'error',
  info: 'info'
}

const ToastContext = createContext<ToastApi | null>(null)

/**
 * No-op fallback returned when {@link useToast} is called without a provider in
 * the tree. Toasts are auxiliary feedback, so a momentarily-missing provider
 * (e.g. a hot-reload remount that swaps the context instance) must degrade
 * silently rather than crash the whole app — mirroring the graceful fallback the
 * overlay hooks use.
 */
const NOOP_TOAST: ToastApi = {
  show: () => -1,
  success: () => -1,
  error: () => -1,
  info: () => -1,
  dismiss: () => {}
}

/** Access the toast API. Intended to be called within a {@link ToastProvider}. */
export function useToast(): ToastApi {
  const ctx = useContext(ToastContext)
  if (!ctx) {
    if (import.meta.env.DEV) {
      console.warn('useToast called outside <ToastProvider>; toasts are disabled for this render.')
    }
    return NOOP_TOAST
  }
  return ctx
}

export function ToastProvider({ children }: { children: ReactNode }): JSX.Element {
  const [toasts, setToasts] = useState<Toast[]>([])
  const toastsRef = useRef<Toast[]>([])
  const idRef = useRef(0)
  /** Each timed toast's countdown: running (`timer`), or paused with `left` to go. */
  const timers = useRef(
    new Map<number, { timer?: ReturnType<typeof setTimeout>; due: number; left: number }>()
  )

  const update = useCallback((change: (list: Toast[]) => Toast[]): void => {
    toastsRef.current = change(toastsRef.current)
    setToasts(toastsRef.current)
  }, [])

  const dismiss = useCallback(
    (id: number): void => {
      update((list) => list.filter((t) => t.id !== id))
      const timer = timers.current.get(id)?.timer
      if (timer) clearTimeout(timer)
      timers.current.delete(id)
    },
    [update]
  )

  const schedule = useCallback(
    (id: number, ms: number): void => {
      const running = timers.current.get(id)?.timer
      if (running) clearTimeout(running)
      timers.current.set(id, {
        timer: setTimeout(() => dismiss(id), ms),
        due: Date.now() + ms,
        left: ms
      })
    },
    [dismiss]
  )

  /** Hold a toast while it's pointed at or focused, so it can be read. */
  const pause = useCallback((id: number): void => {
    const countdown = timers.current.get(id)
    if (!countdown?.timer) return
    clearTimeout(countdown.timer)
    timers.current.set(id, { due: countdown.due, left: Math.max(countdown.due - Date.now(), 0) })
  }, [])

  const resume = useCallback(
    (id: number): void => {
      const countdown = timers.current.get(id)
      if (countdown && !countdown.timer) schedule(id, Math.max(countdown.left, MIN_RESUME_MS))
    },
    [schedule]
  )

  const show = useCallback(
    (kind: ToastKind, message: string, opts?: ToastOptions): number => {
      // Everything the user is *told* is recorded, so the Help assistant can
      // explain it later. Successes matter as much as errors: without them, a
      // journal of pure failure makes a working app look broken and hides the
      // fact that a retry went through. This is the one place they all pass
      // through, unless the caller already recorded it with more detail.
      if (opts?.record !== false) {
        const text = opts?.title ? `${opts.title}: ${message}` : message
        // The parts of the app are told apart by English words.
        const area = inferArea(inEnglish(opts?.title ?? ''), inEnglish(message))
        if (kind === 'error') {
          reportError({ surface: 'toast', message: text, area })
        } else {
          reportEvent(area, kind === 'success' ? `${area}.succeeded` : `${area}.notice`, text)
        }
      }
      const duration = opts?.duration ?? (opts?.action ? ACTION_DURATION : DEFAULT_DURATION[kind])
      // The same news again refreshes the toast already showing it rather than stacking a copy.
      const same = toastsRef.current.find(
        (t) => t.kind === kind && t.message === message && t.title === opts?.title
      )
      if (same) {
        const countdown = timers.current.get(same.id)
        if (countdown && !countdown.timer) {
          // Paused under the pointer: it starts over once the pointer leaves.
          timers.current.set(same.id, { due: Date.now() + duration, left: duration })
        } else if (duration > 0) {
          schedule(same.id, duration)
        }
        // Its button does what the latest one asked for: another project can have the same name.
        update((list) => list.map((t) => (t.id === same.id ? { ...t, action: opts?.action } : t)))
        return same.id
      }
      const id = (idRef.current += 1)
      update((list) => {
        const next = [
          ...list,
          { id, kind, message, title: opts?.title, action: opts?.action, duration }
        ]
        for (const dropped of next.slice(0, -MAX_TOASTS)) {
          const timer = timers.current.get(dropped.id)?.timer
          if (timer) clearTimeout(timer)
          timers.current.delete(dropped.id)
        }
        return next.slice(-MAX_TOASTS)
      })
      if (duration > 0) schedule(id, duration)
      return id
    },
    [schedule, update]
  )

  // Clear any pending timers when the provider unmounts.
  useEffect(() => {
    const map = timers.current
    return () => {
      map.forEach((t) => {
        if (t.timer) clearTimeout(t.timer)
      })
      map.clear()
    }
  }, [])

  const api = useMemo<ToastApi>(
    () => ({
      show,
      success: (m, o) => show('success', m, o),
      error: (m, o) => show('error', m, o),
      info: (m, o) => show('info', m, o),
      dismiss
    }),
    [show, dismiss]
  )

  return (
    <ToastContext.Provider value={api}>
      {children}
      <ToastHost toasts={toasts} onDismiss={dismiss} onPause={pause} onResume={resume} />
    </ToastContext.Provider>
  )
}

/**
 * Toasts sit under the app bar at the left: the chat column there is HTML, while
 * the live preview on the right is a native view that would paint over them, and
 * the bottom left is the chat's message box.
 */
function ToastHost({
  toasts,
  onDismiss,
  onPause,
  onResume
}: {
  toasts: Toast[]
  onDismiss: (id: number) => void
  onPause: (id: number) => void
  onResume: (id: number) => void
}): JSX.Element | null {
  const { t } = useTranslation('app')
  if (toasts.length === 0) return null
  return (
    <div className="toast-host" role="region" aria-label={t('toast.region')}>
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className={`toast toast--${toast.kind}${toast.duration === 0 ? ' toast--stays' : ''}`}
          role={toast.kind === 'error' ? 'alert' : 'status'}
          aria-live={toast.kind === 'error' ? 'assertive' : 'polite'}
          onMouseEnter={() => onPause(toast.id)}
          onMouseLeave={() => onResume(toast.id)}
          onFocus={() => onPause(toast.id)}
          onBlur={() => onResume(toast.id)}
        >
          <span className={`toast-icon codicon codicon-${ICON[toast.kind]}`} aria-hidden="true" />
          <div className="toast-body">
            {toast.title && <div className="toast-title">{toast.title}</div>}
            <div className="toast-msg">{toast.message}</div>
            {toast.action && (
              <button
                type="button"
                className="toast-action"
                onClick={() => {
                  onDismiss(toast.id)
                  toast.action?.run()
                }}
              >
                {toast.action.label}
              </button>
            )}
          </div>
          <button
            type="button"
            className="toast-close"
            aria-label={t('toast.dismiss')}
            onClick={() => onDismiss(toast.id)}
          >
            <span className="codicon codicon-close" aria-hidden="true" />
          </button>
        </div>
      ))}
    </div>
  )
}
