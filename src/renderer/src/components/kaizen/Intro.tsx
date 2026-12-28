import type { JSX, ReactNode } from 'react'
import type { KaizenState } from '@shared/kaizen'
import { openDocs } from '../../docsLinks'
import { useTranslation } from '../../i18n'
import { Codicon } from '../icons'

/** What Kaizen is for, until it has looked at the app once. */
export function Intro({ children }: { children?: ReactNode }): JSX.Element {
  const { t } = useTranslation('kaizen')
  return (
    <section className="kai-intro">
      <span className="kai-intro-mark" aria-hidden="true">
        <Codicon name="kaizen" />
      </span>
      <div>
        <h2 className="adv-hero-title">{t('intro.title')}</h2>
        <p className="kai-intro-text">{t('intro.text')}</p>
        {children}
      </div>
    </section>
  )
}

const LOOP = [
  { id: 'read', icon: 'graph-line' },
  { id: 'suggest', icon: 'sparkle' },
  { id: 'build', icon: 'comment' },
  { id: 'check', icon: 'pass' }
] as const

/** The loop Kaizen goes round, with an example. During the first run, `at` is where it is. */
export function HowItWorks({ at }: { at?: 'read' | 'suggest' }): JSX.Element {
  const { t } = useTranslation('kaizen')
  const now = LOOP.findIndex((step) => step.id === at)
  return (
    <section className="kai-how" aria-label={t('how.title')}>
      <ol className="kai-loop">
        {LOOP.map(({ id, icon }, n) => (
          <li
            key={id}
            className={n === now ? 'is-now' : n < now ? 'is-done' : undefined}
            aria-current={n === now ? 'step' : undefined}
          >
            <strong>
              <Codicon name={n < now ? 'pass-filled' : icon} />
              {t(`how.${id}`)}
            </strong>
            <span>{t(`how.${id}Text`)}</span>
          </li>
        ))}
      </ol>
      <div className="kai-example">
        <span>{t('how.example')}</span>
        <span className="is-bad">
          <Codicon name="error" /> {t('how.exampleRead')}
        </span>
        <span>
          <Codicon name="arrow-right" className="kai-then" />
          <Codicon name="bug" /> {t('how.exampleSuggest')}
        </span>
        <span className="is-good">
          <Codicon name="arrow-right" className="kai-then" />
          <Codicon name="pass" /> {t('how.exampleCheck')}
        </span>
        <button type="button" className="adv-link" onClick={() => openDocs('kaizen')}>
          <Codicon name="book" /> {t('spec.learnMore')}
        </button>
      </div>
    </section>
  )
}

/** What the app still needs before there's anything to read. */
export function SetupSteps({
  state,
  first,
  chatBusy,
  onTurnOnTelemetry,
  onUpdateRayfin,
  onPublish
}: {
  state: KaizenState
  /** Kaizen hasn't looked at the app yet. */
  first: boolean
  chatBusy: boolean
  onTurnOnTelemetry: () => void
  onUpdateRayfin: () => void
  onPublish: () => void
}): JSX.Element {
  const { t } = useTranslation('kaizen')
  const { setup } = state
  const steps = [
    {
      done: setup.rayfinOk,
      title: t('setup.rayfin'),
      hint: setup.rayfin ? t('setup.rayfinHas', { version: setup.rayfin }) : t('setup.rayfinNone'),
      action: { label: t('setup.update'), run: onUpdateRayfin, chat: true }
    },
    {
      done: setup.telemetryOn,
      title: t('setup.telemetry'),
      hint: t('setup.telemetryHint'),
      action: { label: t('setup.turnOn'), run: onTurnOnTelemetry, chat: true }
    },
    {
      done: setup.published,
      title: t('setup.published'),
      hint: t('setup.publishedHint'),
      action: { label: t('setup.publish'), run: onPublish, chat: false }
    }
  ]
  // One thing to do at a time: each step needs the one before.
  const next = steps.findIndex((step) => !step.done)
  return (
    <section className="kai-setup">
      <header>
        <h3>{t(first ? 'setup.title' : 'setup.titleAgain')}</h3>
        <span className="kai-note">
          {t('setup.count', { done: steps.filter((s) => s.done).length, total: steps.length })}
        </span>
      </header>
      <ol>
        {steps.map((step, n) => (
          <li
            key={step.title}
            className={step.done ? 'is-done' : n === next ? 'is-next' : undefined}
            aria-current={n === next ? 'step' : undefined}
          >
            <span className="kai-setup-mark" aria-hidden="true">
              {step.done ? <Codicon name="check" /> : n + 1}
            </span>
            <span className="kai-setup-text">
              <strong>
                {step.title}
                <span className="sr-only">
                  {' '}
                  ({step.done ? t('setup.ready') : t('setup.missing')})
                </span>
              </strong>
              {!step.done && <span>{step.hint}</span>}
            </span>
            {n === next && (
              <button
                type="button"
                className="btn btn--sm btn--primary"
                onClick={step.action.run}
                disabled={step.action.chat && chatBusy}
                title={step.action.chat && chatBusy ? t('card.busy') : undefined}
              >
                {step.action.label}
              </button>
            )}
          </li>
        ))}
      </ol>
    </section>
  )
}
