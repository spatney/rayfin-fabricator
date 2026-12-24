import { useContext, useId, useRef, useState, type JSX } from 'react'
import type {
  PipelineCatalog,
  PipelineIndex,
  PipelineStep,
  PublishApp,
  PublishPipeline,
  PublishTarget,
  SavedPipeline
} from '@shared/pipelines'
import { useTranslation } from '../../i18n'
import { Codicon } from '../icons'
import { timeAgo } from '../team/runProgress'
import { ChooseWorkspace } from './WorkspacePicker'
import {
  appKey,
  appName,
  assignedStep,
  describeStep,
  destinations,
  draftName,
  invalidPlan,
  isRemote,
  recordedApp,
  route,
  sameApp,
  stepOf,
  symbols
} from './model'

const kinds: PipelineStep['kind'][] = ['publish', 'script', 'pause', 'review', 'workflow']

/** The same selection starts a new pipeline or edits one publish step. */
export function Destinations({
  catalog,
  saved,
  targets,
  onChange,
  onOpen,
  stage,
  disabled
}: {
  catalog: PipelineCatalog
  saved: SavedPipeline[]
  targets: PublishTarget[]
  onChange: (targets: PublishTarget[]) => void
  onOpen: (entry: SavedPipeline) => void
  stage?: { plan: PublishPipeline; index: number }
  disabled?: boolean
}): JSX.Element {
  const { t } = useTranslation('pipelines')
  const choose = useContext(ChooseWorkspace)
  const rows = catalog.targets.map((app) => ({
    app,
    selected: targets.find((target) => recordedApp(catalog, target) === app),
    required: route(catalog, saved, app),
    assigned: stage ? assignedStep(stage.plan, stage.index, app) : -1
  }))
  const available = rows.filter((row) => !row.required && row.assigned < 0)
  const count = available.filter((row) => row.selected).length
  const all = count === available.length
  const added = targets.filter((target) => !recordedApp(catalog, target))
  const remove = (target: PublishTarget): void => onChange(targets.filter((a) => a !== target))
  const toggleAll = (): void => {
    // Keep the order and the overrides of previously selected apps. Never drop a
    // stale or protected target without an explicit decision to remove it.
    if (all) onChange(targets.filter((a) => !available.some((row) => row.selected === a)))
    else
      onChange([
        ...targets,
        ...available
          .filter((row) => !row.selected)
          .map(({ app: { workspaceId, itemId } }) => ({ workspaceId, itemId }))
      ])
  }
  const now = Date.now()
  return (
    <div
      className={stage ? 'pipe-destinations' : 'pipe-destinations is-compact'}
      role="group"
      aria-label={t('destinations')}
    >
      <div className="pipe-head">
        <h3>{t('destinations')}</h3>
        {available.length > 1 && (
          <label className="pipe-check">
            <input
              type="checkbox"
              checked={all}
              ref={(node) => {
                if (node) node.indeterminate = count > 0 && !all
              }}
              disabled={disabled}
              onChange={toggleAll}
            />
            {t('selectAll', { total: available.length })}
          </label>
        )}
      </div>
      {!rows.length && !added.length && <p className="pipe-empty-hint">{t('empty')}</p>}
      <div className="pipe-apps">
        {added.map((target) => {
          const { firstPublish: first, workspaceId } = target
          const blocked =
            route(catalog, saved, target) ||
            catalog.targets.some(
              (app) => app.workspaceId.toLowerCase() === workspaceId.toLowerCase()
            )
          return (
            <div key={appKey(target)} className="pipe-choice is-picked">
              <label className="pipe-check">
                <input
                  type="checkbox"
                  checked
                  disabled={disabled}
                  onChange={() => remove(target)}
                />
                <span className="pipe-choice-name">
                  <b>{first?.workspace ?? workspaceId}</b>
                  {!first || blocked ? (
                    <small className="pipe-attention">{t('errors.target')}</small>
                  ) : (
                    <small className={first.createId ? 'pipe-accent' : 'pipe-attention'}>
                      {t(first.createId ? 'space.createNamed' : 'space.replaceNamed', {
                        name: first.name
                      })}
                    </small>
                  )}
                </span>
              </label>
              {stage && first && !blocked && (
                <DestinationSettings
                  target={target}
                  catalog={catalog}
                  update={(next) => onChange(targets.map((x) => (x === target ? next : x)))}
                />
              )}
            </div>
          )
        })}
        {rows.map(({ app, selected, required, assigned }) => {
          const { workspaceId, itemId, name, workspace, changes, deployedAt } = app
          const label = name === workspace ? name : `${name} · ${workspace}`
          return (
            <div className={`pipe-choice${selected ? ' is-picked' : ''}`} key={appKey(app)}>
              {required && !selected ? (
                <button
                  className="pipe-locked"
                  disabled={disabled}
                  onClick={() => onOpen(required)}
                  title={label}
                >
                  <Codicon name="lock" />
                  <span>
                    {name}
                    <small>{t('via', { name: required.plan.name })}</small>
                  </span>
                  <Codicon name="arrow-right" />
                </button>
              ) : (
                <label className="pipe-check" title={label}>
                  <input
                    type="checkbox"
                    aria-label={label}
                    checked={!!selected}
                    disabled={disabled || (!selected && assigned >= 0)}
                    onChange={() =>
                      selected ? remove(selected) : onChange([...targets, { workspaceId, itemId }])
                    }
                  />
                  <span className="pipe-choice-name">
                    <b>{name}</b>
                    {app.active && <span className="pipe-accent">{t('active')}</span>}
                    {name !== workspace && <small>{workspace}</small>}
                  </span>
                  {assigned >= 0 ? (
                    <small>{t('step', { number: assigned + 1 })}</small>
                  ) : (
                    stage && (
                      <small
                        className="pipe-changes"
                        title={deployedAt ? new Date(deployedAt).toLocaleString() : undefined}
                      >
                        {changes == null ? '—' : t('changes', { count: changes })}
                        {deployedAt && <small>{timeAgo(deployedAt, now)}</small>}
                      </small>
                    )
                  )}
                </label>
              )}
              {selected && stage && (
                <DestinationSettings
                  target={selected}
                  catalog={catalog}
                  update={(next) => onChange(targets.map((x) => (x === selected ? next : x)))}
                />
              )}
            </div>
          )
        })}
      </div>
      {choose && (
        <button
          className="btn btn--sm pipe-find-workspace"
          disabled={disabled}
          onClick={() =>
            choose({ targets, stage, add: (target) => onChange([...targets, target]) })
          }
        >
          <Codicon name="add" />
          {t('space.choose')}
        </button>
      )}
    </div>
  )
}

function DestinationSettings({
  target,
  catalog,
  update
}: {
  target: PublishTarget
  catalog: PipelineCatalog
  update: (next: PublishTarget) => void
}): JSX.Element | null {
  const { t } = useTranslation('pipelines')
  const parameters = [...new Set([...catalog.parameters, ...Object.keys(target.parameters ?? {})])]
  const connectors = [...new Set([...catalog.connectors, ...Object.keys(target.connections ?? {})])]
  if (!parameters.length && !connectors.length) return null
  const connect = (name: string, next?: PublishApp): void => {
    const connections = { ...target.connections }
    if (next) connections[name] = next
    else delete connections[name]
    update({ ...target, connections })
  }
  return (
    <details className="pipe-settings">
      <summary>{t('settings')}</summary>
      {parameters.length > 0 && (
        <>
          <b>{t('parameters')}</b>
          <p>{t('defaults')}</p>
          {parameters.map((key) => (
            <label key={key}>
              {key}
              <input
                value={target.parameters?.[key] ?? ''}
                onChange={(e) => {
                  const values = { ...target.parameters }
                  if (e.target.value) values[key] = e.target.value
                  else delete values[key]
                  update({ ...target, parameters: values })
                }}
              />
            </label>
          ))}
        </>
      )}
      {connectors.length > 0 && <b>{t('connections')}</b>}
      {connectors.map((name) => {
        const binding = target.connections?.[name]
        return (
          <div key={name}>
            <label className="pipe-check">
              <input
                type="checkbox"
                checked={Boolean(binding)}
                onChange={(e) =>
                  connect(name, e.target.checked ? { workspaceId: '', itemId: '' } : undefined)
                }
              />
              {name}
            </label>
            {binding && (
              <>
                <label>
                  {t('workspaceId')}
                  <input
                    value={binding.workspaceId}
                    onChange={(e) =>
                      connect(name, { ...binding, workspaceId: e.target.value.trim() })
                    }
                  />
                </label>
                <label>
                  {t('item')}
                  <input
                    value={binding.itemId}
                    onChange={(e) => connect(name, { ...binding, itemId: e.target.value.trim() })}
                  />
                </label>
              </>
            )}
          </div>
        )
      })}
    </details>
  )
}

function WorkflowFields({
  step,
  catalog,
  plan,
  saved,
  index,
  update
}: {
  step: Extract<PipelineStep, { kind: 'workflow' }>
  catalog: PipelineCatalog
  plan: PublishPipeline
  saved: SavedPipeline[]
  index: number
  update: (step: PipelineStep) => void
}): JSX.Element {
  const { t } = useTranslation('pipelines')
  const azure = step.provider === 'azure'
  const filesId = useId()
  const [values, setValues] = useState(() =>
    Object.entries(step.inputs ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .join('\n')
  )
  return (
    <>
      <label>
        {t('provider')}
        <select
          value={step.provider}
          onChange={(e) => {
            setValues('')
            update({
              name: step.name,
              kind: 'workflow',
              mode: step.mode,
              provider: e.target.value === 'azure' ? 'azure' : 'github',
              workflow: ''
            })
          }}
        >
          <option value="github">GitHub Actions</option>
          <option value="azure">Azure DevOps</option>
        </select>
      </label>
      {azure && (
        <>
          <label>
            {t('org')}
            <input
              value={step.organization ?? ''}
              onChange={(e) => update({ ...step, organization: e.target.value })}
            />
          </label>
          <label>
            {t('project')}
            <input
              value={step.project ?? ''}
              onChange={(e) => update({ ...step, project: e.target.value })}
            />
          </label>
        </>
      )}
      <label>
        {azure ? t('pipelineId') : t('workflow')}
        <input
          value={step.workflow}
          placeholder={azure ? '42' : 'release.yml'}
          list={azure ? undefined : filesId}
          onChange={(e) => update({ ...step, workflow: e.target.value })}
        />
        {!azure && (
          <datalist id={filesId}>
            {catalog.workflows.map((file) => (
              <option key={file} value={file} />
            ))}
          </datalist>
        )}
      </label>
      <label>
        {t('mode')}
        <select
          value={step.mode}
          onChange={(e) => {
            setValues('')
            update({
              ...step,
              mode: e.target.value === 'follow' ? 'follow' : 'start',
              inputs: undefined,
              destination: undefined
            })
          }}
        >
          <option value="start">{t('dispatch')}</option>
          <option value="follow">{t('follow')}</option>
        </select>
      </label>
      {step.mode === 'start' && (
        <label>
          {t('inputs')}
          <textarea
            rows={3}
            value={values}
            onChange={(e) => {
              setValues(e.target.value)
              const entries = e.target.value
                .split('\n')
                .filter((line) => line.trim())
                .map((line) => {
                  const [key, ...value] = line.split('=')
                  return [key.trim(), value.join('=').trim()]
                })
              update({ ...step, inputs: Object.fromEntries(entries) })
            }}
          />
          <span>{t('inputHelp')}</span>
        </label>
      )}
      {!azure && (
        <label>
          {t('environment')}
          <input
            value={step.environment ?? ''}
            onChange={(e) => update({ ...step, environment: e.target.value })}
          />
        </label>
      )}
      {!azure && step.mode === 'follow' && (
        <label>
          {t('bind')}
          <select
            value={step.destination ? appKey(step.destination) : ''}
            onChange={(e) => {
              const app = catalog.targets.find((a) => appKey(a) === e.target.value)
              update({
                ...step,
                destination: app ? { workspaceId: app.workspaceId, itemId: app.itemId } : undefined
              })
            }}
          >
            <option value="">{t('noBinding')}</option>
            {catalog.targets.map((a) => {
              const rule = route(catalog, saved, a)
              const used = assignedStep(plan, index, a)
              return (
                <option
                  key={a.workspaceId}
                  value={appKey(a)}
                  disabled={used >= 0 || (!!rule && rule.plan.id !== plan.id)}
                >
                  {a.name} · {a.workspace}
                  {used >= 0 && ` · ${t('step', { number: used + 1 })}`}
                </option>
              )
            })}
            {step.destination && !catalog.targets.some((a) => sameApp(step.destination!, a)) && (
              <option value={appKey(step.destination)}>{step.destination.workspaceId}</option>
            )}
          </select>
          {step.destination && <span>{t('protect')}</span>}
        </label>
      )}
      <p>{t('remoteNote')}</p>
    </>
  )
}

function Fields({
  step,
  catalog,
  saved,
  plan,
  index,
  onOpen,
  update
}: {
  step: PipelineStep
  catalog: PipelineCatalog
  saved: SavedPipeline[]
  plan: PublishPipeline
  index: number
  onOpen: (entry: SavedPipeline) => void
  update: (step: PipelineStep) => void
}): JSX.Element {
  const { t } = useTranslation('pipelines')
  const filesId = useId()
  switch (step.kind) {
    case 'publish':
      return (
        <>
          <Destinations
            {...{ catalog, saved, onOpen }}
            targets={step.targets}
            stage={{ plan, index }}
            onChange={(targets) => update({ ...step, targets })}
          />
          {step.targets.length > 1 && (
            <label className="pipe-check">
              <input
                type="checkbox"
                checked={step.finishStep}
                onChange={(e) => update({ ...step, finishStep: e.target.checked })}
              />
              {t('finish')}
            </label>
          )}
        </>
      )
    case 'script':
      return (
        <>
          <label>
            {t('script')}
            <select
              value={step.script}
              onChange={(e) => update({ ...step, script: e.target.value })}
            >
              {!catalog.scripts.includes(step.script) && (
                <option value={step.script}>{step.script || t('errors.scriptMissing')}</option>
              )}
              {catalog.scripts.map((script) => (
                <option key={script}>{script}</option>
              ))}
            </select>
          </label>
          <p>{t('sourceNote')}</p>
        </>
      )
    case 'pause':
      return (
        <label>
          {t('pause')}
          <input
            value={step.message}
            onChange={(e) => update({ ...step, message: e.target.value })}
          />
        </label>
      )
    case 'review':
      return (
        <>
          <p>
            {catalog.repo ?? t('errors.github')} · {catalog.branch}
          </p>
          <label>
            {t('base')}
            <input value={step.base} onChange={(e) => update({ ...step, base: e.target.value })} />
          </label>
          <label>
            {t('check')}
            <input
              placeholder="preview.yml"
              list={filesId}
              value={step.check}
              onChange={(e) => update({ ...step, check: e.target.value })}
            />
            <datalist id={filesId}>
              {catalog.workflows.map((file) => (
                <option key={file} value={file} />
              ))}
            </datalist>
          </label>
          <label className="pipe-check">
            <input
              type="checkbox"
              checked={step.requireApproval}
              onChange={(e) => update({ ...step, requireApproval: e.target.checked })}
            />
            {t('approval')}
          </label>
          <p>{t('merge')}</p>
        </>
      )
    case 'workflow':
      return <WorkflowFields {...{ step, catalog, plan, saved, index, update }} />
  }
}

interface EditorProps {
  catalog: PipelineCatalog
  data: PipelineIndex
  draft: SavedPipeline
  disabled: boolean
  dirty: boolean
  busy: boolean
  onSelect: (id: string | null) => void
  onOpen: (entry: SavedPipeline) => void
  onEdit: (next: SavedPipeline) => void
  onSave: () => void
  onDelete: () => void
  onReview: (plan: PublishPipeline) => void
}

export function Editor({
  catalog,
  data,
  draft,
  disabled,
  dirty,
  busy,
  onSelect,
  onOpen,
  onEdit,
  onSave,
  onDelete,
  onReview
}: EditorProps): JSX.Element {
  const { t } = useTranslation('pipelines')
  const { plan, scope } = draft
  const nameField = useRef<HTMLInputElement>(null)
  const [selected, select] = useState(() => {
    const first = plan.steps.findIndex((step) => step.kind === 'publish')
    return first < 0 ? plan.steps.length - 1 : first
  })
  const step = plan.steps[selected]
  const existing = data.saved.some((e) => e.plan.id === plan.id)
  const error = invalidPlan(plan, catalog, data.saved)
  const change = (steps: PipelineStep[]): void => {
    const name =
      !existing && plan.name === draftName(plan.steps, catalog)
        ? draftName(steps, catalog)
        : plan.name
    onEdit({ ...draft, plan: { ...plan, name, steps } })
  }
  const update = (next: PipelineStep): void =>
    change(plan.steps.map((s, i) => (i === selected ? next : s)))
  const move = (by: number): void => {
    const steps = [...plan.steps]
    steps.splice(selected, 1)
    if (by) steps.splice(selected + by, 0, step)
    change(steps)
    select(Math.min(selected + by, steps.length - 1))
  }
  const options = data.bridge
    ? (['pause'] as const)
    : kinds.filter((kind) => catalog.providers || !isRemote({ kind }))
  return (
    <div className="pipe-builder" inert={busy}>
      <div className="pipe-head">
        <div className="pipe-title">
          <input
            ref={nameField}
            className="pipe-name"
            aria-label={t('name')}
            placeholder={t('name')}
            value={plan.name}
            title={plan.name}
            maxLength={80}
            onChange={(e) => onEdit({ ...draft, plan: { ...plan, name: e.target.value } })}
          />
          <button
            className="icon-btn"
            aria-label={t('actions.rename')}
            title={t('actions.rename')}
            onClick={() => {
              nameField.current?.focus()
              nameField.current?.select()
            }}
          >
            <Codicon name="edit" />
          </button>
        </div>
        <button
          className="btn"
          disabled={disabled || !!error || (existing && !dirty)}
          onClick={onSave}
        >
          {t('actions.save')}
        </button>
        <button
          className="btn btn--primary"
          disabled={disabled || !!error}
          onClick={() => onReview(plan)}
        >
          {t('review')}
          <Codicon name="arrow-right" />
        </button>
      </div>
      <div className="pipe-scope">
        {!existing ? (
          <>
            <label>
              {t('saveTo')}
              <select
                value={scope}
                onChange={(e) =>
                  onEdit({ ...draft, scope: e.target.value === 'shared' ? 'shared' : 'private' })
                }
              >
                <option value="private">{t('private')}</option>
                <option value="shared">{t('shared')}</option>
              </select>
            </label>
            <span>{t('runOnce')}</span>
          </>
        ) : (
          <>
            <span>{t(scope)}</span>
            {!data.bridge && (
              <label className="pipe-check" title={t('publishHint')}>
                <input
                  type="checkbox"
                  checked={data.selectedId === plan.id}
                  disabled={disabled || dirty}
                  onChange={(e) => onSelect(e.target.checked ? plan.id : null)}
                />
                {t('useForPublish')}
              </label>
            )}
            <button
              className="btn btn--sm btn--ghost"
              onClick={() =>
                onEdit({
                  ...draft,
                  plan: { ...plan, id: crypto.randomUUID(), name: `${plan.name} (2)` }
                })
              }
            >
              {t('copy')}
            </button>
            <button className="btn btn--sm btn--ghost" disabled={disabled} onClick={onDelete}>
              {t('actions.delete')}
            </button>
          </>
        )}
      </div>
      {scope === 'shared' && <p>{t('shareHelp')}</p>}
      {data.bridge && <p>{t('bridgeNote')}</p>}
      <div className="pipe-editor">
        <section>
          <h3>{t('steps')}</h3>
          {!plan.steps.length && <p>{t('guide.order')}</p>}
          {plan.steps.map((s, i) => (
            <div className="pipe-step" key={i}>
              <span>{i + 1}</span>
              <button aria-pressed={i === selected} onClick={() => select(i)}>
                <Codicon name={symbols[s.kind]} />
                <span>
                  <b>{s.name || t(`kinds.${s.kind}`)}</b>
                  {(s.kind !== 'publish' || !s.targets.length) &&
                    !(s.kind === 'pause' && s.message === s.name) && (
                      <small>{describeStep(s, catalog)}</small>
                    )}
                  {destinations(s).length > 0 && (
                    <span className="pipe-stops">
                      {destinations(s).map((app) => (
                        <span key={app.workspaceId}>
                          <Codicon name={s.kind === 'workflow' ? 'lock' : 'location'} />
                          {appName(catalog, app)}
                        </span>
                      ))}
                    </span>
                  )}
                </span>
              </button>
            </div>
          ))}
          <button className="pipe-add" onClick={() => select(-1)}>
            <Codicon name="add" />
            {t('addStep')}
          </button>
          {error && !!plan.steps.length && !(step?.kind === 'publish' && !step.targets.length) && (
            <p role="alert" className="pipe-attention">
              {error}
            </p>
          )}
        </section>
        <div className="pipe-fields" key={`${selected}-${step?.kind}`}>
          {!step ? (
            <>
              <h3>{t('addStep')}</h3>
              {options.map((kind) => (
                <button
                  key={kind}
                  className="pipe-kind pipe-action"
                  aria-label={t(`kinds.${kind}`)}
                  onClick={() => {
                    change([...plan.steps, stepOf(kind, catalog)])
                    select(plan.steps.length)
                  }}
                >
                  <Codicon name={symbols[kind]} />
                  <span>
                    <b>{t(`kinds.${kind}`)}</b>
                    <small>{t(`hints.${kind}`)}</small>
                  </span>
                </button>
              ))}
            </>
          ) : (
            <>
              <div className="pipe-head">
                <h3>{t(`kinds.${step.kind}`)}</h3>
                <button
                  className="icon-btn"
                  disabled={!selected}
                  aria-label={t('up')}
                  title={t('up')}
                  onClick={() => move(-1)}
                >
                  <Codicon name="arrow-up" />
                </button>
                <button
                  className="icon-btn"
                  disabled={selected === plan.steps.length - 1}
                  aria-label={t('down')}
                  title={t('down')}
                  onClick={() => move(1)}
                >
                  <Codicon name="arrow-down" />
                </button>
                <button
                  className="icon-btn"
                  aria-label={t('removeStep')}
                  title={t('removeStep')}
                  onClick={() => move(0)}
                >
                  <Codicon name="trash" />
                </button>
              </div>
              <label>
                {t('stepName')}
                <input
                  maxLength={80}
                  value={step.name}
                  onChange={(e) => update({ ...step, name: e.target.value })}
                />
              </label>
              <Fields
                {...{ step, catalog, plan, onOpen, update }}
                index={selected}
                saved={data.saved}
              />
            </>
          )}
        </div>
      </div>
    </div>
  )
}
