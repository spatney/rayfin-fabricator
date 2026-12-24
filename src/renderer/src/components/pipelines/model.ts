import type {
  PipelineCatalog,
  PipelineIndex,
  PipelineRun,
  PipelineSource,
  PipelineStep,
  PublishDestination,
  PublishPipeline,
  PublishTarget,
  SavedPipeline
} from '@shared/pipelines'
import { formatList, translator } from '../../i18n'
import { errorMessage } from '../../errorReport'
import type strings from '../../i18n/locales/en/pipelines.json'

export const symbols = {
  publish: 'cloud-upload',
  script: 'terminal',
  pause: 'debug-pause',
  review: 'git-pull-request',
  workflow: 'run-all'
}

export const appKey = (app: PublishTarget): string =>
  `${app.workspaceId}:${app.itemId ?? `new:${app.firstPublish?.createId}`}`.toLowerCase()

export const sameApp = (a: PublishTarget, b: PublishTarget): boolean => appKey(a) === appKey(b)

export function recordedApp(
  catalog: PipelineCatalog,
  target: PublishTarget
): PublishDestination | undefined {
  const key = target.firstPublish?.createId
  const app = key ? catalog.created?.[key.toLowerCase()] : target
  if (!app || app.workspaceId.toLowerCase() !== target.workspaceId.toLowerCase()) return
  return catalog.targets.find((candidate) => sameApp(app, candidate))
}

/** The pipeline an app has to go live through. Its steps on GitHub see to that, so there's none
 * while they're off. */
export function route(
  { providers }: Pick<PipelineCatalog, 'providers'>,
  saved: SavedPipeline[],
  app: PublishTarget
): SavedPipeline | undefined {
  if (!providers) return
  return saved.find(({ plan }) =>
    plan.steps.some(
      (step) =>
        step.kind === 'workflow' &&
        step.destination?.workspaceId.toLowerCase() === app.workspaceId.toLowerCase()
    )
  )
}

export function unfinished(run: PipelineRun | undefined): boolean {
  return !!run && run.status !== 'stopped' && run.status !== 'succeeded'
}

/** Whether Fabricator works on a run now, or follows it on GitHub or Azure DevOps. */
export function underWay(run: PipelineRun | undefined): boolean {
  return run?.status === 'running' || run?.status === 'waiting'
}

/** Runs on GitHub or Azure DevOps. */
export function isRemote(step: { kind: PipelineStep['kind'] }): boolean {
  return step.kind === 'review' || step.kind === 'workflow'
}

/** Where to see whether a workflow started. */
export function workflowUrl(step: PipelineStep, source: PipelineSource): string | undefined {
  if (step.kind !== 'workflow') return
  const [organization, project, repo, workflow] = [
    step.organization ?? '',
    step.project ?? '',
    source.repo ?? '',
    step.workflow
  ].map((part) => part.split('/').map(encodeURIComponent).join('/'))
  if (step.provider === 'azure')
    return `https://dev.azure.com/${organization}/${project}/_build?definitionId=${workflow}`
  const host = source.githubAccount?.split('@')[1] ?? 'github.com'
  return repo && `https://${host}/${repo}/actions/workflows/${workflow}`
}

export function failure(reason: unknown): string {
  const message = errorMessage(reason)
  if (!message.startsWith('pipeline:')) return message
  const code = message.slice('pipeline:'.length) as keyof typeof strings.errors
  return translator('pipelines')(`errors.${code}`, { defaultValue: message })
}

export function stepOf(kind: PipelineStep['kind'], catalog: PipelineCatalog): PipelineStep {
  const name = translator('pipelines')(`kinds.${kind}`)
  switch (kind) {
    case 'publish':
      return { kind, name, targets: [], finishStep: true }
    case 'pause':
      return { kind, name, message: name }
    case 'script':
      return { kind, name, script: catalog.scripts[0] ?? '' }
    case 'review':
      return { kind, name, base: 'main', check: '', requireApproval: true }
    case 'workflow':
      return { kind, name, provider: 'github', mode: 'start', workflow: '' }
  }
}

export function destinations(step: PipelineStep): PublishTarget[] {
  if (step.kind === 'publish') return step.targets
  return step.kind === 'workflow' && step.destination ? [step.destination] : []
}

/** Where `run` published since it was `before`, whether from this computer or by a workflow. */
export function publishedSince(before: PipelineRun | undefined, run: PipelineRun): PublishTarget[] {
  return run.tasks.flatMap((task, i) => {
    const already = before?.id === run.id && before.tasks[i]?.status === 'succeeded'
    if (task.status !== 'succeeded' || already) return []
    const apps = destinations(run.plan.steps[task.step])
    return task.target === undefined ? apps : apps.slice(task.target, task.target + 1)
  })
}

export function assignedStep(plan: PublishPipeline, index: number, app: PublishTarget): number {
  return plan.steps.findIndex(
    (step, i) =>
      i !== index &&
      destinations(step).some(
        (target) => target.workspaceId.toLowerCase() === app.workspaceId.toLowerCase()
      )
  )
}

/** Keep each stage together; the steps are the only source of destinations. */
export function pipelineSummary(
  plan: PublishPipeline,
  resolve: (target: PublishTarget) => string | undefined
): string {
  const stages = plan.steps.map(destinations).filter((apps) => apps.length)
  if (!stages.length)
    return plan.steps
      .map((step) => (step.kind === 'workflow' ? step.environment || step.workflow : step.name))
      .join(' → ')
  const labels = stages.map((apps) =>
    apps.map((target) => resolve(target) ?? target.firstPublish?.workspace)
  )
  if (labels.some((stage) => stage.some((name) => !name)))
    return translator('pipelines')('destinationCount', { count: stages.flat().length })
  return labels.map((stage) => stage.join(', ')).join(' → ')
}

/** Whether Publish goes through a pipeline now, or has to wait for one. Plans that can't be read
 * could protect an app, as long as the steps that do are on. */
export function usesPipeline(index: PipelineIndex): boolean {
  return Boolean(
    index.selectedId ||
    index.activeRoute ||
    (index.error && index.providers) ||
    unfinished(index.runs[0])
  )
}

export function withReview(bridge: NonNullable<PipelineIndex['bridge']>): PublishPipeline {
  const t = translator('pipelines')
  return {
    id: crypto.randomUUID(),
    name: t('bridge'),
    steps: [
      {
        kind: 'review',
        name: t('kinds.review'),
        base: bridge.base,
        check: 'fabricator.yml',
        requireApproval: bridge.requireApproval
      },
      {
        kind: 'workflow',
        name: t('kinds.workflow'),
        provider: 'github',
        mode: 'follow',
        workflow: 'fabricator.yml',
        environment: `production/${bridge.folder}`
      }
    ]
  }
}

export function appName(catalog: PipelineCatalog, app: PublishTarget): string {
  return recordedApp(catalog, app)?.name ?? app.firstPublish?.workspace ?? app.workspaceId
}

export function draftName(steps: PipelineStep[], catalog: PipelineCatalog): string {
  const t = translator('pipelines')
  const apps = steps.flatMap(destinations).map((app) => appName(catalog, app))
  if (!apps.length) return t('new')
  const title = t('publishTo', { apps: formatList(apps) })
  return title.length <= 64 ? title : t('destinationCount', { count: apps.length })
}

export function describeStep(
  step: PipelineStep,
  catalog: Pick<PipelineCatalog, 'branch' | 'repo'>
): string {
  const t = translator('pipelines')
  switch (step.kind) {
    case 'publish':
      return step.targets.length
        ? t('destinationCount', { count: step.targets.length })
        : t('chooseTargets')
    case 'script':
      return `npm run ${step.script}`
    case 'pause':
      return step.message
    case 'review':
      return `${catalog.repo ?? 'GitHub'} · ${catalog.branch} → ${step.base}${step.check ? ` · ${step.check}` : ''}`
    case 'workflow':
      return [
        step.provider === 'azure'
          ? ['Azure DevOps', [step.organization, step.project].filter(Boolean).join('/')]
              .filter(Boolean)
              .join(' · ')
          : 'GitHub Actions',
        step.workflow,
        step.mode === 'start' ? t('dispatch') : t('follow'),
        step.environment
      ]
        .filter(Boolean)
        .join(' · ')
  }
}

const id = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i

export function invalidPlan(
  plan: PublishPipeline,
  catalog: PipelineCatalog,
  saved: SavedPipeline[]
): string | undefined {
  const t = translator('pipelines')
  let reviewed = false
  let approved = false
  const seen = new Set<string>()
  if (!plan.name.trim() || !plan.steps.length) return t('errors.invalid')
  if (!catalog.providers && plan.steps.some(isRemote)) return t('errors.providers')
  for (const step of plan.steps) {
    if (!step.name.trim()) return t('errors.invalid')
    if (reviewed && (step.kind === 'script' || step.kind === 'publish' || step.kind === 'review'))
      return t('afterMerge')
    switch (step.kind) {
      case 'publish':
        if (!step.targets.length) return t('chooseTargets')
        for (const target of step.targets) {
          const key = target.workspaceId.toLowerCase()
          const targetExists = recordedApp(catalog, target)
          if (
            seen.has(key) ||
            (!targetExists &&
              (!target.firstPublish ||
                catalog.targets.some((app) => app.workspaceId.toLowerCase() === key)))
          )
            return t('errors.target')
          seen.add(key)
          if (route(catalog, saved, target)) return t('errors.protected')
          if (
            Object.values(target.connections ?? {}).some(
              (app) => !id.test(app.itemId) || !id.test(app.workspaceId)
            )
          )
            return t('errors.inputs')
        }
        break
      case 'script':
        if (!catalog.scripts.includes(step.script)) return t('errors.scriptMissing')
        break
      case 'pause':
        if (!step.message.trim()) return t('errors.invalid')
        break
      case 'review':
        reviewed = true
        approved = step.requireApproval
        if (!step.base.trim()) return t('errors.invalid')
        break
      case 'workflow':
        if (!step.workflow || (step.provider === 'azure' && (!step.organization || !step.project)))
          return t('errors.invalid')
        if (step.destination) {
          const key = step.destination.workspaceId.toLowerCase()
          const required = route(catalog, saved, step.destination)
          if (
            !approved ||
            !step.environment ||
            step.mode !== 'follow' ||
            step.provider !== 'github' ||
            seen.has(key) ||
            (required && required.plan.id !== plan.id)
          )
            return t('errors.route')
          seen.add(key)
        }
        break
    }
  }
}
