import { useEffect, useId, type JSX } from 'react'
import { useTranslation } from '../i18n'
import { useModalFocus } from '../modalFocus'
import { useSuppressPreview } from '../overlay'
import { isMac, modKey } from '../platform'
import { touchUpLabel } from '../pick/TouchUpButton'
import { Codicon } from './icons'
import './shortcuts.css'

/** Every keyboard shortcut Fabricator has, by where it works. */
export default function ShortcutsModal({
  kaizen,
  onClose
}: {
  /** Kaizen (an experiment) is on, so projects have its view. */
  kaizen?: boolean
  onClose: () => void
}): JSX.Element {
  useSuppressPreview()
  const { t } = useTranslation('shortcuts')
  const titleId = useId()
  const dialogRef = useModalFocus<HTMLDivElement>()

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const mod = modKey()
  const shift = isMac() ? '⇧' : t('keys.shift')
  // The terminal's shortcuts use Control on macOS too, as in VS Code.
  const ctrl = isMac() ? '⌃' : mod
  const groups: Array<{ title: string; rows: Array<[does: string, ...keys: string[]]> }> = [
    {
      title: t('anywhere.title'),
      rows: [
        [t('anywhere.search'), mod, 'K'],
        [t('anywhere.help'), mod, 'J'],
        [t('anywhere.settings'), mod, ','],
        [t('anywhere.shortcuts'), mod, '/']
      ]
    },
    {
      title: t('project.title'),
      rows: [
        [t('project.build'), mod, '1'],
        [t('project.code'), mod, '2'],
        [t('project.blueprint'), mod, '3'],
        [t('project.advisor'), mod, '4'],
        ...(kaizen ? [[t('project.kaizen'), mod, '5'] as [string, ...string[]]] : []),
        [t('project.pick', { feature: touchUpLabel() }), mod, shift, 'C']
      ]
    },
    {
      title: t('chat.title'),
      rows: [
        [t('chat.send'), t('keys.enter')],
        [t('chat.newLine'), shift, t('keys.enter')],
        [t('chat.recall'), '↑'],
        [t('chat.mention'), '@']
      ]
    },
    {
      title: t('terminal.title'),
      rows: [
        [t('terminal.toggle'), ctrl, '`'],
        [t('terminal.new'), ctrl, shift, '`'],
        [t('terminal.find'), mod, 'F']
      ]
    },
    { title: t('lists.title'), rows: [[t('lists.filter'), '/']] }
  ]

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal shortcuts-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={dialogRef}
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-header">
          <h2 id={titleId}>{t('title')}</h2>
          <button
            className="btn btn--sm btn--ghost"
            onClick={onClose}
            aria-label={t('actions.close')}
          >
            <Codicon name="close" />
          </button>
        </div>
        <div className="modal-body shortcuts-body">
          {groups.map((group) => (
            <section key={group.title} className="shortcuts-group" aria-label={group.title}>
              <h3>{group.title}</h3>
              <dl>
                {group.rows.map(([does, ...keys]) => (
                  <div key={does} className="shortcuts-row">
                    <dt>{does}</dt>
                    <dd>
                      {keys.map((key) => (
                        <kbd key={key}>{key}</kbd>
                      ))}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
          <p className="shortcuts-note">{t('note')}</p>
        </div>
      </div>
    </div>
  )
}
