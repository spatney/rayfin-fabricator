import type { PickHostTheme } from '@shared/pick'

/**
 * Fabricator's own theme (accent / surfaces / text / border) + UI zoom, read from
 * the renderer's CSS tokens so the highlight Touch Up draws in the preview
 * matches Fabricator's look and scale (it's Fabricator UI, not the previewed
 * app's). Falls back to the dark theme when a token is missing.
 */
export function readFabricatorTheme(): PickHostTheme {
  const cs = getComputedStyle(document.documentElement)
  const v = (n: string): string => cs.getPropertyValue(n).trim()
  const scale = Number(v('--ui-scale') || document.documentElement.style.zoom) || 1
  return {
    accent: v('--accent') || '#60b7ff',
    panel: v('--bg-elev') || '#1b1e22',
    panel2: v('--bg-elev-2') || undefined,
    border: v('--border') || undefined,
    txt: v('--text') || '#f1f3f5',
    txtDim: v('--text-dim') || undefined,
    scale
  }
}
