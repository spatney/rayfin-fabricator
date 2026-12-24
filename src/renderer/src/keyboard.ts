/**
 * Whether an input method (for Japanese or Chinese, say) has this key press.
 * Enter then picks a conversion, so it must not send, save or submit. WebKit, on
 * macOS, ends the composition before that Enter arrives: only its key code says so.
 */
export function isComposing(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229
}
