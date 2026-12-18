import type {
  PipelineActivity,
  PipelineCheck,
  PipelineRun,
  PipelineTask,
  PublishTarget,
  ReviewedDestination
} from '@shared/pipelines'
import { readDeployProgress } from '../../deployProgress'
import { translator } from '../../i18n'
import { failure, unfinished } from './model'

export function checkLabel(check: PipelineCheck): string {
  const t = translator('pipelines')
  if (check.phase === 'destination' && check.total > 1) return t('live.destinations', check)
  return t(`live.${check.phase}`)
}

export function resolve(
  target: PublishTarget,
  list?: ReviewedDestination[]
): ReviewedDestination | undefined {
  return list?.find(
    (d) =>
      d.workspaceId.toLowerCase() === target.workspaceId.toLowerCase() &&
      (!target.itemId || d.itemId?.toLowerCase() === target.itemId.toLowerCase())
  )
}

export function stateOf(task: PipelineTask, run?: PipelineRun): PipelineTask['status'] {
  if (run?.status === 'stopped' && ['queued', 'paused', 'waiting', 'running'].includes(task.status))
    return 'stopped'
  if (run?.status === 'interrupted' && task.status === 'waiting') return 'interrupted'
  return task.status
}

/** A workflow that is running remotely is active, not waiting for user input. */
export function displayStatus(
  status: PipelineTask['status'],
  phase?: PipelineTask['phase']
): PipelineTask['status'] {
  return status === 'waiting' && phase === 'remoteRunning' ? 'running' : status
}

export interface RunProgress {
  done: number
  failed: number
  current?: PipelineTask
  subject?: string
  position?: string
  label: string
  phase?: PipelineTask['phase']
  note?: string
  log?: string
}

/** One description for the app bar, run history and the focused timeline.
 * Only the runner can complete a task. CLI percentages describe one phase. */
export function runProgress(run: PipelineRun, activity?: PipelineActivity): RunProgress {
  const t = translator('pipelines')
  const done = run.tasks.filter((task) => task.status === 'succeeded').length
  const failed = run.tasks.filter((task) => task.status === 'failed').length
  const summary = { done, failed, label: t(`status.${run.status}`) }
  if (!unfinished(run)) return summary

  const current = run.tasks.find((task) => stateOf(task, run) === run.status)
  if (!current) return summary
  const step = run.plan.steps[current.step]
  const target =
    step.kind === 'publish' && current.target !== undefined
      ? step.targets[current.target]
      : undefined
  const subject = target
    ? resolve(target, run.destinations)?.workspace ||
      target.firstPublish?.workspace ||
      target.workspaceId
    : step.kind === 'pause' && step.name === step.message
      ? t('kinds.pause')
      : step.name
  const position = t('live.position', { number: current.step + 1, total: run.plan.steps.length })
  const live = activity && run.tasks[activity.index] === current ? activity : undefined
  const phase = live?.phase ?? current.phase
  const log = live?.log ?? current.log
  const result = { ...summary, current, subject, position, phase, log }
  if (live?.stopping) return { ...result, label: t('stopping') }
  if (step.kind === 'pause' && run.status === 'paused') return { ...result, label: step.message }
  if (!phase) {
    if (run.status === 'waiting' && current.detail)
      return { ...result, label: failure(current.detail) }
    return result
  }

  const publish = translator('publish')
  let label: string
  let note: string | undefined
  if (phase === 'publish') {
    // Do not estimate a phase from elapsed time, even for older CLIs.
    const earlier = live?.rayfin && !log?.includes(live.rayfin) ? live.rayfin : ''
    const progress = readDeployProgress([earlier, '\n', log ?? ''], 0)
    if (progress.topic === 'retry') label = publish('progress.retrying')
    else if (progress.topic === 'signin') label = publish('progress.waitingForSignIn')
    else if (progress.reading === 'pending') label = publish('progress.publishing')
    else {
      label = progress.current.label
      if (progress.percent !== null) label += ` · ${progress.percent}%`
      note = progress.detail ?? undefined
    }
  } else if (phase === 'install') label = publish('deploySteps.packages')
  else if (phase === 'script')
    label = t('live.script', { script: step.kind === 'script' ? step.script : step.name })
  else label = t(`live.${phase}`)

  if (run.status === 'failed') {
    // The provider can go straight from queued to failed between checks.
    // Don't describe its previous wait state as the cause of failure.
    if ((step.kind === 'review' || step.kind === 'workflow') && phase !== 'receipt') {
      return {
        ...result,
        label: current.detail === 'pipeline:checkFailed' ? t('errors.checkFailed') : result.label
      }
    }
    return { ...result, label: t('live.failedAt', { phase: label }) }
  }
  if (run.status !== 'running' && run.status !== 'waiting') return result
  return { ...result, label, note }
}
