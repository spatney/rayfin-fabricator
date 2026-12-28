import { useEffect, useId, useMemo, useRef, useState, type JSX, type ReactNode } from 'react'
import type { StudioProject } from '@shared/ipc'
import type { KaizenRun, KaizenState, KaizenStatus, KaizenSuggestion } from '@shared/kaizen'
import { formatList, useTranslation } from '../../i18n'
import { moveTabFocus } from '../../menuFocus'
import { useToast } from '../../toast'
import { clock, CodeText, plainText, relativeTime } from '../advisor/format'
import { describeStep, stepLabel } from '../chat/toolPresentation'
import { StepLog } from '../goals/StepLog'
import { Codicon } from '../icons'
import { useNow } from '../team/runProgress'
import { byWorth, metricName, whenNext } from './format'
import { HowItWorks, Intro, SetupSteps } from './Intro'
import { Numbers } from './Numbers'
import { SpecPanel } from './SpecPanel'
import { SuggestionCard } from './SuggestionCard'
import type { KaizenController, KaizenLive } from './useKaizen'
import '../chat/chat.css'
import '../advisor/advisor.css'
import './kaizen.css'

interface Props {
  project: StudioProject
  kaizen: KaizenController
  /** Copilot is working in the app's chat, so nothing can be sent there. */
  chatBusy: boolean
  /** Send a suggestion to chat. */
  onBuild: (suggestion: KaizenSuggestion) => void
  /** Have chat turn the app's telemetry on. */
  onTurnOnTelemetry: () => void
  onUpdateRayfin: () => void
  onPublish: () => void
  onSignIn: () => void
  onOpenFile: (path: string, line?: number) => void
}

const TABS = ['open', 'sent', 'dismissed'] as const satisfies readonly KaizenStatus[]

/** How many runs show before "Show all". */
const RECENT = 4

function Banner({
  icon,
  tone,
  children,
  action
}: {
  icon: string
  tone?: 'error' | 'warn'
  children: ReactNode
  action?: { label: string; run: () => void; disabled?: boolean }
}): JSX.Element {
  return (
    <div
      className={`adv-banner${tone ? ` adv-banner--${tone}` : ''}`}
      role={tone ? 'alert' : 'status'}
    >
      <Codicon name={icon} />
      <span>{children}</span>
      {action && (
        <button type="button" className="adv-link" onClick={action.run} disabled={action.disabled}>
          {action.label}
        </button>
      )}
    </div>
  )
}

/** A run under way: what it's doing, for how long, and Copilot's steps on request. */
function Progress({
  live,
  projectPath,
  onOpenFile
}: {
  /** Absent when another Fabricator window runs it. */
  live: KaizenLive | null
  projectPath: string
  onOpenFile: (path: string) => void
}): JSX.Element {
  const { t } = useTranslation('kaizen')
  const now = useNow(Boolean(live))
  const [log, setLog] = useState(false)
  const step = live && [...live.tools].reverse().find((tool) => tool.state === 'running')
  return (
    <section className="kai-progress">
      <span className="step-spin" aria-hidden="true" />
      <div className="kai-progress-text">
        <p role="status">
          {!live
            ? t('progress.running')
            : live.reviewing
              ? t('progress.reviewing')
              : t(live.source ? `progress.${live.source}` : 'progress.starting')}
        </p>
        <span>
          {step ? `${stepLabel(describeStep(step, projectPath))}…` : t('progress.background')}
        </span>
      </div>
      <div className="kai-progress-side">
        {live && (
          <span className="kai-clock" title={t('progress.elapsed')}>
            {clock(Math.max(0, now - live.startedAt))}
          </span>
        )}
        {live && live.tools.length > 0 && (
          <button
            type="button"
            className="adv-link"
            aria-expanded={log}
            onClick={() => setLog((on) => !on)}
          >
            {t('progress.steps')} <Codicon name={log ? 'chevron-up' : 'chevron-down'} />
          </button>
        )}
      </div>
      {live && log && (
        <StepLog
          tools={live.tools}
          label={t('progress.steps')}
          projectPath={projectPath}
          onOpenFile={onOpenFile}
        />
      )}
    </section>
  )
}

/** What to do about the last run when Copilot didn't get to look. */
function LastRun({
  run,
  state,
  chatBusy,
  onRun,
  onTurnOnTelemetry,
  onPublish,
  onSignIn,
  onOpenSpec
}: {
  run: KaizenRun
  state: KaizenState
  onRun: () => void
  onOpenSpec: () => void
} & Pick<Props, 'chatBusy' | 'onTurnOnTelemetry' | 'onPublish' | 'onSignIn'>): JSX.Element | null {
  const { t } = useTranslation('kaizen')
  if (run.outcome === 'reviewed') return null
  if (run.outcome === 'quiet') {
    return (
      <Banner icon="pass" action={{ label: t('result.lookAnyway'), run: onRun }}>
        {t('result.quiet')}
      </Banner>
    )
  }
  if (run.outcome === 'noActivity') {
    return (
      <Banner icon="info" action={{ label: t('actions.tryAgain'), run: onRun }}>
        {t('result.noActivity', { count: state.signals?.days ?? 7 })}
      </Banner>
    )
  }
  const { kind, detail } = run.problem ?? { kind: 'failed' as const, detail: undefined }
  if (kind === 'stopped') return <Banner icon="info">{t('problem.stopped')}</Banner>
  const again = { label: t('actions.tryAgain'), run: onRun }
  const off = kind === 'notEnabled' && !state.setup.telemetryOn
  const action = {
    notPublished: { label: t('setup.publish'), run: onPublish },
    notEnabled: off
      ? { label: t('setup.turnOn'), run: onTurnOnTelemetry, disabled: chatBusy }
      : { label: t('setup.publish'), run: onPublish },
    notAvailable: undefined,
    signIn: { label: t('problem.signInAction'), run: onSignIn },
    denied: again,
    unreachable: again,
    spec: { label: t('spec.openFile'), run: onOpenSpec },
    copilot: again,
    failed: again
  }[kind]
  return (
    <Banner icon="warning" tone="warn" action={action}>
      {off ? t('problem.off') : t(`problem.${kind}`)}
      {detail && (kind === 'copilot' || kind === 'failed' || kind === 'spec') && ` ${detail}`}
    </Banner>
  )
}

function Runs({ runs }: { runs: KaizenRun[] }): JSX.Element {
  const { t } = useTranslation('kaizen')
  const [all, setAll] = useState(false)
  const said = (run: KaizenRun): { icon: string; text: string } => {
    if (run.outcome === 'quiet') return { icon: 'dash', text: t('runs.quiet') }
    if (run.outcome === 'noActivity') return { icon: 'dash', text: t('runs.noActivity') }
    if (run.outcome === 'failed') return { icon: 'warning', text: t('runs.failed') }
    return run.added
      ? { icon: 'lightbulb', text: t('runs.added', { count: run.added }) }
      : { icon: 'check', text: t('runs.nothingNew') }
  }
  return (
    <section className="kai-panel">
      <h3>{t('runs.title')}</h3>
      <ul className="kai-runs">
        {(all ? runs : runs.slice(0, RECENT)).map((run) => {
          const { icon, text } = said(run)
          return (
            <li key={run.id} className={`kai-run--${run.outcome}`}>
              <Codicon name={icon} />
              <span>{text}</span>
              <span className="kai-note">
                {t(run.trigger === 'schedule' ? 'runs.scheduled' : 'runs.byHand', {
                  time: relativeTime(run.at)
                })}
              </span>
              {run.outcome === 'reviewed' && Boolean(run.changes?.length) && (
                <span className="kai-note">
                  {t('runs.moved', {
                    what: formatList(
                      run.changes?.slice(0, 3).map((c) => metricName(c.metric)) ?? []
                    )
                  })}
                </span>
              )}
            </li>
          )
        })}
      </ul>
      {runs.length > RECENT && (
        <button type="button" className="adv-link" onClick={() => setAll((on) => !on)}>
          {all ? t('actions.showLess') : t('runs.all', { count: runs.length })}
        </button>
      )}
    </section>
  )
}

/** Why a list has nothing in it, and what puts something there. */
function Empty({
  tab,
  running,
  onWeekly
}: {
  tab: KaizenStatus
  running: boolean
  /** Have Kaizen look every week; absent when it already has a schedule. */
  onWeekly?: () => void
}): JSX.Element {
  const { t } = useTranslation('kaizen')
  if (tab !== 'open' || running) {
    return (
      <div className="adv-empty">
        <p>{t(tab === 'open' ? 'empty.running' : `empty.${tab}`)}</p>
      </div>
    )
  }
  return (
    <div className="adv-clear">
      <span className="adv-clear-badge" aria-hidden="true">
        <Codicon name="check" />
      </span>
      <p className="adv-clear-title">{t('empty.doneTitle')}</p>
      <p className="adv-clear-text">{t('empty.done')}</p>
      {onWeekly && (
        <button type="button" className="btn btn--sm" onClick={onWeekly}>
          <Codicon name="calendar" /> {t('empty.weekly')}
        </button>
      )}
    </div>
  )
}

/**
 * The Kaizen tab: what to improve next, from how people use the published app
 * and where it fails. Until Copilot has looked once, it says what Kaizen is for
 * and what the app still needs. Then come its suggestions, each with the numbers
 * and code behind it, for the user to send to chat or dismiss. Beside them, when
 * Kaizen runs and what it looks for.
 */
export default function KaizenView(props: Props): JSX.Element {
  const { project, kaizen, chatBusy, onBuild, onTurnOnTelemetry, onOpenFile } = props
  const { t } = useTranslation('kaizen')
  const toast = useToast()
  const { state, live, running, error } = kaizen
  const [tab, setTab] = useState<KaizenStatus>('open')
  const listId = useId()
  const listRef = useRef<HTMLDivElement>(null)
  useEffect(() => setTab('open'), [project.id])

  const lists = useMemo(() => {
    const of = (status: KaizenStatus): KaizenSuggestion[] =>
      (state?.suggestions ?? []).filter((s) => s.status === status)
    return { open: of('open').sort(byWorth), sent: of('sent'), dismissed: of('dismissed') }
  }, [state?.suggestions])

  const run = state?.runs[0]
  const review = state?.runs.find((r) => r.outcome === 'reviewed')
  const ready = state && state.setup.rayfinOk && state.setup.telemetryOn && state.setup.published
  // Copilot has looked at the app, so there's more to show than what Kaizen is.
  const looked =
    state && (state.suggestions.length > 0 || Boolean(review) || run?.outcome === 'quiet')
  const signals = state?.signals
  const openSpec = (): void => {
    if (state) void kaizen.save().then((made) => made && onOpenFile(state.spec.path))
  }

  /** Move a suggestion to another list. The focus goes to the card that takes its place. */
  const mark = async (suggestion: KaizenSuggestion, status: KaizenStatus): Promise<void> => {
    const n = lists[suggestion.status].indexOf(suggestion)
    if (!(await kaizen.mark(suggestion.id, status))) return
    if (status === 'dismissed') {
      toast.info(t('card.dismissedToast', { title: plainText(suggestion.title) }), {
        action: {
          label: t('actions.undo'),
          run: () => void kaizen.mark(suggestion.id, suggestion.status, project.id)
        },
        record: false
      })
    }
    requestAnimationFrame(() => {
      if (document.activeElement !== document.body) return
      const cards = listRef.current?.querySelectorAll<HTMLElement>('.kai-card')
      const next = cards?.[Math.min(n, cards.length - 1)] ?? listRef.current
      next?.focus({ preventScroll: true })
    })
  }

  return (
    <div className="adv kai">
      <header className="adv-bar">
        <div className="adv-bar-title" title={t('intro.text')}>
          <Codicon name="kaizen" />
          <span>{t('title')}</span>
        </div>
        {state && (
          <span className="adv-bar-sub">
            {run ? t('bar.last', { time: relativeTime(run.at) }) : t('bar.never')}
            {state.nextRun && ` · ${t('bar.next', { when: whenNext(state.nextRun) })}`}
          </span>
        )}
        <span className="adv-bar-spacer" />
        {running
          ? // One in another window is stopped there.
            live && (
              <button type="button" className="btn btn--sm btn--ghost" onClick={kaizen.stop}>
                <Codicon name="debug-stop" /> {t('actions.stop')}
              </button>
            )
          : // The first run starts from the page, beside what it does.
            (looked || !ready) && (
              <button
                type="button"
                className={`btn btn--sm${ready && lists.open.length === 0 ? ' btn--primary' : ''}`}
                onClick={kaizen.run}
                disabled={!ready}
                title={t(ready ? 'bar.runTitle' : 'bar.notReady')}
              >
                <Codicon name="play" /> {t('bar.run')}
              </button>
            )}
      </header>

      <div className="adv-scroll">
        <div className={`adv-inner kai-inner${ready || looked ? '' : ' kai-inner--one'}`}>
          <div className="kai-main">
            {error && (
              <Banner icon="error" tone="error">
                {error}
              </Banner>
            )}
            {!state && !error && <span className="shimmer-text">{t('loading')}</span>}

            {looked && (
              <header className="kai-head">
                <h2 className="adv-hero-title">{t('head.title')}</h2>
                {review && (review.summary || review.added === 0) && (
                  <p>
                    <span>
                      {review.summary && <CodeText text={review.summary} />}{' '}
                      {review === run && review.added === 0 && t('result.nothingNew')}
                    </span>
                    <span className="kai-note">
                      <Codicon name="sparkle" /> {t('head.by', { time: relativeTime(review.at) })}
                    </span>
                  </p>
                )}
              </header>
            )}
            {state && run && !running && (
              <LastRun
                {...props}
                run={run}
                state={state}
                onRun={kaizen.run}
                onOpenSpec={openSpec}
              />
            )}
            {state && !looked && (
              <Intro>
                {ready && !running && (
                  <div className="kai-row">
                    <button
                      type="button"
                      className={`btn${run?.outcome === 'failed' ? '' : ' btn--primary'}`}
                      onClick={kaizen.run}
                    >
                      <Codicon name="play" /> {t('bar.run')}
                    </button>
                    <span className="kai-note">{t('intro.note')}</span>
                  </div>
                )}
              </Intro>
            )}
            {state && !ready && <SetupSteps {...props} state={state} first={!looked} />}
            {running && (
              <Progress
                live={live}
                projectPath={project.path}
                onOpenFile={(path) => onOpenFile(path)}
              />
            )}
            {state && !looked && (
              <HowItWorks at={running ? (live?.reviewing ? 'suggest' : 'read') : undefined} />
            )}

            {signals && signals.metrics.length > 0 && <Numbers signals={signals} />}
            {signals && signals.unread.length > 0 && (
              <Banner icon="warning" tone="warn">
                {t('result.unread', {
                  parts: formatList(signals.unread.map((s) => t(`source.${s}`)))
                })}
              </Banner>
            )}
            {signals && signals.empty.includes('pages') && state && !state.setup.tracksPages && (
              <Banner
                icon="info"
                action={{
                  label: t('result.addTracking'),
                  run: onTurnOnTelemetry,
                  disabled: chatBusy
                }}
              >
                {t('result.noPages')}
              </Banner>
            )}

            {looked && (
              <section className="kai-suggestions">
                <div
                  className="adv-seg"
                  role="tablist"
                  aria-label={t('tabs.label')}
                  onKeyDown={moveTabFocus}
                >
                  {TABS.map((name) => (
                    <button
                      key={name}
                      type="button"
                      role="tab"
                      tabIndex={tab === name ? 0 : -1}
                      aria-selected={tab === name}
                      aria-controls={listId}
                      className={`adv-seg-btn${tab === name ? ' is-on' : ''}`}
                      onClick={() => setTab(name)}
                    >
                      {t(`tabs.${name}`)}
                      {lists[name].length > 0 && (
                        <span className="adv-seg-count">{lists[name].length}</span>
                      )}
                    </button>
                  ))}
                </div>
                {chatBusy && tab === 'open' && lists.open.length > 0 && (
                  <div className="adv-banner adv-banner--busy" role="status">
                    <span className="step-spin" aria-hidden="true" />
                    <span>{t('card.busy')}</span>
                  </div>
                )}
                <div
                  ref={listRef}
                  id={listId}
                  className="kai-list"
                  role="tabpanel"
                  aria-label={t(`tabs.${tab}`)}
                  tabIndex={-1}
                >
                  {lists[tab].map((suggestion) => (
                    <SuggestionCard
                      key={suggestion.id}
                      suggestion={suggestion}
                      chatBusy={chatBusy}
                      onBuild={() => onBuild(suggestion)}
                      onMark={(status) => void mark(suggestion, status)}
                      onOpenFile={onOpenFile}
                    />
                  ))}
                  {lists[tab].length === 0 && (
                    <Empty
                      tab={tab}
                      running={running}
                      onWeekly={
                        ready && state.spec.schedule.every === 'off' && !state.spec.error
                          ? () =>
                              void kaizen.save({
                                schedule: { every: 'week', on: 'monday', at: '09:00' }
                              })
                          : undefined
                      }
                    />
                  )}
                </div>
              </section>
            )}
          </div>

          {state && (ready || looked) && (
            <div className="kai-side">
              <SpecPanel key={project.id} state={state} save={kaizen.save} onOpenSpec={openSpec} />
              {state.runs.length > 0 && <Runs runs={state.runs} />}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
