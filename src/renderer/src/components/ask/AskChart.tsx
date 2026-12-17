import { useEffect, useMemo, useRef, useState, type JSX, type RefObject } from 'react'
import type { AskChart as ChartData } from '@shared/ipc'
import { useTranslation } from '../../i18n'
import { Codicon } from '../icons'

/** Slices a pie draws before the rest go into one. */
const MAX_SLICES = 9
const COLORS = 8
const HEIGHT = 280

const color = (i: number): string => `var(--ask-chart-${(i % COLORS) + 1})`

/** About `count` round numbers from `min` to `max`, past both ends. */
export function niceTicks(min: number, max: number, count = 5): number[] {
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1]
  if (min === max) {
    const pad = Math.abs(min) || 1
    min -= pad / 2
    max += pad / 2
  }
  const rough = (max - min) / count
  const magnitude = 10 ** Math.floor(Math.log10(rough))
  const norm = rough / magnitude
  const step = (norm < 1.5 ? 1 : norm < 3 ? 2 : norm < 7 ? 5 : 10) * magnitude
  const ticks: number[] = []
  const start = Math.floor(min / step) * step
  for (let i = 0; i <= 50; i++) {
    const v = start + i * step
    ticks.push(Math.abs(v) < step / 1e6 ? 0 : Number(v.toPrecision(12)))
    if (v >= max - step * 1e-9) break
  }
  return ticks
}

/** How a chart writes its numbers: short on axes, in full in its table. */
function formats(
  chart: ChartData,
  locale: string
): { short: (v: number) => string; full: (v: number) => string } {
  const money = chart.format === 'currency' && chart.currency
  const make = (compact: boolean): Intl.NumberFormat => {
    try {
      return new Intl.NumberFormat(locale, {
        ...(money ? { style: 'currency', currency: chart.currency } : {}),
        ...(compact
          ? { notation: 'compact', maximumFractionDigits: 1 }
          : { maximumFractionDigits: 2 })
      })
    } catch {
      return new Intl.NumberFormat(locale, compact ? { notation: 'compact' } : {})
    }
  }
  const short = make(true)
  const full = make(false)
  const percent = chart.format === 'percent' ? '%' : ''
  return { short: (v) => short.format(v) + percent, full: (v) => full.format(v) + percent }
}

/** `text` cut to `most` characters. */
function cut(text: string, most: number): string {
  return text.length > most ? `${text.slice(0, most - 1)}…` : text
}

/** The width an element gets, as it changes. */
function useWidth(): [RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement | null>(null)
  const [width, setWidth] = useState(560)
  useEffect(() => {
    const el = ref.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      const next = Math.round(entry.contentRect.width)
      if (next > 0) setWidth(next)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  return [ref, width]
}

interface Plot {
  width: number
  height: number
  left: number
  top: number
  right: number
  bottom: number
}

function plotOf(width: number, height: number, yLabels: string[], bottom = 30): Plot {
  const widest = Math.max(0, ...yLabels.map((l) => l.length))
  const left = Math.min(160, 14 + widest * 6.6)
  return { width, height, left, top: 10, right: width - 12, bottom: height - bottom }
}

function YAxis({
  plot,
  ticks,
  at,
  label
}: {
  plot: Plot
  ticks: number[]
  at: (v: number) => number
  label: (v: number) => string
}): JSX.Element {
  return (
    <g className="ask-chart-axis">
      {ticks.map((tick) => (
        <g key={tick}>
          <line
            className="ask-chart-grid"
            x1={plot.left}
            x2={plot.right}
            y1={at(tick)}
            y2={at(tick)}
          />
          <text x={plot.left - 8} y={at(tick)} dy="0.32em" textAnchor="end">
            {label(tick)}
          </text>
        </g>
      ))}
    </g>
  )
}

/** Category labels under a plot, as many as fit. */
function XLabels({
  plot,
  labels,
  at
}: {
  plot: Plot
  labels: string[]
  at: (i: number) => number
}): JSX.Element {
  const room = (plot.right - plot.left) / Math.max(1, labels.length)
  const chars = Math.max(4, Math.floor(room / 6.6))
  const every = labels.length > 1 ? Math.max(1, Math.ceil(36 / room)) : 1
  return (
    <g className="ask-chart-axis">
      {labels.map((label, i) =>
        i % every === 0 ? (
          <text key={i} x={at(i)} y={plot.bottom + 16} textAnchor="middle">
            <title>{label}</title>
            {cut(label, every > 1 ? Math.max(chars * every, 6) : chars)}
          </text>
        ) : null
      )}
    </g>
  )
}

function Legend({ names }: { names: string[] }): JSX.Element | null {
  if (names.length < 2) return null
  return (
    <ul className="ask-chart-legend">
      {names.map((name, i) => (
        <li key={i}>
          <span className="ask-chart-swatch" style={{ background: color(i) }} />
          {name}
        </li>
      ))}
    </ul>
  )
}

function Bars({
  chart,
  width,
  fmt
}: {
  chart: ChartData
  width: number
  fmt: ReturnType<typeof formats>
}): JSX.Element {
  const labels = chart.x.map(String)
  const n = labels.length
  const stacks = labels.map((_, i) => {
    let up = 0
    let down = 0
    return chart.series.map((s) => {
      const v = s.values[i] ?? 0
      const from = v >= 0 ? up : down
      if (v >= 0) up += v
      else down += v
      return [from, from + v] as const
    })
  })
  const values = chart.stacked
    ? stacks.flatMap((stack) => stack.flatMap(([a, b]) => [a, b]))
    : chart.series.flatMap((s) => s.values.map((v) => v ?? 0))
  const ticks = niceTicks(Math.min(0, ...values), Math.max(0, ...values))
  const lo = ticks[0]
  const hi = ticks[ticks.length - 1]
  const groups = chart.stacked ? 1 : chart.series.length

  if (chart.horizontal) {
    const height = Math.max(120, n * (groups > 1 ? 14 * groups + 10 : 26) + 40)
    const plot = plotOf(
      width,
      height,
      labels.map((l) => cut(l, 22)),
      24
    )
    const x = (v: number): number => plot.left + ((v - lo) / (hi - lo)) * (plot.right - plot.left)
    const band = (plot.bottom - plot.top) / n
    const bar = (band * 0.8) / groups
    return (
      <svg width={width} height={height} role="presentation">
        <g className="ask-chart-axis">
          {ticks.map((tick) => (
            <g key={tick}>
              <line
                className="ask-chart-grid"
                x1={x(tick)}
                x2={x(tick)}
                y1={plot.top}
                y2={plot.bottom}
              />
              <text x={x(tick)} y={plot.bottom + 16} textAnchor="middle">
                {fmt.short(tick)}
              </text>
            </g>
          ))}
          {labels.map((label, i) => (
            <text
              key={i}
              x={plot.left - 8}
              y={plot.top + band * (i + 0.5)}
              dy="0.32em"
              textAnchor="end"
            >
              <title>{label}</title>
              {cut(label, 22)}
            </text>
          ))}
        </g>
        {labels.map((label, i) =>
          chart.series.map((s, k) => {
            const v = s.values[i]
            if (v == null) return null
            const [from, to] = chart.stacked ? stacks[i][k] : [0, v]
            const y = plot.top + band * i + band * 0.1 + (chart.stacked ? 0 : bar * k)
            return (
              <rect
                key={`${i}-${k}`}
                className="ask-chart-bar"
                x={Math.min(x(from), x(to))}
                y={y}
                width={Math.max(1, Math.abs(x(to) - x(from)))}
                height={chart.stacked ? band * 0.8 : bar}
                fill={color(k)}
              >
                <title>{`${label} · ${s.name}: ${fmt.full(v)}`}</title>
              </rect>
            )
          })
        )}
      </svg>
    )
  }

  const plot = plotOf(width, HEIGHT, ticks.map(fmt.short))
  const y = (v: number): number => plot.bottom - ((v - lo) / (hi - lo)) * (plot.bottom - plot.top)
  const band = (plot.right - plot.left) / n
  const bar = (band * 0.8) / groups
  return (
    <svg width={width} height={HEIGHT} role="presentation">
      <YAxis plot={plot} ticks={ticks} at={y} label={fmt.short} />
      <XLabels plot={plot} labels={labels} at={(i) => plot.left + band * (i + 0.5)} />
      {labels.map((label, i) =>
        chart.series.map((s, k) => {
          const v = s.values[i]
          if (v == null) return null
          const [from, to] = chart.stacked ? stacks[i][k] : [0, v]
          const x = plot.left + band * i + band * 0.1 + (chart.stacked ? 0 : bar * k)
          return (
            <rect
              key={`${i}-${k}`}
              className="ask-chart-bar"
              x={x}
              y={Math.min(y(from), y(to))}
              width={Math.max(1, chart.stacked ? band * 0.8 : bar)}
              height={Math.max(1, Math.abs(y(to) - y(from)))}
              fill={color(k)}
            >
              <title>{`${label} · ${s.name}: ${fmt.full(v)}`}</title>
            </rect>
          )
        })
      )}
      <line className="ask-chart-zero" x1={plot.left} x2={plot.right} y1={y(0)} y2={y(0)} />
    </svg>
  )
}

function Lines({
  chart,
  width,
  fmt
}: {
  chart: ChartData
  width: number
  fmt: ReturnType<typeof formats>
}): JSX.Element {
  const labels = chart.x.map(String)
  const n = labels.length
  const area = chart.kind === 'area'
  const stacked = area && chart.stacked
  const tops = chart.series.map((s, k) =>
    s.values.map((v, i) =>
      v == null
        ? null
        : stacked
          ? chart.series.slice(0, k + 1).reduce((sum, t) => sum + (t.values[i] ?? 0), 0)
          : v
    )
  )
  const values = tops.flat().filter((v): v is number => v != null)
  const ticks = niceTicks(
    area ? Math.min(0, ...values) : Math.min(...values),
    area ? Math.max(0, ...values) : Math.max(...values)
  )
  const lo = ticks[0]
  const hi = ticks[ticks.length - 1]
  const plot = plotOf(width, HEIGHT, ticks.map(fmt.short))
  const y = (v: number): number => plot.bottom - ((v - lo) / (hi - lo)) * (plot.bottom - plot.top)
  const step = n > 1 ? (plot.right - plot.left) / (n - 1) : 0
  const x = (i: number): number => (n > 1 ? plot.left + step * i : (plot.left + plot.right) / 2)
  const dots = n <= 40
  return (
    <svg width={width} height={HEIGHT} role="presentation">
      <YAxis plot={plot} ticks={ticks} at={y} label={fmt.short} />
      <XLabels plot={plot} labels={labels} at={x} />
      {[...tops.keys()].reverse().map((k) => {
        const points = tops[k].map((v, i) => (v == null ? null : ([x(i), y(v)] as const)))
        const segments: (readonly [number, number])[][] = [[]]
        for (const point of points) {
          if (point) segments[segments.length - 1].push(point)
          else if (segments[segments.length - 1].length) segments.push([])
        }
        const base = (i: number): number =>
          stacked && k > 0 ? y(tops[k - 1][i] ?? 0) : y(Math.max(lo, Math.min(0, hi)))
        return (
          <g key={k}>
            {segments
              .filter((seg) => seg.length)
              .map((seg, j) => {
                const line = seg
                  .map(([px, py], i) => `${i ? 'L' : 'M'}${px.toFixed(1)},${py.toFixed(1)}`)
                  .join('')
                const indexes = seg.map(([px]) => Math.round(n > 1 ? (px - plot.left) / step : 0))
                const fill = area
                  ? `${line}${indexes
                      .slice()
                      .reverse()
                      .map((i) => `L${x(i).toFixed(1)},${base(i).toFixed(1)}`)
                      .join('')}Z`
                  : null
                return (
                  <g key={j}>
                    {fill && <path d={fill} fill={color(k)} className="ask-chart-area" />}
                    <path d={line} fill="none" stroke={color(k)} className="ask-chart-line" />
                  </g>
                )
              })}
            {dots &&
              chart.series[k].values.map((v, i) =>
                v == null ? null : (
                  <circle
                    key={i}
                    cx={x(i)}
                    cy={y(tops[k][i] ?? v)}
                    r={3}
                    fill={color(k)}
                    className="ask-chart-dot"
                  >
                    <title>{`${labels[i]} · ${chart.series[k].name}: ${fmt.full(v)}`}</title>
                  </circle>
                )
              )}
          </g>
        )
      })}
    </svg>
  )
}

function Scatter({
  chart,
  width,
  fmt
}: {
  chart: ChartData
  width: number
  fmt: ReturnType<typeof formats>
}): JSX.Element {
  const { i18n } = useTranslation('ask')
  const xs = chart.x.map(Number)
  const ys = chart.series.flatMap((s) => s.values.filter((v): v is number => v != null))
  const xTicks = niceTicks(Math.min(...xs), Math.max(...xs))
  const yTicks = niceTicks(Math.min(...ys), Math.max(...ys))
  const plot = plotOf(width, HEIGHT, yTicks.map(fmt.short))
  const [x0, x1] = [xTicks[0], xTicks[xTicks.length - 1]]
  const [y0, y1] = [yTicks[0], yTicks[yTicks.length - 1]]
  const x = (v: number): number => plot.left + ((v - x0) / (x1 - x0)) * (plot.right - plot.left)
  const y = (v: number): number => plot.bottom - ((v - y0) / (y1 - y0)) * (plot.bottom - plot.top)
  const xFmt = new Intl.NumberFormat(i18n.language, {
    notation: 'compact',
    maximumFractionDigits: 1
  })
  return (
    <svg width={width} height={HEIGHT} role="presentation">
      <YAxis plot={plot} ticks={yTicks} at={y} label={fmt.short} />
      <g className="ask-chart-axis">
        {xTicks.map((tick) => (
          <text key={tick} x={x(tick)} y={plot.bottom + 16} textAnchor="middle">
            {xFmt.format(tick)}
          </text>
        ))}
      </g>
      {chart.series.map((s, k) =>
        s.values.map((v, i) =>
          v == null ? null : (
            <circle
              key={`${k}-${i}`}
              cx={x(xs[i])}
              cy={y(v)}
              r={3.5}
              fill={color(k)}
              className="ask-chart-point"
            >
              <title>{`${s.name}: ${xFmt.format(xs[i])}, ${fmt.full(v)}`}</title>
            </circle>
          )
        )
      )}
    </svg>
  )
}

function Pie({
  chart,
  width,
  fmt
}: {
  chart: ChartData
  width: number
  fmt: ReturnType<typeof formats>
}): JSX.Element {
  const { t } = useTranslation('ask')
  const slices = useMemo(() => {
    const all = chart.x
      .map((label, i) => ({ label: String(label), value: chart.series[0]?.values[i] ?? 0 }))
      .filter((s) => s.value > 0)
    if (all.length <= MAX_SLICES) return all
    const kept = [...all].sort((a, b) => b.value - a.value).slice(0, MAX_SLICES - 1)
    const rest = all.filter((s) => !kept.includes(s)).reduce((sum, s) => sum + s.value, 0)
    return [...all.filter((s) => kept.includes(s)), { label: t('media.other'), value: rest }]
  }, [chart, t])
  const total = slices.reduce((sum, s) => sum + s.value, 0)
  const size = Math.min(220, width * 0.45)
  const r = size / 2
  const inner = r * 0.58
  let angle = -Math.PI / 2
  const arcs = slices.map((slice, i) => {
    const sweep = total > 0 ? (slice.value / total) * Math.PI * 2 : 0
    const start = angle
    angle += sweep
    const end = angle
    const large = sweep > Math.PI ? 1 : 0
    const point = (radius: number, a: number): string =>
      `${(r + radius * Math.cos(a)).toFixed(2)},${(r + radius * Math.sin(a)).toFixed(2)}`
    const d =
      sweep >= Math.PI * 2 - 1e-6
        ? `M${point(r, 0)}A${r},${r} 0 1 1 ${point(r, Math.PI)}A${r},${r} 0 1 1 ${point(r, 0)}M${point(inner, 0)}A${inner},${inner} 0 1 0 ${point(inner, Math.PI)}A${inner},${inner} 0 1 0 ${point(inner, 0)}Z`
        : `M${point(r, start)}A${r},${r} 0 ${large} 1 ${point(r, end)}L${point(inner, end)}A${inner},${inner} 0 ${large} 0 ${point(inner, start)}Z`
    return { d, slice, i }
  })
  return (
    <div className="ask-chart-pie">
      <svg width={size} height={size} role="presentation">
        {arcs.map(({ d, slice, i }) => (
          <path key={i} d={d} fill={color(i)} className="ask-chart-slice" fillRule="evenodd">
            <title>{`${slice.label}: ${fmt.full(slice.value)} (${((slice.value / total) * 100).toFixed(1)}%)`}</title>
          </path>
        ))}
        <text x={r} y={r} dy="0.32em" textAnchor="middle" className="ask-chart-total">
          {fmt.short(total)}
        </text>
      </svg>
      <ul className="ask-chart-legend ask-chart-legend--pie">
        {slices.map((slice, i) => (
          <li key={i}>
            <span className="ask-chart-swatch" style={{ background: color(i) }} />
            <span className="ask-chart-legend-name">{slice.label}</span>
            <span className="ask-chart-legend-value">
              {total > 0 ? `${Math.round((slice.value / total) * 100)}%` : '–'}
            </span>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** The rows a chart drew, as a table. */
function DataTable({
  chart,
  fmt
}: {
  chart: ChartData
  fmt: ReturnType<typeof formats>
}): JSX.Element {
  const { t } = useTranslation('ask')
  return (
    <div className="ask-chart-table md">
      <div className="md-table-wrap">
        <table>
          <thead>
            <tr>
              <th>{chart.xLabel ?? t('media.category')}</th>
              {chart.series.map((s, k) => (
                <th key={k}>{s.name}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {chart.x.map((x, i) => (
              <tr key={i}>
                <td>{String(x)}</td>
                {chart.series.map((s, k) => (
                  <td key={k}>{s.values[i] == null ? '–' : fmt.full(s.values[i] as number)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

/** A chart Ask drew from rows it read, with its numbers a click away. */
export default function AskChart({
  chart,
  title
}: {
  chart: ChartData
  title: string
}): JSX.Element {
  const { t, i18n } = useTranslation('ask')
  const [ref, width] = useWidth()
  const [table, setTable] = useState(false)
  const fmt = useMemo(() => formats(chart, i18n.language), [chart, i18n.language])
  const drawable = chart.x.length > 0 && chart.series.length > 0
  return (
    <figure className="ask-media ask-chart" aria-label={t('media.chart', { title })}>
      <figcaption className="ask-chart-head">
        <span className="ask-media-title">{title}</span>
        <button
          type="button"
          className="btn btn--sm btn--ghost"
          aria-pressed={table}
          onClick={() => setTable((shown) => !shown)}
        >
          <Codicon name="table" /> {table ? t('media.hideData') : t('media.showData')}
        </button>
      </figcaption>
      <div ref={ref} className="ask-chart-plot" role="img" aria-label={title}>
        {drawable &&
          (chart.kind === 'pie' ? (
            <Pie chart={chart} width={width} fmt={fmt} />
          ) : chart.kind === 'scatter' ? (
            <Scatter chart={chart} width={width} fmt={fmt} />
          ) : chart.kind === 'bar' ? (
            <Bars chart={chart} width={width} fmt={fmt} />
          ) : (
            <Lines chart={chart} width={width} fmt={fmt} />
          ))}
      </div>
      {chart.kind !== 'pie' && <Legend names={chart.series.map((s) => s.name)} />}
      {(chart.xLabel || chart.yLabel) && chart.kind !== 'pie' && (
        <p className="ask-chart-axes">{[chart.yLabel, chart.xLabel].filter(Boolean).join(' · ')}</p>
      )}
      {table && <DataTable chart={chart} fmt={fmt} />}
    </figure>
  )
}
