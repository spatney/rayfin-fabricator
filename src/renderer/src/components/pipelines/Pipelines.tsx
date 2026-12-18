import { useCallback, useEffect, useId, useRef, useState, type JSX } from 'react'
import { createPortal } from 'react-dom'
import type { StudioProject } from '@shared/ipc'
import type {
  PipelineActivity,
  PipelineCatalog,
  PipelineIndex,
  PipelineRun,
  PublishPipeline,
  SavedPipeline
} from '@shared/pipelines'
import { formatLocale, useTranslation } from '../../i18n'
import { useModalFocus } from '../../modalFocus'
import { useSuppressPreview } from '../../overlay'
import { useToast } from '../../toast'
import { Codicon } from '../icons'
import ConfirmModal from '../ConfirmModal'
import { CreatePipeline } from './CreatePipeline'
import { Editor } from './Editor'
import { RunDialog, type RunIntent } from './RunDialog'
import { RunStatus } from './RunViews'
import {
  ChooseWorkspace,
  WorkspacePicker,
  type AddDestination,
  type WorkspaceOptions
} from './WorkspacePicker'
import { failure, pipelineSummary, recordedApp, unfinished, withReview } from './model'
import { displayStatus, resolve, runProgress } from './progress'
import './pipelines.css'

type EditorView = 'new' | 'history' | 'team' | { id: string }
type View = EditorView | RunIntent
interface Open {
  projectId: string
  view: View
}

export interface PipelineControl {
  data?: PipelineIndex
  error?: string
  open: (view: View) => void
  refresh: () => Promise<PipelineIndex | undefined>
  track: (run: PipelineRun) => void
  select: (id: string | null) => Promise<void>
  selecting: boolean
  publish?: { label: string; title: string; running?: boolean; run: () => void }
  run?: PipelineRun
  activity?: PipelineActivity
}

/** Poll only the running attempt, not every plan and historical log. A revision
 * change (or a run in another Fabricator process) falls back to the saved index. */
function useActivity(
  projectId: string | undefined,
  run: PipelineRun | undefined,
  refresh: PipelineControl['refresh']
) {
  const [live, setLive] = useState<{ key: string; activity?: PipelineActivity; error?: string }>()
  const id = run?.id
  const revision = run?.updatedAt
  const status = run?.status
  const key = `${projectId}:${id}:${revision}`
  useEffect(() => {
    if (!projectId || !id || !revision || (status !== 'running' && status !== 'waiting')) {
      setLive(undefined)
      return
    }
    let current = true
    let timer: number
    const poll = async (): Promise<void> => {
      let delay = status === 'waiting' ? 1500 : 450
      try {
        const activity = await window.api.pipelines.activity(projectId, id, revision)
        if (!current) return
        if (activity) {
          setLive((previous) => {
            const old = previous?.key === key ? previous.activity : undefined
            return old &&
              old.index === activity.index &&
              old.phase === activity.phase &&
              old.log === activity.log &&
              old.rayfin === activity.rayfin &&
              old.stopping === activity.stopping
              ? previous
              : { key, activity }
          })
        } else {
          setLive(undefined)
          delay = 1800
          await refresh()
        }
      } catch (reason) {
        if (!current) return
        setLive({ key, error: failure(reason) })
        delay = 1800
        await refresh()
      }
      if (current) timer = window.setTimeout(poll, delay)
    }
    void poll()
    return () => {
      current = false
      window.clearTimeout(timer)
    }
  }, [id, projectId, revision, status, key, refresh])
  return live?.key === key ? live : undefined
}

/** Keep watching a running project even with the dialog closed. No subscriptions, file
 * reads or menu entries for projects with the experiment turned off. */
export function usePipelines(
  project: StudioProject | null,
  onChanged: (id: string) => void,
  options: WorkspaceOptions = {}
): {
  control?: PipelineControl
  dialog: JSX.Element | null
} {
  const { t } = useTranslation('pipelines')
  const toast = useToast()
  const [result, setResult] = useState<{ id: string; data?: PipelineIndex; error?: string }>()
  const [opened, setOpened] = useState<Open>()
  const [selecting, setSelecting] = useState<string>()
  const id = project?.id
  const currentProject = useRef(id)
  currentProject.current = id
  const data = result?.id === id ? result?.data : undefined
  const last = data?.runs[0]
  const serial = useRef(0)
  const prev = useRef<{ id: string; run?: PipelineRun } | undefined>(undefined)
  const change = useRef(onChanged)
  change.current = onChanged
  const refresh = useCallback(async (): Promise<PipelineIndex | undefined> => {
    if (!id) return
    const current = ++serial.current
    try {
      const next = await window.api.pipelines.index(id)
      if (current !== serial.current) return next
      const before = prev.current
      const after = next.runs[0]
      prev.current = { id, run: after }
      setResult({ id, data: next })
      if (
        after &&
        before?.id === id &&
        after.tasks.some(
          (task, i) =>
            task.status === 'succeeded' &&
            (before.run?.id !== after.id || before.run.tasks[i]?.status !== 'succeeded')
        )
      )
        change.current(id)
      return next
    } catch (reason) {
      if (current === serial.current)
        setResult((last) => ({
          id,
          error: failure(reason),
          data: last?.id === id ? last.data : undefined
        }))
    }
  }, [id])
  useEffect(() => {
    setOpened((current) => (current?.projectId === id ? current : undefined))
    if (!id) {
      setResult(undefined)
      prev.current = undefined
    }
    void refresh()
    return () => {
      serial.current++
    }
  }, [id, project?.workspace, refresh])
  const live = useActivity(id, last, refresh)
  const observed = useRef<PipelineRun | undefined>(undefined)
  useEffect(() => {
    const before = observed.current
    observed.current = last
    if (!last || before?.id !== last.id || opened?.projectId === id) return
    if (before.status !== 'running' && before.status !== 'waiting') return
    if (last.status === 'running') return
    if (last.status === 'waiting') {
      const merge = last.tasks.findIndex(
        (task) => task.status === 'waiting' && task.phase === 'merge'
      )
      if (merge >= 0 && before.tasks[merge]?.phase !== 'merge')
        toast.info(t('live.merge'), { title: last.plan.name, record: false })
      return
    }
    const kind =
      last.status === 'succeeded'
        ? 'success'
        : last.status === 'paused' || last.status === 'stopped'
          ? 'info'
          : 'error'
    toast.show(kind, t(`status.${last.status}`), { title: last.plan.name, record: false })
  }, [last, id, opened, t, toast])
  if (!project || !id) return { dialog: null }
  const open = (view: View): void => setOpened({ projectId: id, view })
  const track = (run: PipelineRun): void => {
    if (currentProject.current !== id) return
    serial.current++
    setResult((last) => {
      if (last?.id !== id || !last.data) return last
      const runs = [run, ...last.data.runs.filter((r) => r.id !== run.id)]
      return { id, data: { ...last.data, runs } }
    })
    void refresh()
  }
  const select = async (planId: string | null): Promise<void> => {
    if (!data || selecting === id) throw new Error(t('errors.busy'))
    setSelecting(id)
    serial.current++
    try {
      const next = await window.api.pipelines.select(id, planId, data.revision)
      // A refresh started while the choice was being saved may still have the old ID.
      if (currentProject.current === id) {
        serial.current++
        setResult({ id, data: next })
      }
    } catch (reason) {
      if (currentProject.current === id) refresh()
      throw reason
    } finally {
      setSelecting((active) => (active === id ? undefined : active))
    }
  }
  const run = unfinished(last) ? last : undefined
  const error = data?.error
    ? failure(data.error)
    : result?.id === id
      ? (result.error ?? live?.error)
      : undefined
  const selectedId = data?.selectedId ?? data?.activeRoute
  const selected = data?.saved.find((entry) => entry.plan.id === selectedId)
  let publish: PipelineControl['publish']
  if (run) {
    const progress = runProgress(run, live?.activity)
    const active = run.status === 'running' || run.status === 'waiting'
    const label =
      active && progress.current
        ? `${progress.current.step + 1}/${run.plan.steps.length} · ${progress.label}`
        : t(`status.${run.status}`)
    const title = [run.plan.name, progress.position, progress.subject, progress.label]
      .filter(Boolean)
      .join(' · ')
    publish = {
      label,
      title,
      running: displayStatus(run.status, progress.phase) === 'running',
      run: () => open({ run })
    }
  } else if (!project.team && (error || (selectedId && !selected))) {
    publish = {
      label: t('title'),
      title: error || t('missing'),
      run: () => open({ publish: selectedId })
    }
  } else if (!project.team && selected) {
    publish = {
      label: data?.selectedId ? t('publishVia', { name: selected.plan.name }) : t('bridge'),
      title: t('reviewVia', { name: selected.plan.name }),
      run: () => open({ publish: selected.plan.id })
    }
  }
  const control: PipelineControl = {
    data,
    error,
    run,
    activity: live?.activity,
    open,
    publish,
    refresh,
    track,
    select,
    selecting: selecting === id || (!data && !error)
  }
  if (opened?.projectId !== id) return { control, dialog: null }
  const { view } = opened
  const props = { project, control, onClose: () => setOpened(undefined) }
  const surface =
    view === 'bridge' || (typeof view === 'object' && !('id' in view)) ? (
      <RunDialog key={id} {...props} intent={view} />
    ) : (
      <PipelineManager key={id} {...props} view={view} options={options} />
    )
  return { control, dialog: createPortal(surface, document.body) }
}

function PipelineManager({
  project,
  control,
  view,
  options,
  onClose
}: {
  project: StudioProject
  control: PipelineControl
  view: EditorView
  options: WorkspaceOptions
  onClose: () => void
}): JSX.Element {
  useSuppressPreview()
  const dialog = useModalFocus()
  const titleId = useId()
  const { t } = useTranslation('pipelines')
  const { data, run, refresh } = control
  const id = project.id
  const [page, show] = useState<'create' | 'edit' | 'history'>(
    view === 'new' ? 'create' : view === 'history' ? 'history' : 'edit'
  )
  const [draft, setDraft] = useState<SavedPipeline>()
  const [dirty, setDirty] = useState(false)
  const [version, setVersion] = useState('')
  const [catalog, setCatalog] = useState<PipelineCatalog>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [focus, setFocus] = useState<RunIntent>()
  const [picking, setPicking] = useState<AddDestination>()
  const initialized = useRef(false)
  const request = useCallback(async (work: () => Promise<void>): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      await work()
    } catch (reason) {
      setError(failure(reason))
    } finally {
      setBusy(false)
    }
  }, [])
  const reload = useCallback(
    () =>
      void request(async () => {
        refresh()
        setCatalog(await window.api.pipelines.catalog(id))
      }),
    [id, request, refresh]
  )
  useEffect(reload, [reload])
  useEffect(() => {
    if (!data || initialized.current || view === 'new' || view === 'history') return
    initialized.current = true
    const entry =
      view === 'team'
        ? data.bridge && { scope: 'private' as const, plan: withReview(data.bridge) }
        : data.saved.find((p) => p.plan.id === view.id)
    if (!entry) {
      setError(t('missing'))
      show('history')
      return
    }
    setDraft(entry)
    setVersion(data.revision)
  }, [data, view, t])
  const [confirmation, setConfirmation] = useState<{ message: string; accept: () => void }>()
  function discard(accept: () => void): void {
    if (dirty) setConfirmation({ message: t('discard'), accept })
    else accept()
  }
  function close(): void {
    discard(onClose)
  }
  function edit(next: SavedPipeline, unsaved = false): void {
    discard(() => {
      setVersion(data?.revision ?? '')
      setDirty(unsaved)
      setDraft(next)
      setError('')
      show('edit')
    })
  }
  const disabled = busy || control.selecting || !!run || !!control.error
  const missing =
    data?.selectedId && !data.error && !data.saved.some(({ plan }) => plan.id === data.selectedId)
  const summary = (plan: PublishPipeline): string =>
    pipelineSummary(plan, (app) => catalog && recordedApp(catalog, app)?.name)
  return (
    <>
      {focus && (
        <RunDialog
          project={project}
          control={control}
          intent={focus}
          onClose={close}
          onBack={(ran) => {
            setFocus(undefined)
            if (ran) reload()
          }}
          returnTo={page === 'history' ? 'history' : 'editor'}
          onStarted={() => {
            if (draft && !data?.saved.some((p) => p.plan.id === draft.plan.id)) setDirty(false)
          }}
        />
      )}
      {picking && catalog && data && (
        <WorkspacePicker
          {...options}
          projectId={id}
          request={picking}
          catalog={catalog}
          saved={data.saved}
          close={() => setPicking(undefined)}
        />
      )}
      <div
        className="modal-backdrop pipe-manager"
        hidden={!!focus}
        inert={!!picking || !!focus}
        onClick={(e) => {
          if (e.target === e.currentTarget) close()
        }}
      >
        {confirmation &&
          createPortal(
            <ConfirmModal
              title={t('title')}
              message={confirmation.message}
              danger
              onCancel={() => setConfirmation(undefined)}
              onConfirm={() => {
                setConfirmation(undefined)
                confirmation.accept()
              }}
            />,
            document.body
          )}
        <div
          inert={!!confirmation}
          className="modal pipe-modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          ref={dialog}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            if (
              e.key === 'Escape' &&
              e.target instanceof Node &&
              e.currentTarget.contains(e.target)
            ) {
              e.stopPropagation()
              close()
            }
          }}
        >
          <div className="modal-header">
            <h2 id={titleId}>
              {t('title')} · {project.name}
            </h2>
            <button
              className="icon-btn"
              disabled={busy}
              title={t('actions.refresh')}
              aria-label={t('actions.refresh')}
              onClick={reload}
            >
              <Codicon name="refresh" />
            </button>
            <button className="icon-btn" aria-label={t('actions.close')} onClick={close}>
              <Codicon name="close" />
            </button>
          </div>
          <div className="pipe-body">
            <nav aria-label={t('title')} inert={busy}>
              {!project.team && (
                <button
                  className="pipe-accent"
                  aria-current={page === 'create'}
                  onClick={() =>
                    discard(() => {
                      setDraft(undefined)
                      setDirty(false)
                      setError('')
                      show('create')
                    })
                  }
                >
                  <Codicon name="add" />
                  {t('new')}
                </button>
              )}
              {draft &&
                !data?.saved.some(({ plan }) => plan.id === draft.plan.id) &&
                (!data?.bridge || dirty) && (
                  <button aria-current={page === 'edit'} onClick={() => show('edit')}>
                    <Codicon name="edit" />
                    <span>
                      {draft.plan.name || t('new')}
                      <small>{t('draft')}</small>
                    </span>
                  </button>
                )}
              {(!!data?.saved.length || data?.bridge) && <h3>{t('saved')}</h3>}
              {data?.bridge && (
                <button
                  onClick={() =>
                    data.bridge && edit({ scope: 'private', plan: withReview(data.bridge) })
                  }
                >
                  <Codicon name="git-pull-request" />
                  {t('bridge')}
                </button>
              )}
              {data?.saved.map((p) => {
                const current = draft?.plan.id === p.plan.id
                const plan = current && dirty ? draft.plan : p.plan
                const detail = summary(plan)
                return (
                  <button
                    key={plan.id}
                    aria-current={current && page === 'edit'}
                    onClick={() => (current && dirty ? show('edit') : edit(p))}
                    title={`${plan.name} · ${detail}`}
                  >
                    <Codicon
                      name={
                        data.selectedId === plan.id
                          ? 'check'
                          : p.scope === 'shared'
                            ? 'repo'
                            : 'list-ordered'
                      }
                    />
                    <span>
                      {plan.name}
                      {current && dirty && ' *'}
                      <small>{detail}</small>
                    </span>
                  </button>
                )
              })}
              <button
                className="pipe-history"
                aria-current={page === 'history'}
                onClick={() => {
                  setError('')
                  show('history')
                }}
              >
                <Codicon name="history" />
                {t('history')}
              </button>
            </nav>
            <ChooseWorkspace.Provider value={project.team ? null : setPicking}>
              <section className="pipe-pane" key={page}>
                {busy && (
                  <p role="status">
                    <Codicon name="loading" className="codicon-modifier-spin" />{' '}
                    {t('status.working')}
                  </p>
                )}
                {(error || control.error) && (
                  <p role="alert" className="pipe-attention">
                    {error || control.error}
                  </p>
                )}
                {missing && (
                  <p role="alert" className="pipe-attention">
                    {t('missing')}{' '}
                    <button
                      className="link-btn"
                      disabled={busy || !!run}
                      onClick={() => void request(() => control.select(null))}
                    >
                      {t('useActive')}
                    </button>
                  </p>
                )}
                {run && page !== 'history' && (
                  <button
                    className="btn pipe-banner"
                    title={control.publish?.title}
                    onClick={() => setFocus({ run })}
                  >
                    {run.plan.name} · {control.publish?.label} <Codicon name="arrow-right" />
                  </button>
                )}
                {data && catalog && page === 'create' && !project.team && (
                  <CreatePipeline
                    projectId={id}
                    catalog={catalog}
                    saved={data.saved}
                    disabled={busy || !!control.error}
                    onOpen={edit}
                    onUse={(plan) => edit({ scope: 'private', plan }, plan.steps.length > 0)}
                  />
                )}
                {data && catalog && page === 'edit' && draft && (
                  <Editor
                    key={draft.plan.id}
                    {...{ draft, catalog, data, disabled, dirty }}
                    busy={busy}
                    onSelect={(planId) => void request(() => control.select(planId))}
                    onOpen={edit}
                    onEdit={(next) => {
                      setDirty(true)
                      setDraft(next)
                    }}
                    onReview={() => setFocus({ draft })}
                    onSave={() =>
                      void request(async () => {
                        const next = await window.api.pipelines.save(id, draft, version)
                        setVersion(next.revision)
                        setDirty(false)
                        refresh()
                      })
                    }
                    onDelete={() =>
                      setConfirmation({
                        message: [
                          t('delete', { name: draft.plan.name }),
                          data.selectedId === draft.plan.id && t('deleteSelected')
                        ]
                          .filter(Boolean)
                          .join(' '),
                        accept: () =>
                          void request(async () => {
                            await window.api.pipelines.remove(id, draft.plan.id, version)
                            setDraft(undefined)
                            setDirty(false)
                            show(project.team ? 'history' : 'create')
                            refresh()
                          })
                      })
                    }
                  />
                )}
                {data && page === 'history' && (
                  <>
                    <h2>{t('history')}</h2>
                    {!data.runs.length && <p className="pipe-empty">{t('noRuns')}</p>}
                    {data.runs.map((r) => {
                      const progress = runProgress(
                        r,
                        r.id === run?.id ? control.activity : undefined
                      )
                      const detail = progress.current
                        ? [progress.position, progress.subject, progress.label].join(' · ')
                        : pipelineSummary(
                            r.plan,
                            (target) =>
                              resolve(target, r.destinations)?.workspace ??
                              (catalog && recordedApp(catalog, target)?.workspace)
                          )
                      return (
                        <button
                          key={r.id}
                          className="pipe-kind pipe-past-run"
                          onClick={() => setFocus({ run: r })}
                        >
                          <span className="pipe-history-plan">
                            <b>{r.plan.name}</b>
                            <small>{detail}</small>
                          </span>
                          <span className="pipe-history-state">
                            <RunStatus status={displayStatus(r.status, progress.phase)} />
                            <small>
                              {new Date(r.startedAt).toLocaleString(formatLocale(), {
                                dateStyle: 'medium',
                                timeStyle: 'short'
                              })}
                            </small>
                          </span>
                          <Codicon name="chevron-right" />
                        </button>
                      )
                    })}
                  </>
                )}
              </section>
            </ChooseWorkspace.Provider>
          </div>
        </div>
      </div>
    </>
  )
}
