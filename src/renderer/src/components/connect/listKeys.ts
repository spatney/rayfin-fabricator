import type { KeyboardEvent } from 'react'

/**
 * Up and Down move between a list's checkboxes, and Home and End go to the
 * first and last, so the list reads like one control, while Tab still stops
 * at each row.
 */
export function onListKeys(event: KeyboardEvent<HTMLElement>): void {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
  const target = event.target
  if (!(target instanceof HTMLInputElement) || target.type !== 'checkbox') return
  const boxes = [
    ...event.currentTarget.querySelectorAll<HTMLInputElement>(
      'input[type="checkbox"]:not(:disabled)'
    )
  ]
  const at = boxes.indexOf(target)
  if (at < 0) return
  const next =
    event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? boxes.length - 1
        : event.key === 'ArrowDown'
          ? Math.min(at + 1, boxes.length - 1)
          : Math.max(at - 1, 0)
  event.preventDefault()
  boxes[next].focus()
}
