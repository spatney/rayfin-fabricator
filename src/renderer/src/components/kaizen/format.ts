import type {
  KaizenAnswer,
  KaizenMetric,
  KaizenSchedule,
  KaizenSuggestion,
  KaizenUnit
} from '@shared/kaizen'
import { KAIZEN_DAYS } from '@shared/kaizen'
import { formatLocale, translator } from '../../i18n'

type Translate = ReturnType<typeof translator<'kaizen'>>

/** The parts of the app Fabric counts. */
const THINGS = {
  signIns: 'metric.signIns',
  appLoads: 'metric.appLoads',
  queries: 'metric.queries',
  functions: 'metric.functions',
  connectors: 'metric.connectors',
  storage: 'metric.storage'
} as const

const MEASURES = {
  errors: 'metric.errors',
  errorRate: 'metric.errorRate',
  avgMs: 'metric.avgMs',
  p95Ms: 'metric.p95Ms'
} as const

/** What a number is, such as "Data queries: error rate". */
export function metricName(metric: KaizenMetric, t: Translate = translator('kaizen')): string {
  const label = metric.label ?? ''
  if (metric.group === 'page') return t('metric.page', { name: label })
  if (metric.group === 'event') return t('metric.event', { name: label })
  // An error named after its message would say it twice: "Timed out: Timed out".
  if (metric.group === 'error') return label.replace(/^(.+?): (?=\1(?:$|\W))/, '')
  const [id, measure] = metric.id.split('.')
  const key = THINGS[id as keyof typeof THINGS]
  const thing = label || (key ? t(key) : id)
  const how = MEASURES[measure as keyof typeof MEASURES]
  return how ? t(how, { thing }) : thing
}

/** A number as people read it: `1,204`, `4.2%`, `850 ms`, `1.3 s`. */
export function formatValue(
  value: number | undefined,
  unit: KaizenUnit,
  locale = formatLocale()
): string {
  if (value === undefined) return '–'
  if (unit === 'percent') {
    return new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(
      value / 100
    )
  }
  if (unit === 'ms') {
    const long = value >= 1000
    return new Intl.NumberFormat(locale, {
      style: 'unit',
      unit: long ? 'second' : 'millisecond',
      maximumFractionDigits: long ? 1 : 0
    }).format(long ? value / 1000 : value)
  }
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(value)
}

export type Trend = { direction: 'up' | 'down'; tone: 'good' | 'bad' | 'plain' }

/** Which way a number went, and whether that's good. Use goes up and down without being either. */
export function trendOf(metric: KaizenMetric): Trend | null {
  const { now, before } = metric
  if (now === undefined || before === undefined || now === before) return null
  const direction = now > before ? 'up' : 'down'
  const trouble =
    metric.unit !== 'count' || metric.group === 'error' || metric.id.endsWith('.errors')
  return { direction, tone: trouble ? (direction === 'up' ? 'bad' : 'good') : 'plain' }
}

/** Times, ids and JSON: fine in a table, noise in a headline. */
const RAW = /^\d{4}-\d\d-\d\dT|^[\da-f-]{32,}$|^[[{]/i

/** An answer that reads at a glance, such as "Expenses · 37", or null when it takes a table. */
export function shortAnswer({ rows }: KaizenAnswer): string | null {
  const cells = (rows[0] ?? []).filter(Boolean)
  const text = cells.join(' · ')
  const short = cells.length > 0 && cells.length <= 3 && text.length <= 48
  return short && !cells.some((cell) => RAW.test(cell)) ? text : null
}

const IMPACT = ['high', 'medium', 'low'] as const
const EFFORT = ['small', 'medium', 'large'] as const

/**
 * Suggestions that help the most first, and of those, the ones that take the
 * least. What only helps Kaizen comes after what helps the people using the app.
 */
export function byWorth(a: KaizenSuggestion, b: KaizenSuggestion): number {
  return (
    Number(a.kind === 'telemetry') - Number(b.kind === 'telemetry') ||
    IMPACT.indexOf(a.impact) - IMPACT.indexOf(b.impact) ||
    EFFORT.indexOf(a.effort) - EFFORT.indexOf(b.effort)
  )
}

/** Monday to Sunday, in the interface's language. */
export function dayNames(): { day: (typeof KAIZEN_DAYS)[number]; name: string }[] {
  const format = new Intl.DateTimeFormat(formatLocale(), { weekday: 'long', timeZone: 'UTC' })
  // January 1st, 2024 was a Monday.
  return KAIZEN_DAYS.map((day, n) => ({ day, name: format.format(Date.UTC(2024, 0, 1 + n)) }))
}

/** When the next run is: "Monday 9:00 AM", or with its date when it's a week away. */
export function whenNext(iso: string, now = Date.now()): string {
  const at = new Date(iso)
  const near = at.getTime() - now < 6 * 86_400_000
  return at.toLocaleString(formatLocale(), {
    weekday: near ? 'long' : 'short',
    ...(near ? {} : { month: 'short', day: 'numeric' }),
    hour: 'numeric',
    minute: '2-digit'
  })
}

/**
 * The schedule in this computer's time. A spec can give its time in UTC or with
 * an offset, so that comes from when it runs next.
 */
export function localSchedule(schedule: KaizenSchedule, nextRun?: string): KaizenSchedule {
  if (schedule.every === 'off' || schedule.every === 'other') return schedule
  if (schedule.utc === undefined || !nextRun) return schedule
  const next = new Date(nextRun)
  const at = [next.getHours(), next.getMinutes()].map((n) => String(n).padStart(2, '0')).join(':')
  return schedule.every === 'day'
    ? { every: 'day', at }
    : { every: 'week', on: KAIZEN_DAYS[(next.getDay() + 6) % 7], at }
}
