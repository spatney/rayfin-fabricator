import { useEffect, useId, useRef, useState, type JSX } from 'react'
import type { StudioProject } from '@shared/ipc'
import type {
  PipelineCheck,
  PipelineReview,
  PipelineRun,
  PublishApp,
  RunAction,
  SavedPipeline
} from '@shared/pipelines'
import { translator, useTranslation } from '../../i18n'
import { useModalFocus } from '../../modalFocus'
import { useSuppressPreview } from '../../overlay'
import { Codicon } from '../icons'
import { failure, underWay, unfinished, withReview } from './model'
import type { PipelineControl } from './Pipelines'
import { checkLabel } from './progress'
import { Review, RunDetails, type RunHelp } from './RunViews'
import './run.css'

export type RunIntent =
  | 'bridge'
  | { publish: string | undefined }
  /** `replaces` is a run that needs someone, which this one ends once it starts. */
  | { draft: SavedPipeline; replaces?: PipelineRun }
  | { run: PipelineRun }

/** What changed since a run that needs someone was reviewed, if anything. */
function useOutdated(
  projectId: string,
  run: PipelineRun | undefined,
  saved: SavedPipeline[]
): 'app' | 'plan' | undefined {
  const waits = unfinished(run) && !underWay(run)
  const id = waits ? run?.id : undefined
  const [changed, setChanged] = useState<string>()
  useEffect(() => {
    if (!id) return
    let current = true
    const check = (): void => {
      window.api.pipelines
        .changed(projectId, id)
        .then((yes) => {
          if (current) setChanged(yes ? id : undefined)
        })
        .catch((reason) => console.warn('Could not compare the app with the reviewed one', reason))
    }
    check()
    window.addEventListener('focus', check)
    return () => {
      current = false
      window.removeEventListener('focus', check)
    }
  }, [projectId, id, run?.updatedAt])
  if (!run || !id) return
  if (changed === id) return 'app'
  const plan = saved.find((entry) => entry.plan.id === run.plan.id)?.plan
  return plan && JSON.stringify(plan) !== JSON.stringify(run.plan) ? 'plan' : undefined
}

/** A run to show instead of a review: one that started elsewhere meanwhile. Not the one the review
 * is to replace, unless someone had it go on. */
function inTheWay(
  last: PipelineRun | undefined,
  replacesId: string | undefined
): PipelineRun | undefined {
  return unfinished(last) && (last?.id !== replacesId || underWay(last)) ? last : undefined
}

interface Props {
  project: StudioProject
  control: PipelineControl
  help: RunHelp
  intent: RunIntent
  onClose: () => void
  onBack?: (ran: boolean) => void
  returnTo?: 'history' | 'editor' | 'create'
  onStarted?: () => void
}

/** Publish never mounts the editor or loads its catalog. Run history also works
 * when the current checkout is missing files needed to edit a pipeline. */
export function RunDialog({
  project,
  control,
  help,
  intent,
  onClose,
  onBack,
  returnTo,
  onStarted
}: Props): JSX.Element {
  useSuppressPreview()
  const dialog = useModalFocus()
  const titleId = useId()
  const { t } = useTranslation('pipelines')
  const { refresh, data } = control
  const id = project.id
  const [tracking, setTracking] = useState<PipelineRun | undefined>(() =>
    intent !== 'bridge' && 'run' in intent ? intent.run : undefined
  )
  const tracked = tracking && (data?.runs.find((r) => r.id === tracking.id) ?? tracking)
  /** The run whose pipeline is reviewed once more, with the app as it is now. */
  const [again, setAgain] = useState<PipelineRun>()
  const run = again ? undefined : tracked
  const outdated = useOutdated(id, run, data?.saved ?? [])
  const replaces = again ?? (intent !== 'bridge' && 'draft' in intent ? intent.replaces : undefined)
  const replacesId = replaces?.id
  const [entry, setEntry] = useState(() =>
    intent === 'bridge'
      ? undefined
      : 'draft' in intent
        ? intent.draft
        : 'publish' in intent
          ? data?.saved.find((e) => e.plan.id === intent.publish)
          : undefined
  )
  const [review, setReview] = useState<PipelineReview>()
  const [checking, setChecking] = useState<PipelineCheck>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [busy, setBusy] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const pending = useRef(false)
  const missing =
    intent !== 'bridge' &&
    'publish' in intent &&
    data?.selectedId &&
    !data.error &&
    !data.saved.some((p) => p.plan.id === data.selectedId)

  useEffect(() => {
    let current = true
    async function check(): Promise<void> {
      const latest = await refresh()
      if (!current || (tracking && !again) || !latest) return
      const other = inTheWay(latest.runs[0], replacesId)
      if (other) {
        setAgain(undefined)
        setTracking(other)
        return
      }
      if (latest.error) throw latest.error
      const next = again
        ? (latest.saved.find((p) => p.plan.id === again.plan.id) ?? {
            scope: 'private' as const,
            plan: again.plan
          })
        : intent === 'bridge'
          ? latest.bridge && { scope: 'private' as const, plan: withReview(latest.bridge) }
          : 'draft' in intent
            ? intent.draft
            : 'publish' in intent
              ? latest.saved.find((p) => p.plan.id === intent.publish)
              : undefined
      setEntry(next)
      if (!next) throw new Error(translator('pipelines')('missing'))
      const fromPublish = !again && intent !== 'bridge' && 'publish' in intent
      if (fromPublish && (latest.selectedId ?? latest.activeRoute) !== next.plan.id)
        throw 'pipeline:stale'
      const checked = await window.api.pipelines.review(
        id,
        next.plan,
        fromPublish,
        replacesId,
        (progress) => {
          if (current && !pending.current) setChecking(progress)
        }
      )
      if (current) setReview(checked)
    }
    if (!tracking || again || (intent !== 'bridge' && 'run' in intent)) {
      void check().catch((reason) => {
        if (current) setError(failure(reason))
      })
    }
    return () => {
      current = false
    }
  }, [id, intent, tracking, again, replacesId, refresh, attempt])
  // What it waits on may just have been done on GitHub.
  const waiting = run?.status === 'waiting'
  useEffect(() => {
    if (waiting) void window.api.pipelines.look()
  }, [waiting])
  function reviewAgain(of?: PipelineRun): void {
    setAgain(of)
    setReview(undefined)
    setChecking(undefined)
    setError('')
  }

  const work = async (operation: () => Promise<void>): Promise<void> => {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    setError('')
    try {
      await operation()
    } catch (reason) {
      // A start consumes its review even when it fails. Never send the same
      // ticket twice or assume an ambiguous start did not take effect.
      setReview(undefined)
      setError(failure(reason))
      const other = inTheWay((await refresh())?.runs[0], replacesId)
      if (!run && other) {
        setAgain(undefined)
        setTracking(other)
      }
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  const start = (allowScripts: boolean, replacements: PublishApp[]): void => {
    if (!review) return
    void work(async () => {
      setChecking(undefined)
      const started = await window.api.pipelines.start(
        id,
        review.ticket,
        allowScripts,
        replacements,
        setChecking
      )
      control.track(started)
      setAgain(undefined)
      setTracking(started)
      onStarted?.()
    })
  }
  const action = (kind: RunAction, task?: number): void => {
    if (!run) return
    void work(async () => {
      const next = await window.api.pipelines.action(id, run.id, kind, run.updatedAt, task)
      control.track(next)
      setStopping(kind === 'stop' && unfinished(next))
    })
  }
  const blocked = busy || confirming
  const close = (): void => {
    if (blocked) return
    if (again) reviewAgain()
    else if (!run && onBack) onBack(false)
    else onClose()
  }
  const problem = error || control.error || (!run && missing ? t('missing') : undefined)
  const activity = run && control.run?.id === run.id ? control.activity : undefined
  const back = (again || onBack) && (
    <button
      type="button"
      className="btn btn--ghost pipe-left"
      disabled={busy}
      onClick={() => (again ? reviewAgain() : onBack?.(!!run))}
    >
      <Codicon name="arrow-left" />
      {t(
        again
          ? 'focus.backRun'
          : returnTo === 'history'
            ? 'focus.backHistory'
            : returnTo === 'create'
              ? 'actions.back'
              : 'focus.backEditor'
      )}
    </button>
  )
  const edit = !onBack && entry && (
    <button
      type="button"
      className="btn btn--ghost pipe-left"
      disabled={busy}
      onClick={() => control.open(intent === 'bridge' ? 'team' : { id: entry.plan.id })}
    >
      <Codicon name="edit" />
      {t('focus.edit')}
    </button>
  )
  const cancel = !onBack && !again && (
    <button className="btn btn--ghost" disabled={busy} onClick={close}>
      {t('actions.cancel')}
    </button>
  )
  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget) close()
      }}
    >
      <div
        className="modal pipe-focus"
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        inert={confirming}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !confirming) {
            e.stopPropagation()
            close()
          }
        }}
      >
        <div className="modal-header">
          <h2 id={titleId}>
            {t(run ? 'focus.run' : 'focus.review')} <span>· {project.name}</span>
          </h2>
          <button
            type="button"
            className="icon-btn"
            aria-label={t('actions.close')}
            disabled={busy}
            onClick={close}
          >
            <Codicon name="close" />
          </button>
        </div>
        {run ? (
          <RunDetails
            key={run.id}
            run={run}
            activity={activity}
            outdated={outdated}
            busy={busy}
            stopping={(stopping || !!activity?.stopping) && underWay(run)}
            error={problem}
            back={back}
            help={{
              onDiagnose:
                help.onDiagnose &&
                (() => {
                  onClose()
                  help.onDiagnose?.()
                }),
              onFix:
                help.onFix &&
                ((script, output) => {
                  onClose()
                  help.onFix?.(script, output)
                })
            }}
            action={action}
            onReviewAgain={() => reviewAgain(run)}
            onConfirming={setConfirming}
            onClose={close}
            refresh={() => {
              setError('')
              void refresh()
            }}
          />
        ) : entry && review && !problem ? (
          <Review
            key={review.ticket}
            plan={entry.plan}
            review={review}
            replaces={replaces}
            busy={busy}
            checking={checking}
            onStart={start}
            navigation={
              <>
                {back ?? edit}
                {cancel}
              </>
            }
          />
        ) : (
          <>
            <div className="modal-body">
              {entry && <h3>{entry.plan.name}</h3>}
              {problem ? (
                <div className="alert alert--error" role="alert">
                  {problem}
                </div>
              ) : (
                <div className="pipe-checking" role="status">
                  <span className="ws-spinner" aria-hidden="true" />
                  {checking ? checkLabel(checking) : t('focus.checking')}
                </div>
              )}
            </div>
            <div className="modal-footer">
              {back ?? (problem && edit)}
              {cancel}
              {missing && (
                <button
                  className="btn"
                  disabled={busy}
                  onClick={() =>
                    void work(async () => {
                      await control.select(null)
                      onClose()
                    })
                  }
                >
                  {t('useActive')}
                </button>
              )}
              {problem && (
                <button
                  className="btn btn--primary"
                  disabled={busy}
                  onClick={() => {
                    setError('')
                    setReview(undefined)
                    setChecking(undefined)
                    setAttempt((n) => n + 1)
                  }}
                >
                  {t('actions.tryAgain')}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
