import { useCallback, useEffect, useId, useMemo, useState, type JSX } from 'react'
import type {
  TrainingBackfillProgress,
  TrainingBackfillResult,
  TrainingHistory,
  TrainingModelStats,
  TrainingSummary
} from '@shared/ipc'
import { useCopilotModels } from '../../copilotModels'
import { openDocs } from '../../docsLinks'
import { formatLocale, useTranslation } from '../../i18n'
import { useModalFocus } from '../../modalFocus'
import { useSuppressPreview } from '../../overlay'
import { formatBytes } from '../blueprint/localData'
import { Codicon } from '../icons'
import { ProjectFileProgress } from '../projectFile'
import { Item, Section, ToggleRow } from '../SettingsModal'
import {
  EVAL_SHARES,
  TOKEN_LIMITS,
  loadExportPrefs,
  pickedTeachers,
  saveExportPrefs,
  withTeacher,
  type ExportPrefs
} from './exportPrefs'
import { clearTrainingExport, startTrainingExport, useTrainingExport } from './trainingExport'

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Training data (the Collect training data experiment): what's recorded by
 * model, adding the turns of earlier chats, exporting a dataset to fine-tune a
 * smaller model with, and deleting the recordings.
 */
export default function TrainingDataModal({ onClose }: { onClose: () => void }): JSX.Element {
  const { t } = useTranslation('training')
  useSuppressPreview()
  const titleId = useId()
  const dialogRef = useModalFocus<HTMLDivElement>()
  const { models: catalog } = useCopilotModels(true)
  const [summary, setSummary] = useState<TrainingSummary | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [progress, setProgress] = useState<TrainingBackfillProgress | null>(null)
  const [backfilling, setBackfilling] = useState(false)
  const [added, setAdded] = useState<TrainingBackfillResult | null>(null)
  // The export's choices, as last made: they're remembered for the next export.
  const [prefs, setPrefs] = useState<ExportPrefs>(loadExportPrefs)
  const exported = useTrainingExport()
  const [confirmDelete, setConfirmDelete] = useState(false)
  // An export's progress and result open under its button, at the foot of a long
  // dialog: scroll them into view as they appear.
  const reveal = useCallback((el: HTMLElement | null) => {
    el?.scrollIntoView?.({ block: 'nearest' })
  }, [])

  const refresh = useCallback(async () => {
    try {
      setSummary(await window.api.training.summary())
    } catch (e) {
      setError(t('loadFailed', { error: messageOf(e) }))
    }
  }, [t])

  useEffect(() => {
    void refresh()
  }, [refresh])
  useEffect(() => window.api.training.onProgress(setProgress), [])
  useEffect(() => saveExportPrefs(prefs), [prefs])
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.defaultPrevented) onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const models = useMemo(() => summary?.models ?? [], [summary])
  // The stronger models teach: at first, every model but those of servers you run.
  const picked = pickedTeachers(models, prefs)
  const names = useMemo(() => new Map(catalog.map((m) => [m.id, m.name])), [catalog])
  const nameOf = (id: string): string => names.get(id) ?? id
  // The models you can fine-tune run on your own key or server.
  const students = useMemo(() => {
    const ids = [
      ...catalog.filter((m) => m.byok).map((m) => m.id),
      ...models.filter((m) => m.local).map((m) => m.model)
    ]
    return [...new Set(ids)]
  }, [catalog, models])
  // The last student, while it's still one you can pick.
  const student = students.includes(prefs.student) ? prefs.student : ''
  const choose = <K extends keyof ExportPrefs>(key: K, value: ExportPrefs[K]): void =>
    setPrefs((p) => ({ ...p, [key]: value }))
  const compact = (n: number): string =>
    n.toLocaleString(formatLocale(), { notation: 'compact', maximumFractionDigits: 1 })

  function describe(m: TrainingModelStats): string {
    return t('recorded.modelDesc', {
      turns: t('recorded.turns', { count: m.turns }),
      finished: m.finished,
      good: m.good,
      bad: m.bad
    })
  }

  async function addEarlier(): Promise<void> {
    setBackfilling(true)
    setProgress(null)
    setAdded(null)
    setError(null)
    try {
      setAdded(await window.api.training.backfill())
      await refresh()
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBackfilling(false)
    }
  }

  async function exportData(): Promise<void> {
    const folder = await window.api.projects.pickFolder()
    if (!folder) return
    await startTrainingExport({
      folder,
      teachers: picked,
      student: student ? { id: student, name: nameOf(student) } : undefined,
      onlyGood: prefs.onlyGood,
      reasoning: prefs.reasoning,
      history: prefs.history,
      mask: prefs.mask,
      skipWorkIq: prefs.skipWorkIq,
      skipImages: prefs.skipImages,
      evalPercent: prefs.evalPercent,
      maxTokens: prefs.maxTokens
    })
  }

  async function deleteAll(): Promise<void> {
    setConfirmDelete(false)
    setError(null)
    try {
      await window.api.training.deleteAll()
      setAdded(null)
      clearTrainingExport()
      await refresh()
    } catch (e) {
      setError(messageOf(e))
    }
  }

  let earlierNote: string | null = null
  if (backfilling) {
    earlierNote = t('earlier.adding', {
      scanned: progress?.scanned ?? 0,
      total: progress?.total ?? '…'
    })
  } else if (added?.cancelled) {
    earlierNote = t('earlier.cancelled', { count: added.turns })
  } else if (added) {
    earlierNote = added.turns > 0 ? t('earlier.added', { count: added.turns }) : t('earlier.none')
  }

  // Until the export counts what it looks at, that's every turn that can become an example.
  const exportTotal = exported.progress?.total ?? summary?.turns ?? 0
  const exportDone = exported.progress?.done ?? 0

  const result = exported.result
  const exportNote = exported.error ? (
    <span className="training-export-error" role="alert" ref={reveal}>
      {exported.error}
    </span>
  ) : result ? (
    <span className="training-result" role="status" ref={reveal}>
      {t('export.done', {
        count: result.train + result.eval,
        tokens: compact(result.tokens)
      })}
      {result.eval > 0 && <> {t('export.heldOut', { count: result.eval })}</>}
      {exported.forStudent && !result.studentToolsChecked && (
        <span className="training-note">{t('export.studentToolsUnknown')}</span>
      )}
      {result.skipped.length > 0 && (
        <span className="training-skipped">
          {t('export.leftOut')}
          <ul>
            {result.skipped.map((s) => (
              <li key={s.reason}>
                <span>{t(`export.skip.${s.reason}`)}</span>
                <span className="training-count">{s.count}</span>
              </li>
            ))}
          </ul>
        </span>
      )}
    </span>
  ) : picked.length === 0 ? (
    t('export.noTeachers')
  ) : undefined

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal settings-modal training-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2 id={titleId}>{t('title')}</h2>
          <button
            type="button"
            className="btn btn--sm btn--ghost"
            onClick={onClose}
            aria-label={t('close')}
          >
            <Codicon name="close" />
          </button>
        </div>

        <div className="modal-body settings-body">
          <p className="modal-sub">
            {t('sub')}{' '}
            <button type="button" className="link-btn" onClick={() => openDocs('trainingData')}>
              {t('actions.learnMore')}
            </button>
          </p>
          {error && (
            <p className="training-error" role="alert">
              {error}
            </p>
          )}

          <Section title={t('recorded.title')}>
            {summary && models.length === 0 && (
              <Item title={t('recorded.empty')} desc={t('recorded.emptyDesc')} />
            )}
            {models.map((m) => (
              <Item key={m.model} title={nameOf(m.model)} desc={describe(m)} />
            ))}
            {summary && (
              <Item
                title={t('recorded.storage')}
                desc={t('recorded.storageDesc', { size: formatBytes(summary.bytes) })}
              >
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() =>
                    void window.api.training.openFolder().catch((e) => setError(messageOf(e)))
                  }
                >
                  {t('recorded.openFolder')}
                </button>
              </Item>
            )}
            <Item
              title={t('earlier.title')}
              desc={
                <>
                  {t('earlier.desc')}
                  {earlierNote && (
                    <span className="training-note" role="status">
                      {earlierNote}
                    </span>
                  )}
                </>
              }
            >
              {backfilling ? (
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => void window.api.training.cancelBackfill()}
                >
                  {t('actions.stop')}
                </button>
              ) : (
                <button type="button" className="btn btn--sm" onClick={() => void addEarlier()}>
                  {t('earlier.add')}
                </button>
              )}
            </Item>
          </Section>

          {models.length > 0 && (
            <Section title={t('export.title')}>
              <Item title={t('export.teachers')} desc={t('export.teachersDesc')} />
              {models.map((m) => (
                <ToggleRow
                  key={m.model}
                  label={nameOf(m.model)}
                  hint={describe(m)}
                  checked={picked.includes(m.model)}
                  onChange={(on) => setPrefs((p) => withTeacher(p, m, on))}
                />
              ))}
              <Item title={t('export.student')} desc={t('export.studentDesc')}>
                <select
                  className="field-input set-select"
                  aria-label={t('export.student')}
                  value={student}
                  onChange={(e) => choose('student', e.target.value)}
                >
                  <option value="">{t('export.studentNone')}</option>
                  {students.map((id) => (
                    <option key={id} value={id}>
                      {nameOf(id)}
                    </option>
                  ))}
                </select>
              </Item>
              <Item title={t('export.examples')} desc={t('export.examplesDesc')}>
                <select
                  className="field-input set-select"
                  aria-label={t('export.examples')}
                  value={prefs.onlyGood ? 'good' : 'finished'}
                  onChange={(e) => choose('onlyGood', e.target.value === 'good')}
                >
                  <option value="finished">{t('export.examplesFinished')}</option>
                  <option value="good">{t('export.examplesGood')}</option>
                </select>
              </Item>
              <Item title={t('export.history')} desc={t('export.historyDesc')}>
                <select
                  className="field-input set-select"
                  aria-label={t('export.history')}
                  value={prefs.history}
                  onChange={(e) => choose('history', e.target.value as TrainingHistory)}
                >
                  <option value="brief">{t('export.historyBrief')}</option>
                  <option value="full">{t('export.historyFull')}</option>
                  <option value="none">{t('export.historyNone')}</option>
                </select>
              </Item>
              <ToggleRow
                label={t('export.reasoning')}
                hint={t('export.reasoningDesc')}
                checked={prefs.reasoning}
                onChange={(on) => choose('reasoning', on)}
              />
              <ToggleRow
                label={t('export.mask')}
                hint={t('export.maskDesc')}
                checked={prefs.mask}
                onChange={(on) => choose('mask', on)}
              />
              <ToggleRow
                label={t('export.workIq')}
                hint={t('export.workIqDesc')}
                checked={prefs.skipWorkIq}
                onChange={(on) => choose('skipWorkIq', on)}
              />
              <ToggleRow
                label={t('export.images')}
                hint={t('export.imagesDesc')}
                checked={prefs.skipImages}
                onChange={(on) => choose('skipImages', on)}
              />
              <Item title={t('export.eval')} desc={t('export.evalDesc')}>
                <select
                  className="field-input set-select"
                  aria-label={t('export.eval')}
                  value={prefs.evalPercent}
                  onChange={(e) => choose('evalPercent', Number(e.target.value))}
                >
                  {EVAL_SHARES.map((share) => (
                    <option key={share} value={share}>
                      {t('export.percent', { percent: share })}
                    </option>
                  ))}
                </select>
              </Item>
              <Item title={t('export.maxTokens')} desc={t('export.maxTokensDesc')}>
                <select
                  className="field-input set-select"
                  aria-label={t('export.maxTokens')}
                  value={prefs.maxTokens}
                  onChange={(e) => choose('maxTokens', Number(e.target.value))}
                >
                  {TOKEN_LIMITS.map((limit) => (
                    <option key={limit} value={limit}>
                      {limit
                        ? t('export.thousandTokens', { count: limit / 1000 })
                        : t('export.noLimit')}
                    </option>
                  ))}
                </select>
              </Item>
              <Item
                title={t('export.title')}
                desc={exportNote}
                extra={
                  exported.running ? (
                    <div className="training-progress" ref={reveal}>
                      <ProjectFileProgress
                        label={t('export.writing')}
                        name={t('export.progress')}
                        processed={exportDone}
                        total={exportTotal}
                        count={t('export.progressCount', { done: exportDone, count: exportTotal })}
                      />
                    </div>
                  ) : undefined
                }
              >
                <button
                  type="button"
                  className="btn btn--sm btn--primary"
                  disabled={exported.running || picked.length === 0}
                  onClick={() => void exportData()}
                >
                  {exported.running ? t('export.exporting') : t('export.action')}
                </button>
              </Item>
            </Section>
          )}

          {summary && summary.turns + summary.contextTurns > 0 && (
            <Section title={t('delete.title')}>
              <Item
                title={confirmDelete ? t('delete.confirm') : t('delete.title')}
                desc={t('delete.desc')}
              >
                {confirmDelete ? (
                  <>
                    <button
                      type="button"
                      className="btn btn--sm btn--danger"
                      onClick={() => void deleteAll()}
                    >
                      {t('actions.delete')}
                    </button>
                    <button
                      type="button"
                      className="btn btn--sm"
                      onClick={() => setConfirmDelete(false)}
                    >
                      {t('actions.cancel')}
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn btn--sm"
                    onClick={() => setConfirmDelete(true)}
                  >
                    {t('delete.action')}
                  </button>
                )}
              </Item>
            </Section>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn btn--primary" onClick={onClose}>
            {t('actions.done')}
          </button>
        </div>
      </div>
    </div>
  )
}
