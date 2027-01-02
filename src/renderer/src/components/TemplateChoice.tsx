import { useEffect, useId, useRef, useState, type JSX } from 'react'
import { openDocs } from '../docsLinks'
import { useTranslation } from '../i18n'
import { Codicon } from './icons'

/**
 * What a new app starts from: the Rayfin CLI's Universal App, where Copilot writes
 * every screen, or Protos, where it describes them and the morphein library draws them.
 */
export type ProjectTemplate = 'default' | 'protos'

const TEMPLATES: readonly ProjectTemplate[] = ['default', 'protos']
const LAST_KEY = 'fabricator.projectTemplate'

/** The template the last new project started from. */
export function lastTemplate(): ProjectTemplate {
  try {
    return localStorage.getItem(LAST_KEY) === 'protos' ? 'protos' : 'default'
  } catch {
    return 'default'
  }
}

export function rememberTemplate(template: ProjectTemplate): void {
  try {
    localStorage.setItem(LAST_KEY, template)
  } catch {
    // The next new project offers the default first.
  }
}

interface Props {
  value: ProjectTemplate
  onChange: (template: ProjectTemplate) => void
  disabled?: boolean
  hidden?: boolean
}

export default function TemplateChoice({ value, onChange, disabled, hidden }: Props): JSX.Element {
  const { t } = useTranslation('home')
  const id = useId()
  const aboutRef = useRef<HTMLSpanElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  /** Pointing at the button shows the comparison for as long as the pointer stays; pressing it keeps it open. */
  const [about, setAbout] = useState<'closed' | 'pointed' | 'open'>('closed')

  useEffect(() => {
    if (about === 'closed') return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      // Esc closes this, and only the next one leaves New project.
      event.stopPropagation()
      if (aboutRef.current?.contains(document.activeElement)) buttonRef.current?.focus()
      setAbout('closed')
    }
    const onPress = (event: PointerEvent): void => {
      if (!aboutRef.current?.contains(event.target as Node)) setAbout('closed')
    }
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('pointerdown', onPress)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('pointerdown', onPress)
    }
  }, [about])

  return (
    <div className={`field${hidden ? ' create-field-hidden' : ''}`}>
      <div className="create-template">
        <div className="create-template-head">
          <span className="field-label" id={`${id}-label`}>
            {t('create.template.label')}
          </span>
          <span
            ref={aboutRef}
            onPointerEnter={(event) => {
              if (event.pointerType === 'mouse') {
                setAbout((now) => (now === 'closed' ? 'pointed' : now))
              }
            }}
            onPointerLeave={() => setAbout((now) => (now === 'pointed' ? 'closed' : now))}
            onBlur={(event) => {
              // A click on the text itself takes the focus nowhere.
              if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) {
                setAbout('closed')
              }
            }}
          >
            <button
              ref={buttonRef}
              type="button"
              className="icon-btn create-template-info"
              aria-label={t('create.template.about')}
              aria-expanded={about !== 'closed'}
              aria-controls={`${id}-about`}
              disabled={disabled}
              onClick={() => setAbout(about === 'open' ? 'closed' : 'open')}
            >
              <Codicon name="info" />
            </button>
            {about !== 'closed' && (
              <div
                id={`${id}-about`}
                className="create-template-about"
                role="group"
                aria-label={t('create.template.about')}
              >
                <dl>
                  {TEMPLATES.map((template) => (
                    <div key={template}>
                      <dt>{t(`create.template.${template}`)}</dt>
                      <dd>{t(`create.template.${template}About`)}</dd>
                    </div>
                  ))}
                </dl>
                <p>{t('create.template.same')}</p>
                <button
                  type="button"
                  className="link-btn"
                  onClick={() => openDocs('projectTemplates')}
                >
                  {t('actions.learnMore')}
                </button>
              </div>
            )}
          </span>
        </div>
        <div
          className="seg create-template-choices"
          role="radiogroup"
          aria-labelledby={`${id}-label`}
          aria-describedby={`${id}-hint`}
        >
          {TEMPLATES.map((template) => (
            <label
              key={template}
              className={`seg-btn${value === template ? ' seg-btn--active' : ''}`}
            >
              <input
                type="radio"
                name={`${id}-template`}
                checked={value === template}
                disabled={disabled}
                onChange={() => onChange(template)}
              />
              {t(`create.template.${template}`)}
            </label>
          ))}
        </div>
      </div>
      <span className="field-hint" id={`${id}-hint`}>
        {t(`create.template.${value}Hint`)}
      </span>
    </div>
  )
}
