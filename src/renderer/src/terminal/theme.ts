import type { ITheme } from '@xterm/xterm'

// The terminal's colors follow the app's theme: its code well, text and accent,
// and an ANSI palette drawn from the app's syntax colors, flat and low in hue.

type Palette = Required<
  Pick<
    ITheme,
    | 'black'
    | 'red'
    | 'green'
    | 'yellow'
    | 'blue'
    | 'magenta'
    | 'cyan'
    | 'white'
    | 'brightBlack'
    | 'brightRed'
    | 'brightGreen'
    | 'brightYellow'
    | 'brightBlue'
    | 'brightMagenta'
    | 'brightCyan'
    | 'brightWhite'
  >
>

const DARK: Palette = {
  black: '#25292f',
  red: '#f0716a',
  green: '#7fd49a',
  yellow: '#e8c069',
  blue: '#5aa4f0',
  magenta: '#c39af0',
  cyan: '#56c2c7',
  white: '#d2d7df',
  brightBlack: '#98a2b0',
  brightRed: '#ff8f87',
  brightGreen: '#a3e6b7',
  brightYellow: '#f5d58b',
  brightBlue: '#8cc2ff',
  brightMagenta: '#dabcff',
  brightCyan: '#86dde0',
  brightWhite: '#f1f3f5'
}

const LIGHT: Palette = {
  black: '#1f2328',
  red: '#c42b1c',
  green: '#116329',
  yellow: '#8a5d00',
  blue: '#0550ae',
  magenta: '#8250df',
  cyan: '#0e7490',
  white: '#6e7781',
  brightBlack: '#57606a',
  brightRed: '#d93a30',
  brightGreen: '#1a7f37',
  brightYellow: '#a9750a',
  brightBlue: '#0969da',
  brightMagenta: '#a475f9',
  brightCyan: '#1aa1be',
  brightWhite: '#8c959f'
}

/** Search highlights, which xterm.js takes as `#rrggbb`. */
export interface SearchColors {
  match: string
  active: string
  ruler: string
}

export function isLightTheme(): boolean {
  return document.documentElement.dataset.theme === 'light'
}

function cssVar(name: string, fallback: string): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  return value || fallback
}

export function terminalTheme(): ITheme {
  const light = isLightTheme()
  const background = cssVar('--code-bg', light ? '#f6f7f9' : '#101215')
  const accent = cssVar('--accent', light ? '#075fb8' : '#60b7ff')
  const thumb = cssVar('--text-faint', light ? '#5d6775' : '#98a2b0')
  return {
    ...(light ? LIGHT : DARK),
    background,
    foreground: cssVar('--code-text', light ? '#1f2328' : '#d2d7df'),
    cursor: accent,
    cursorAccent: background,
    selectionBackground: accent + (light ? '33' : '4d'),
    selectionInactiveBackground: accent + (light ? '1f' : '2b'),
    scrollbarSliderBackground: thumb + '40',
    scrollbarSliderHoverBackground: thumb + '70',
    scrollbarSliderActiveBackground: thumb + '90'
  }
}

export function searchColors(): SearchColors {
  return isLightTheme()
    ? { match: '#cfe3f7', active: '#8fc0ef', ruler: '#075fb8' }
    : { match: '#294967', active: '#2f6c9e', ruler: '#60b7ff' }
}
