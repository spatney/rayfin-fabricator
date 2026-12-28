import { useId, useState, type CSSProperties, type JSX } from 'react'
import type { KaizenGroup, KaizenMetric, KaizenSignals } from '@shared/kaizen'
import { useTranslation } from '../../i18n'
import { relativeTime } from '../advisor/format'
import { Codicon } from '../icons'
import { formatValue, metricName } from './format'
import { Was } from './SuggestionCard'

/** The app's numbers worth a tile, in this order, when there are any. */
const TILES = [
  'signIns.calls',
  'appLoads.calls',
  'queries.calls',
  'queries.errorRate',
  'queries.avgMs',
  'functions.errorRate',
  'connectors.errorRate',
  'storage.errorRate'
]

const GROUPS: readonly KaizenGroup[] = ['app', 'page', 'event', 'error', 'function']

/** How the app did this period: the main numbers, and every one of them on request. */
export function Numbers({ signals }: { signals: KaizenSignals }): JSX.Element {
  const { t } = useTranslation('kaizen')
  const [all, setAll] = useState(false)
  const allId = useId()
  const tiles = TILES.flatMap((id) =>
    signals.metrics.filter((m) => m.id === id && m.now !== undefined)
  )
  const errors = signals.metrics.filter((m) => m.group === 'error')
  const sum = (of: (m: KaizenMetric) => number | undefined): number =>
    errors.reduce((total, m) => total + (of(m) ?? 0), 0)
  if (errors.length) {
    tiles.push({
      id: 'errors',
      group: 'error',
      label: t('numbers.errors'),
      unit: 'count',
      now: sum((m) => m.now),
      before: sum((m) => m.before)
    })
  }
  // In rows of about the same length, so none is left with a single tile.
  const inRows = (most: number): number =>
    tiles.length > most ? Math.ceil(tiles.length / 2) : tiles.length
  const row = { '--wide': inRows(6), '--narrow': inRows(4) } as CSSProperties
  return (
    <section className="kai-numbers" aria-label={t('numbers.label')}>
      <dl className="kai-tiles" style={row}>
        {tiles.map((metric) => (
          <div key={metric.id} className="kai-tile">
            <dt>{metricName(metric)}</dt>
            <dd>
              <strong>{formatValue(metric.now, metric.unit)}</strong>
              <Was metric={metric} />
            </dd>
          </div>
        ))}
      </dl>
      <div className="kai-numbers-foot">
        <p className="kai-note">
          {t('numbers.period', { count: signals.days })} ·{' '}
          {t('numbers.read', { time: relativeTime(signals.at) })}
        </p>
        <button
          type="button"
          className="adv-link"
          aria-expanded={all}
          aria-controls={all ? allId : undefined}
          onClick={() => setAll((on) => !on)}
        >
          {t('numbers.all')} <Codicon name={all ? 'chevron-up' : 'chevron-down'} />
        </button>
      </div>
      {all && (
        <div id={allId} className="kai-table-wrap">
          <table className="kai-table kai-table--numbers">
            <thead>
              <tr>
                <th scope="col">{t('numbers.what')}</th>
                <th scope="col">{t('numbers.now')}</th>
                <th scope="col">{t('numbers.before')}</th>
                <th scope="col">{t('numbers.visits')}</th>
              </tr>
            </thead>
            {GROUPS.map((group) => {
              const metrics = signals.metrics.filter((m) => m.group === group)
              if (!metrics.length) return null
              return (
                <tbody key={group}>
                  <tr className="kai-group">
                    <th scope="rowgroup" colSpan={4}>
                      {t(`group.${group}`)}
                    </th>
                  </tr>
                  {metrics.map((metric) => (
                    <tr key={metric.id}>
                      <th scope="row">
                        {group === 'page' || group === 'event' ? metric.label : metricName(metric)}
                      </th>
                      <td>{formatValue(metric.now, metric.unit)}</td>
                      <td>{formatValue(metric.before, metric.unit)}</td>
                      <td>
                        {metric.sessions === undefined ? '' : formatValue(metric.sessions, 'count')}
                      </td>
                    </tr>
                  ))}
                </tbody>
              )
            })}
          </table>
        </div>
      )}
    </section>
  )
}
