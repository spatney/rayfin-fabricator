import { useId, useState, type JSX, type ReactNode } from 'react'
import type {
  KaizenAnswer,
  KaizenEvidence,
  KaizenMetric,
  KaizenStatus,
  KaizenSuggestion
} from '@shared/kaizen'
import { useTranslation } from '../../i18n'
import { EvidenceView } from '../advisor/EvidenceView'
import { CodeText, relativeTime } from '../advisor/format'
import { Codicon } from '../icons'
import { formatValue, metricName, shortAnswer, trendOf } from './format'

// Trends are plain arrows, so an improvement isn't one.
const KIND_ICON = { fix: 'bug', improve: 'arrow-circle-up', feature: 'lightbulb' } as const

/** Whether a number went up or down since the period before, and what it was. */
export function Was({ metric }: { metric: KaizenMetric }): JSX.Element | null {
  const { t } = useTranslation('kaizen')
  if (metric.before === undefined) return null
  const trend = trendOf(metric)
  return (
    <span className={`kai-was${trend ? ` kai-was--${trend.tone}` : ''}`}>
      {trend && <Codicon name={trend.direction === 'up' ? 'arrow-up' : 'arrow-down'} />}
      {t('numbers.was', { value: formatValue(metric.before, metric.unit) })}
    </span>
  )
}

function EvidenceItem({
  evidence,
  onSee
}: {
  evidence: KaizenEvidence
  /** Show an answer's table. */
  onSee: (answer: KaizenAnswer) => void
}): JSX.Element {
  const { t } = useTranslation('kaizen')
  if (evidence.type === 'answer') {
    const { answer } = evidence
    const short = shortAnswer(answer)
    return (
      <li className="kai-fact">
        <span className="kai-fact-name">{answer.label}</span>
        <span className="kai-fact-value">
          {short ? (
            <strong>{short}</strong>
          ) : (
            <button type="button" className="adv-link" onClick={() => onSee(answer)}>
              {t('card.seeAnswer')}
            </button>
          )}
          {answer.total > 1 && (
            <span className="kai-was">{t('card.rows', { count: answer.total })}</span>
          )}
        </span>
      </li>
    )
  }
  const { metric } = evidence
  return (
    <li className="kai-fact">
      <span className="kai-fact-name">{metricName(metric)}</span>
      <span className="kai-fact-value">
        <strong>{formatValue(metric.now, metric.unit)}</strong>
        <Was metric={metric} />
        {Boolean(metric.sessions) && (
          <span className="kai-was">{t('card.visits', { count: metric.sessions })}</span>
        )}
      </span>
    </li>
  )
}

const SINCE_ICON = {
  good: 'pass-filled',
  bad: 'warning',
  plain: 'graph-line',
  same: 'dash',
  waiting: 'clock'
} as const

/** How the number a suggestion is about did once it was sent to chat: whether building it helped. */
function Since({ watch, latest }: { watch: KaizenMetric; latest?: KaizenMetric }): JSX.Element {
  const { t } = useTranslation('kaizen')
  // Without a number there's nothing to tell yet, such as the error rate of no queries.
  const known = latest?.now !== undefined
  const trend = known && trendOf({ ...latest, before: watch.now })
  const how = known ? (trend ? trend.tone : 'same') : 'waiting'
  const before = formatValue(watch.now, watch.unit)
  const now = formatValue(latest?.now, watch.unit)
  return (
    <div className={`kai-since kai-since--${how}`}>
      <span className="kai-since-how">
        <Codicon name={SINCE_ICON[how]} /> {t(`since.${how}`)}
      </span>
      {known && (
        <>
          <span className="sr-only">
            {t('since.numbers', { name: metricName(watch), before, now })}
          </span>
          <span aria-hidden="true">{metricName(watch)}</span>
          <span className="kai-since-numbers" aria-hidden="true">
            {before} <Codicon name="arrow-right" /> <strong>{now}</strong>
          </span>
        </>
      )}
    </div>
  )
}

function Answer({ id, answer }: { id: string; answer: KaizenAnswer }): JSX.Element {
  const { t } = useTranslation('kaizen')
  // A column with nothing in it only takes room.
  const columns = answer.columns.flatMap((name, i) =>
    answer.rows.some((row) => row[i]) ? [{ name, i }] : []
  )
  return (
    <figure id={id} className="kai-answer">
      <figcaption>{answer.label}</figcaption>
      <div className="kai-table-wrap">
        <table className="kai-table">
          <thead>
            <tr>
              {columns.map(({ name }) => (
                <th key={name} scope="col">
                  {name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {answer.rows.map((row, n) => (
              <tr key={n}>
                {columns.map(({ name, i }) => (
                  <td key={name}>{row[i]}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {answer.total > answer.rows.length && (
        <p className="kai-note">
          {t('card.firstRows', { shown: answer.rows.length, count: answer.total })}
        </p>
      )}
      <details className="kai-kql">
        <summary>{t('card.query')}</summary>
        <pre>{answer.kql}</pre>
      </details>
    </figure>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }): JSX.Element {
  return (
    <section className="kai-section">
      <h4>{title}</h4>
      {children}
    </section>
  )
}

/** One suggestion: why, what chat would be asked to change, and the numbers behind it. Its code on request. */
export function SuggestionCard({
  suggestion,
  chatBusy,
  onBuild,
  onMark,
  onOpenFile
}: {
  suggestion: KaizenSuggestion
  chatBusy: boolean
  onBuild: () => void
  onMark: (status: KaizenStatus) => void
  onOpenFile: (path: string, line?: number) => void
}): JSX.Element {
  const { t } = useTranslation('kaizen')
  const [open, setOpen] = useState(false)
  const titleId = useId()
  const { status, watch, latest } = suggestion
  const places = suggestion.places ?? []
  const answers = suggestion.evidence.flatMap((e) => (e.type === 'answer' ? [e.answer] : []))
  const answerId = (answer: KaizenAnswer): string => `${titleId}-${answer.id}`
  const see = (answer: KaizenAnswer): void => {
    setOpen(true)
    requestAnimationFrame(() =>
      document
        .getElementById(answerId(answer))
        ?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })
    )
  }
  const when =
    status === 'sent'
      ? t('card.sent', { time: relativeTime(suggestion.closedAt) })
      : status === 'dismissed'
        ? t('card.dismissed', { time: relativeTime(suggestion.closedAt) })
        : suggestion.againAt
          ? t('card.again', { time: relativeTime(suggestion.againAt) })
          : t('card.found', { time: relativeTime(suggestion.at) })

  return (
    <article
      className={`kai-card kai-card--${suggestion.kind}`}
      aria-labelledby={titleId}
      tabIndex={-1}
    >
      <header className="kai-card-head">
        <span className="kai-card-mark" aria-hidden="true">
          <Codicon name={KIND_ICON[suggestion.kind]} />
        </span>
        <div>
          <h3 id={titleId}>
            <CodeText text={suggestion.title} />
          </h3>
          <ul className="kai-card-meta">
            <li className="kai-kind">{t(`kind.${suggestion.kind}`)}</li>
            <li className={suggestion.impact === 'high' ? 'is-high' : undefined}>
              {t(`impact.${suggestion.impact}`)}
            </li>
            <li>{t(`effort.${suggestion.effort}`)}</li>
            <li>{when}</li>
          </ul>
        </div>
      </header>
      {status === 'sent' && watch && <Since watch={watch} latest={latest} />}
      <div className="kai-card-body">
        <div className="kai-card-what">
          <p>
            <CodeText text={suggestion.why} />
          </p>
          <Section title={t('card.change')}>
            <p className="kai-change">
              <CodeText text={suggestion.change} />
            </p>
          </Section>
        </div>
        <div className="kai-card-facts">
          <Section title={t('card.evidence')}>
            <ul className="kai-facts">
              {suggestion.evidence.map((evidence) => (
                <EvidenceItem
                  key={evidence.type === 'metric' ? evidence.metric.id : evidence.answer.id}
                  evidence={evidence}
                  onSee={see}
                />
              ))}
            </ul>
          </Section>
        </div>
      </div>
      {open && (
        <div className="kai-details">
          {places.length > 0 && (
            <Section title={t('card.code')}>
              {places.map((place) => (
                <div key={`${place.file}:${place.line}`} className="kai-place">
                  <button
                    type="button"
                    className="adv-link"
                    onClick={() => onOpenFile(place.file, place.line)}
                  >
                    <Codicon name="go-to-file" /> {place.file}:{place.line}
                  </button>
                  <EvidenceView
                    text={place.excerpt}
                    start={place.first}
                    file={place.file}
                    from={place.line}
                  />
                </div>
              ))}
            </Section>
          )}
          {answers.length > 0 && (
            <Section title={t('card.answers')}>
              {answers.map((answer) => (
                <Answer key={answer.id} id={answerId(answer)} answer={answer} />
              ))}
            </Section>
          )}
        </div>
      )}
      <footer className="kai-card-foot">
        {status === 'open' ? (
          <>
            <button
              type="button"
              className="btn btn--sm btn--primary"
              onClick={onBuild}
              disabled={chatBusy}
              title={chatBusy ? t('card.busy') : undefined}
            >
              <Codicon name="sparkle" /> {t(suggestion.kind === 'fix' ? 'card.fix' : 'card.build')}
            </button>
            <button
              type="button"
              className="btn btn--sm btn--ghost"
              onClick={() => onMark('dismissed')}
            >
              {t('card.dismiss')}
            </button>
          </>
        ) : (
          <button type="button" className="btn btn--sm btn--ghost" onClick={() => onMark('open')}>
            <Codicon name="discard" /> {t('card.reopen')}
          </button>
        )}
        {(places.length > 0 || answers.length > 0) && (
          <button
            type="button"
            className="adv-link kai-more"
            aria-expanded={open}
            onClick={() => setOpen((on) => !on)}
          >
            {t('card.details')} <Codicon name={open ? 'chevron-up' : 'chevron-down'} />
          </button>
        )}
      </footer>
    </article>
  )
}
