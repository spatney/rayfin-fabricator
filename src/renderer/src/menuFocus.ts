import type { KeyboardEvent } from 'react'

/** A horizontal tab list has one Tab stop. Arrows move focus and activate
 * the next tab through the same handler as a pointer click. */
export function moveTabFocus(e: KeyboardEvent<HTMLElement>): void {
  if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
  const tabs = Array.from(
    e.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="tab"]:not(:disabled)')
  )
  const at = tabs.findIndex((tab) => tab === e.target)
  if (at < 0) return
  e.preventDefault()
  const step = e.key === 'ArrowLeft' ? -1 : 1
  const next =
    e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (at + step + tabs.length) % tabs.length
  tabs[next].focus()
  if (at !== next) tabs[next].click()
}

/** Arrow / Home / End navigation across a menu's enabled items. */
export function moveMenuFocus(e: KeyboardEvent<HTMLElement>, selector: string): void {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
  const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>(selector)).filter(
    (b) => !b.disabled
  )
  if (!items.length) return
  e.preventDefault()
  const current = Math.max(0, items.indexOf(document.activeElement as HTMLButtonElement))
  const next =
    e.key === 'Home'
      ? 0
      : e.key === 'End'
        ? items.length - 1
        : e.key === 'ArrowDown'
          ? (current + 1) % items.length
          : (current - 1 + items.length) % items.length
  items[next].focus()
}
