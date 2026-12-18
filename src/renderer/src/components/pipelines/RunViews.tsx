import { useEffect, useId, useRef, useState, type JSX, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type {
  PipelineActivity,
  PipelineCheck,
  PipelineReview,
  PipelineRun,
  PipelineSource,
  PipelineStep,
  PipelineTask,
  PublishApp,
  PublishPipeline,
  PublishTarget,
  ReviewedDestination,
  RunAction
} from '@shared/pipelines'
import { formatLocale, useTranslation } from '../../i18n'
import { clockLabel } from '../../deployMeter'
import ConfirmModal from '../ConfirmModal'
import { Codicon } from '../icons'
import { useNow } from '../team/runProgress'
import { describeStep, destinations, failure, symbols, unfinished } from './model'
import {
  checkLabel,
  displayStatus,
  resolve,
  runProgress,
  stateOf,
  type RunProgress
} from './progress'

type Status = PipelineTask['status']

export function RunStatus({ status }: { status: Status }): JSX.Element {
  const { t } = useTranslation('pipelines')
  return (
    <span className={`pipe-status pipe-${status}`}>
      {status === 'running' ? (
        <Codicon name="loading" className="codicon-modifier-spin" />
      ) : (
        <span className="pipe-dot" aria-hidden="true" />
      )}
      {t(`status.${status}`)}
    </span>
  )
}

function Duration({ start, end }: { start: string; end?: string }): JSX.Element | null {
  const { t } = useTranslation('pipelines')
  const now = useNow(!end)
  const seconds = Math.floor(((end ? Date.parse(end) : now) - Date.parse(start)) / 1000)
  if (!Number.isFinite(seconds) || seconds < 0) return null
  const time =
    seconds < 3600
      ? clockLabel(seconds)
      : `${Math.floor(seconds / 3600)}:${clockLabel(seconds % 3600).padStart(5, '0')}`
  return (
    <time className="pipe-time" dateTime={`PT${seconds}S`} aria-label={t('live.elapsed', { time })}>
      {time}
    </time>
  )
}

function Facts({
  source,
  account,
  merged
}: {
  source: PipelineSource
  account?: string
  merged?: string
}): JSX.Element {
  const { t } = useTranslation('pipelines')
  return (
    <div className="pipe-facts">
      <div>
        <Codicon name="git-branch" />
        <span className="sr-only">{t('revision')}</span>
        <span>{[source.repo, source.folder, source.branch].filter(Boolean).join(' · ')}</span>
        <code title={source.revision}>{source.revision.slice(0, 9)}</code>
        {source.dirty && (
          <span className="pipe-local-edits" title={source.digest}>
            {t('uncommitted')}
          </span>
        )}
        {merged && <code title={merged}>→ {merged.slice(0, 9)}</code>}
      </div>
      {account && (
        <div>
          <Codicon name="account" />
          <span>
            {t('account')}: {account}
          </span>
        </div>
      )}
      {source.githubAccount && (
        <div>
          <Codicon name="github" />
          {source.githubAccount}
        </div>
      )}
    </div>
  )
}

function Destination({
  target,
  resolved,
  current,
  children
}: {
  target: PublishTarget
  resolved?: ReviewedDestination
  current?: Status
  children?: ReactNode
}): JSX.Element {
  const { t } = useTranslation('pipelines')
  const name = resolved?.name || target.firstPublish?.name
  const workspace = resolved?.workspace || target.firstPublish?.workspace
  const item = resolved?.itemId ?? target.itemId
  return (
    <div className="pipe-target" data-pipe-current={current}>
      <details open={!workspace}>
        <summary title={`${t('workspaceId')} · ${t('item')}`} tabIndex={0}>
          <Codicon name="location" />
          <span>
            <strong>{workspace ?? target.workspaceId}</strong>
            {name && name !== workspace && <span> · {name}</span>}
          </span>
          <Codicon name="chevron-right" />
          {resolved && resolved.operation !== 'update' && (
            <span
              className={
                resolved.operation === 'replace'
                  ? 'pipe-replace'
                  : item
                    ? 'pipe-created'
                    : 'pipe-new-app'
              }
            >
              {t(
                resolved.operation === 'replace'
                  ? 'space.replace'
                  : item
                    ? 'live.created'
                    : 'space.create'
              )}
            </span>
          )}
        </summary>
        <code>
          {t('workspaceId')}: {target.workspaceId}
        </code>
        {item && (
          <code>
            {t('item')}: {item}
          </code>
        )}
      </details>
      {Object.entries(target.parameters ?? {}).map(([key, value]) => (
        <code key={key}>
          {key} = {value}
        </code>
      ))}
      {Object.entries(target.connections ?? {}).map(([key, v]) => (
        <code key={key}>
          {key} → {v.workspaceId} / {v.itemId}
        </code>
      ))}
      {children}
    </div>
  )
}

function Link({ url, label }: { url?: string; label: string }): JSX.Element | null {
  if (!url || !URL.canParse(url) || new URL(url).protocol !== 'https:') return null
  return (
    <button className="link-btn" onClick={() => void window.api.openExternal(url)}>
      {label} <Codicon name="link-external" />
    </button>
  )
}

function Output({ log, live }: { log: string; live: boolean }): JSX.Element {
  const { t } = useTranslation('pipelines')
  const id = useId()
  const [show, setShow] = useState(false)
  const ref = useRef<HTMLPreElement>(null)
  const follow = useRef(true)
  useEffect(() => {
    if (show) ref.current?.scrollIntoView?.({ block: 'nearest' })
  }, [show])
  useEffect(() => {
    const el = ref.current
    if (el && follow.current) el.scrollTop = el.scrollHeight
  }, [show, log])
  return (
    <>
      <button
        type="button"
        className="link-btn pipe-log-toggle"
        aria-expanded={show}
        aria-controls={show ? id : undefined}
        onClick={() => {
          follow.current = true
          setShow(!show)
        }}
      >
        <Codicon name={show ? 'chevron-down' : 'chevron-right'} />
        {t(show ? 'live.hideOutput' : live ? 'live.output' : 'logs')}
      </button>
      {show && (
        <pre
          ref={ref}
          id={id}
          tabIndex={0}
          onScroll={(e) => {
            const el = e.currentTarget
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
          }}
        >
          {log}
        </pre>
      )}
    </>
  )
}

function TaskState({ task, run }: { task: PipelineTask; run: PipelineRun }): JSX.Element {
  const { t } = useTranslation('pipelines')
  const status = displayStatus(stateOf(task, run), task.phase)
  const active = status === 'running' || status === 'waiting' || status === 'paused'
  return (
    <span className="pipe-task-state">
      {task.startedAt && (task.finishedAt || active) && (
        <Duration start={task.startedAt} end={task.finishedAt} />
      )}
      {status === 'stopped' && task.status === 'queued' ? (
        <span className="pipe-status">{t('live.notRun')}</span>
      ) : status === 'succeeded' && task.target === undefined ? (
        <span className="sr-only">
          <RunStatus status={status} />
        </span>
      ) : (
        <RunStatus status={status} />
      )}
    </span>
  )
}

function TaskDetail({
  task,
  step,
  progress
}: {
  task: PipelineTask
  step: PipelineStep
  progress?: RunProgress
}): JSX.Element {
  const { t } = useTranslation('pipelines')
  const log = progress?.log ?? task.log
  const live =
    !!progress && task.status === 'running' && (step.kind === 'script' || step.kind === 'publish')
  const linkLabel =
    step.kind === 'publish'
      ? t('viewApp')
      : task.remoteId
        ? t(step.kind === 'review' ? 'live.pullRequest' : 'live.run', { number: task.remoteId })
        : t('viewRemote')
  return (
    <>
      {progress?.note && <p className="pipe-task-note">{progress.note}</p>}
      {task.detail && task.status !== 'waiting' && (
        <p className={`pipe-detail pipe-${task.status}`}>{failure(task.detail)}</p>
      )}
      {(task.url || task.previewUrl || log || live || task.attempts > 1) && (
        <div className="pipe-links">
          <Link url={task.url} label={linkLabel} />
          <Link url={task.previewUrl} label={t('preview')} />
          {task.attempts > 1 && <small>{t('attempts', { number: task.attempts })}</small>}
          {(log || live) && <Output log={log || t('live.noOutput')} live={live} />}
        </div>
      )}
    </>
  )
}

/** Keep the order and grouping stable as the reviewed steps become live tasks. */
function Timeline({
  plan,
  review,
  run,
  progress
}: {
  plan: PublishPipeline
  review?: PipelineReview
  run?: PipelineRun
  progress?: RunProgress
}): JSX.Element {
  const { t } = useTranslation('pipelines')
  const context = run ?? review
  if (!context) return <></>
  return (
    <ol className="pipe-timeline" aria-label={t('steps')}>
      {plan.steps.map((step, i) => {
        const tasks = run?.tasks.filter((task) => task.step === i) ?? []
        const grouped = step.kind === 'publish' && step.targets.length > 1
        const single = grouped ? undefined : tasks[0]
        const active = progress?.current?.step === i
        const failed = tasks.some((task) =>
          ['failed', 'uncertain', 'destructive'].includes(task.status)
        )
        const done = tasks.length > 0 && tasks.every((task) => task.status === 'succeeded')
        return (
          <li
            key={i}
            aria-current={active ? 'step' : undefined}
            data-pipe-current={active && single ? run?.status : undefined}
            className={done ? 'is-done' : failed && !active ? 'is-failed' : ''}
          >
            <span className="pipe-number" aria-hidden="true">
              {done ? <Codicon name="check" /> : i + 1}
            </span>
            <div className="pipe-content">
              <div className="pipe-line">
                <strong>
                  <Codicon name={symbols[step.kind]} title={t(`kinds.${step.kind}`)} />
                  {step.name}
                </strong>
                {single && run && <TaskState task={single} run={run} />}
                {grouped && run && (
                  <span className="pipe-group-count">
                    {t('live.published', {
                      done: tasks.filter((task) => task.status === 'succeeded').length,
                      total: tasks.length
                    })}
                  </span>
                )}
              </div>
              {step.kind === 'script' && <code>{describeStep(step, context.source)}</code>}
              {step.kind !== 'publish' &&
                step.kind !== 'script' &&
                !(step.kind === 'pause' && step.name === step.message) && (
                  <p>{describeStep(step, context.source)}</p>
                )}
              {step.kind === 'publish' &&
                step.targets.map((target, j) => {
                  const task = grouped ? tasks.find((task) => task.target === j) : undefined
                  const current = task && task === progress?.current
                  return (
                    <Destination
                      target={target}
                      key={target.workspaceId}
                      resolved={resolve(target, context.destinations)}
                      current={current ? run?.status : undefined}
                    >
                      {task && run && (
                        <>
                          <TaskState task={task} run={run} />
                          <TaskDetail
                            task={task}
                            step={step}
                            progress={current ? progress : undefined}
                          />
                        </>
                      )}
                    </Destination>
                  )
                })}
              {review && step.kind === 'publish' && grouped && (
                <p>{t(step.finishStep ? 'explain.finish' : 'explain.stop')}</p>
              )}
              {review && step.kind === 'script' && <pre>{review.scripts[step.script]}</pre>}
              {review && step.kind === 'pause' && step.name !== t('kinds.pause') && (
                <small>{t('kinds.pause')}</small>
              )}
              {step.kind === 'review' && review && (
                <>
                  {step.requireApproval && <p>{t('approval')}</p>}
                  <p>{t('merge')}</p>
                </>
              )}
              {step.kind === 'workflow' && (
                <>
                  {Object.entries(step.inputs ?? {}).map(([key, value]) => (
                    <code key={key}>
                      {key} = {value}
                    </code>
                  ))}
                  {step.destination && (
                    <Destination
                      target={step.destination}
                      resolved={resolve(step.destination, context.destinations)}
                    />
                  )}
                </>
              )}
              {single && (
                <TaskDetail task={single} step={step} progress={active ? progress : undefined} />
              )}
            </div>
          </li>
        )
      })}
    </ol>
  )
}

export function Review({
  review,
  plan,
  busy,
  checking,
  navigation,
  onStart
}: {
  review: PipelineReview
  plan: PublishPipeline
  busy: boolean
  checking?: PipelineCheck
  navigation: ReactNode
  onStart: (allow: boolean, replacements: PublishApp[]) => void
}): JSX.Element {
  const { t } = useTranslation('pipelines')
  const [scripts, setScripts] = useState(false)
  const [approved, setApproved] = useState<PublishApp[]>([])
  const needsScripts = plan.steps.some((step) => step.kind === 'script')
  const replacements = review.destinations?.filter((d) => d.operation === 'replace') ?? []
  const count = plan.steps.flatMap(destinations).length
  const approvalNeeded = (needsScripts && !scripts) || approved.length !== replacements.length
  return (
    <>
      <div className="modal-body">
        <div>
          <div className="pipe-line">
            <h3>{plan.name}</h3>
            {count > 0 && <span>{t('destinationCount', { count })}</span>}
          </div>
          <Facts {...review} />
        </div>
        <Timeline plan={plan} review={review} />
        {(needsScripts || plan.steps.some((s) => s.kind === 'publish')) && (
          <p className="pipe-note">{t('sourceNote')}</p>
        )}
        {plan.steps.some((s) => s.kind === 'workflow') && (
          <p className="pipe-note">{t('remoteNote')}</p>
        )}
        {needsScripts && (
          <label className="pipe-consent">
            <input
              type="checkbox"
              disabled={busy}
              checked={scripts}
              onChange={(e) => setScripts(e.target.checked)}
            />
            {t('allow')}
          </label>
        )}
        {replacements.map(({ workspaceId, itemId, name, workspace }) => (
          <label className="pipe-consent pipe-replace" key={workspaceId}>
            <input
              type="checkbox"
              disabled={busy || !itemId}
              checked={approved.some((a) => a.workspaceId === workspaceId)}
              onChange={(e) =>
                setApproved(
                  e.target.checked && itemId
                    ? [...approved, { workspaceId, itemId }]
                    : approved.filter((a) => a.workspaceId !== workspaceId)
                )
              }
            />
            {t('space.approve', { name, workspace })}
          </label>
        ))}
      </div>
      <div className="modal-footer">
        {navigation}
        <button
          className="btn btn--primary"
          disabled={busy || approvalNeeded}
          title={approvalNeeded ? t('focus.permissions') : undefined}
          onClick={() => onStart(scripts, approved)}
        >
          {busy && <span className="btn-spin" aria-hidden="true" />}
          {busy && checking ? checkLabel(checking) : t(busy ? 'focus.starting' : 'start')}
        </button>
      </div>
    </>
  )
}

export function RunDetails({
  run,
  activity,
  busy,
  stopping,
  error,
  back,
  action,
  onConfirming,
  onClose,
  refresh
}: {
  run: PipelineRun
  activity?: PipelineActivity
  busy: boolean
  stopping: boolean
  error?: string
  back: ReactNode
  action: (kind: RunAction) => void
  onConfirming: (open: boolean) => void
  onClose: () => void
  refresh: () => void
}): JSX.Element {
  const { t } = useTranslation('pipelines')
  const [confirm, setConfirm] = useState<'stop' | 'force'>()
  const progress = runProgress(run, activity)
  const { current, done, failed } = progress
  const shown = displayStatus(run.status, progress.phase)
  const total = run.tasks.length
  const body = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  function jump(): void {
    follow.current = true
    body.current?.querySelector('[data-pipe-current]')?.scrollIntoView?.({ block: 'nearest' })
  }
  useEffect(() => {
    if (follow.current && !body.current?.contains(document.activeElement)) jump()
  }, [current?.step, current?.target, current?.attempts])
  const task = run.tasks.find((task) => task.status === 'destructive')
  const step = task && run.plan.steps[task.step]
  const loss =
    step?.kind === 'publish' && task?.target !== undefined ? step.targets[task.target] : undefined
  const dest = loss && resolve(loss, run.destinations)
  const live = unfinished(run)
  const ticking = run.status === 'running' || run.status === 'waiting' || run.status === 'paused'
  const next =
    run.status === 'paused'
      ? 'continue'
      : run.status === 'failed'
        ? 'retry'
        : run.status === 'interrupted'
          ? 'resume'
          : undefined
  function ask(kind?: 'stop' | 'force'): void {
    onConfirming(!!kind)
    setConfirm(kind)
  }
  return (
    <>
      <div className="pipe-overview" data-status={shown}>
        <div className="pipe-line">
          <h3 title={run.plan.name}>{run.plan.name}</h3>
          <span className="pipe-summary-state">
            <RunStatus status={shown} />
            <Duration start={run.startedAt} end={ticking ? undefined : run.updatedAt} />
          </span>
        </div>
        <div className="pipe-meter">
          <div
            role="progressbar"
            aria-label={t('progress', { done, total })}
            aria-valuenow={done}
            aria-valuemin={0}
            aria-valuemax={total}
          >
            {run.tasks.map((task, i) => (
              <span key={i} data-state={displayStatus(stateOf(task, run), task.phase)} />
            ))}
          </div>
          <span>{t('progress', { done, total })}</span>
          {failed > 0 && <span className="pipe-failed">{t('live.failed', { count: failed })}</span>}
        </div>
        <div role="status" aria-atomic="true">
          {current ? (
            <button
              className="pipe-now"
              type="button"
              title={`${t('live.jump')} · ${progress.subject}\n${progress.label}`}
              onClick={jump}
            >
              <span>
                <span>
                  {progress.position} · {progress.subject}
                </span>
                <strong>{stopping ? t('stopping') : progress.label}</strong>
              </span>
              <Codicon name="target" />
            </button>
          ) : (
            <span className="sr-only">{t(`status.${run.status}`)}</span>
          )}
        </div>
      </div>
      <div
        className="modal-body pipe-run-body"
        ref={body}
        onScroll={(e) => {
          const section = e.currentTarget
          const row = section.querySelector('[data-pipe-current]')?.getBoundingClientRect()
          const viewport = section.getBoundingClientRect()
          if (row) follow.current = row.bottom >= viewport.top && row.top <= viewport.bottom
        }}
      >
        {error && (
          <div role="alert" className="pipe-warning">
            {error}
            <button className="link-btn" onClick={refresh}>
              {t('actions.refresh')}
            </button>
          </div>
        )}
        {run.error && (
          <div role="alert" className="alert alert--error">
            {failure(run.error)}
          </div>
        )}
        {run.status === 'uncertain' && <p className="pipe-warning">{t('uncertain')}</p>}
        <Timeline plan={run.plan} run={run} progress={progress} />
        <details className="pipe-run-facts">
          <summary tabIndex={0}>
            <Codicon name="chevron-right" />
            {t('live.details')}
            <time dateTime={run.startedAt}>
              {new Date(run.startedAt).toLocaleString(formatLocale(), {
                dateStyle: 'medium',
                timeStyle: 'short'
              })}
            </time>
          </summary>
          <Facts {...run} />
        </details>
      </div>
      <div className="modal-footer">
        {back}
        {live && (
          <button
            className={`btn btn--ghost${back ? '' : ' pipe-left'}`}
            disabled={busy || stopping}
            onClick={() => ask('stop')}
          >
            {t('stop')}
          </button>
        )}
        {next ? (
          <button
            className="btn btn--primary"
            disabled={busy || stopping}
            onClick={() => action(next)}
          >
            {busy && <span className="btn-spin" />}
            {t(next === 'continue' ? 'actions.continue' : next)}
          </button>
        ) : run.status === 'destructive' && loss ? (
          <button
            className="btn btn--danger"
            disabled={busy || stopping}
            onClick={() => ask('force')}
          >
            {t('force')}
          </button>
        ) : (
          <button
            className={`btn${live ? '' : ' btn--primary'}`}
            title={live ? t('snapshot') : undefined}
            disabled={busy}
            onClick={onClose}
          >
            {t(live ? 'focus.hide' : 'actions.done')}
          </button>
        )}
      </div>
      {confirm &&
        createPortal(
          <ConfirmModal
            title={run.plan.name}
            danger
            message={
              confirm === 'force' && loss ? (
                <>
                  <p>
                    {t('forceHelp', {
                      name: dest ? `${dest.name} · ${dest.workspace}` : loss.workspaceId
                    })}
                  </p>
                  <code>{dest?.itemId ?? loss.itemId}</code>
                </>
              ) : (
                t('stopHelp')
              )
            }
            confirmLabel={t(confirm === 'force' ? 'force' : 'stop')}
            onCancel={() => ask()}
            onConfirm={() => {
              ask()
              action(confirm)
            }}
          />,
          document.body
        )}
    </>
  )
}
