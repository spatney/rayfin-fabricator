import { useId, useState, type JSX } from 'react'
import { Trans, useTranslation } from '../../i18n'
import { FabricatorMark } from '../FabricatorMark'
import { Codicon } from '../icons'
import { appIdeas, ideaMode, useCodeIdeas } from './suggestions'

/** The empty chat offers whole apps on first build, then ideas for improving the app. */
export function Welcome({
  projectId,
  projectName,
  onPick
}: {
  projectId: string
  projectName: string
  onPick: (text: string) => void
}): JSX.Element {
  const { t } = useTranslation('chat')
  const noticeId = useId()
  const [mode] = useState(() => ideaMode(projectId))
  const { result, generate } = useCodeIdeas(projectId)
  const suggestions = mode === 'apps' ? appIdeas() : Array.isArray(result) ? result : null
  return (
    <div className="chat-welcome">
      <div className="chat-welcome-mark" aria-hidden="true">
        <FabricatorMark />
      </div>
      <h2 className="chat-welcome-title">{t('welcome.title', { name: projectName })}</h2>
      <p className="chat-welcome-sub">{t('welcome.sub')}</p>
      {mode === 'manual' && !suggestions && (
        <div className="chat-ideas chat-ideas-manual">
          <button
            type="button"
            className="btn btn--sm"
            aria-describedby={noticeId}
            disabled={result === 'loading'}
            onClick={generate}
          >
            {result === 'loading' ? <span className="btn-spin" aria-hidden="true" /> : <Codicon name="sparkle" />}
            {result === 'loading' ? t('welcome.tailoring') : t('welcome.generate')}
          </button>
          <p id={noticeId}>{t('welcome.usage')}</p>
          {result === 'failed' && <p role="alert">{t('welcome.failed')}</p>}
        </div>
      )}
      {suggestions && (
        <div className="chat-ideas">
          <div className="chat-ideas-head">
            {mode === 'apps' ? t('welcome.apps') : t('welcome.ideas')}
          </div>
          <div className="chat-suggestions">
            {suggestions.map((s) => (
              <button
                key={s.text}
                type="button"
                className="chat-suggestion"
                onClick={() => onPick(s.text)}
              >
                <span className="chat-suggestion-icon" aria-hidden="true">
                  {s.icon}
                </span>
                <span className="chat-suggestion-text">{s.text}</span>
                <Codicon name="arrow-right" className="chat-suggestion-arrow" />
              </button>
            ))}
          </div>
        </div>
      )}
      <ul className="chat-welcome-tips" aria-label={t('welcome.tips')}>
        <li>
          <Codicon name="device-camera" /> {t('welcome.tipScreenshot')}
        </li>
        <li>
          <Codicon name="mention" />{' '}
          <Trans t={t} i18nKey="welcome.tipMention" components={{ kbd: <kbd /> }} />
        </li>
        <li>
          <Codicon name="add" />{' '}
          <Trans t={t} i18nKey="welcome.tipData" components={{ kbd: <kbd /> }} />
        </li>
      </ul>
    </div>
  )
}
