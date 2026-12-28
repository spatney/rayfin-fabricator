import { useEffect, useId, useState, type JSX } from 'react'
import type { KaizenDay, KaizenSchedule, KaizenState } from '@shared/kaizen'
import { openDocs } from '../../docsLinks'
import { useTranslation } from '../../i18n'
import { Codicon } from '../icons'
import { dayNames, localSchedule } from './format'
import type { KaizenController } from './useKaizen'

const MOST = 10

/** When Kaizen runs and what it looks for: the app's spec, without its file format. */
export function SpecPanel({
  state,
  save,
  onOpenSpec
}: {
  state: KaizenState
  save: KaizenController['save']
  onOpenSpec: () => void
}): JSX.Element {
  const { t } = useTranslation('kaizen')
  const { spec } = state
  const id = useId()
  const [text, setText] = useState(spec.instructions)
  const [saving, setSaving] = useState(false)
  // Changes made in the file show here, unless they'd replace what's being typed.
  const [base, setBase] = useState(spec.instructions)
  useEffect(() => {
    if (spec.instructions === base) return
    setText((typed) => (typed === base ? spec.instructions : typed))
    setBase(spec.instructions)
  }, [spec.instructions, base])

  const schedule = localSchedule(spec.schedule, state.nextRun)
  const at = 'at' in schedule ? schedule.at : '09:00'
  const day: KaizenDay = schedule.every === 'week' ? schedule.on : 'monday'
  // Leaving the time empty while it's typed isn't a time to save.
  const setSchedule = (next: KaizenSchedule): void => {
    if (!('at' in next) || next.at) void save({ schedule: next })
  }
  const changed = text.trim() !== spec.instructions

  if (spec.error) {
    return (
      <section className="kai-panel" aria-labelledby={`${id}-title`}>
        <h3 id={`${id}-title`}>{t('spec.title')}</h3>
        <p className="kai-note kai-note--error">
          {t('problem.spec')} {spec.error}
        </p>
        <button type="button" className="btn btn--sm" onClick={onOpenSpec}>
          <Codicon name="go-to-file" /> {t('spec.openFile')}
        </button>
      </section>
    )
  }

  return (
    <>
      <section className="kai-panel">
        <h3>
          <label htmlFor={`${id}-every`}>{t('spec.schedule')}</label>
        </h3>
        <div className={`kai-when kai-when--${schedule.every}`}>
          <select
            id={`${id}-every`}
            className="field-input"
            value={schedule.every}
            onChange={(e) => {
              const every = e.target.value
              if (every === 'off') setSchedule({ every })
              else if (every === 'day') setSchedule({ every, at })
              else if (every === 'week') setSchedule({ every, on: day, at })
            }}
          >
            {schedule.every === 'other' && <option value="other">{schedule.text}</option>}
            <option value="off">{t('spec.off')}</option>
            <option value="day">{t('spec.day')}</option>
            <option value="week">{t('spec.week')}</option>
          </select>
          {schedule.every === 'week' && (
            <select
              className="field-input"
              aria-label={t('spec.on')}
              value={schedule.on}
              onChange={(e) => setSchedule({ every: 'week', on: e.target.value as KaizenDay, at })}
            >
              {dayNames().map(({ day, name }) => (
                <option key={day} value={day}>
                  {name}
                </option>
              ))}
            </select>
          )}
          {(schedule.every === 'day' || schedule.every === 'week') && (
            <input
              type="time"
              className="field-input"
              aria-label={t('spec.at')}
              value={schedule.at}
              onChange={(e) => setSchedule({ ...schedule, at: e.target.value })}
            />
          )}
        </div>
        <p className={`kai-note${schedule.every === 'other' ? ' kai-note--warn' : ''}`}>
          {t(
            schedule.every === 'other'
              ? 'spec.other'
              : schedule.every === 'off'
                ? 'spec.offHint'
                : 'spec.scheduleHint'
          )}
        </p>
      </section>

      <section className="kai-panel">
        <h3>
          <label htmlFor={`${id}-text`}>{t('spec.instructions')}</label>
        </h3>
        <textarea
          id={`${id}-text`}
          className="field-input kai-text"
          rows={8}
          value={text}
          onChange={(e) => setText(e.target.value)}
          aria-describedby={`${id}-text-hint`}
        />
        <p id={`${id}-text-hint`} className="kai-note">
          {t('spec.instructionsHint')}
        </p>
        {changed && (
          <div className="kai-row">
            <button
              type="button"
              className="btn btn--sm btn--primary"
              disabled={saving || !text.trim()}
              onClick={() => {
                setSaving(true)
                void save({ instructions: text }).finally(() => setSaving(false))
              }}
            >
              {t('actions.save')}
            </button>
            <button
              type="button"
              className="btn btn--sm btn--ghost"
              onClick={() => setText(spec.instructions)}
            >
              {t('spec.undo')}
            </button>
          </div>
        )}
        <div className="kai-most">
          <label htmlFor={`${id}-max`}>{t('spec.max')}</label>
          <select
            id={`${id}-max`}
            className="field-input"
            value={spec.maxSuggestions}
            onChange={(e) => void save({ maxSuggestions: Number(e.target.value) })}
          >
            {Array.from({ length: MOST }, (_, n) => (
              <option key={n} value={n + 1}>
                {n + 1}
              </option>
            ))}
          </select>
        </div>
        <p className="kai-note">{t('spec.file')}</p>
        <div className="kai-row">
          <button type="button" className="adv-link" onClick={onOpenSpec}>
            <Codicon name="go-to-file" /> {t('spec.openFile')}
          </button>
          <button type="button" className="adv-link" onClick={() => openDocs('kaizen')}>
            <Codicon name="book" /> {t('spec.learnMore')}
          </button>
        </div>
      </section>
    </>
  )
}
