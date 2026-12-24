import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type JSX
} from 'react'
import type { AskAttachment, StudioProject } from '@shared/ipc'
import { Trans, useTranslation } from '../../i18n'
import { FabricatorMark } from '../FabricatorMark'
import { Codicon, StopIcon } from '../icons'
import { SendIcon } from '../chat/icons'
import { ModelPicker } from '../models/ModelPicker'
import { selectionArgs, writeStoredSelection, type ModelSelection } from '../../modelSelection'
import { topLayerOpen, useSuppressPreview } from '../../overlay'
import { openDocs } from '../../docsLinks'
import { indexStale } from '../../ask/indexer'
import { standInFor, useCopilotModels } from '../../copilotModels'
import { useFileDrop } from '../../fileDrop'
import { useToast } from '../../toast'
import { reportThrown } from '../../errorReport'
import { askConversation } from './conversation'
import { AskExchangeView } from './AskExchange'
import { AppsPanel } from './AppsPanel'
import { PendingFiles } from './AskFiles'
import { MAX_FILES, MAX_PASTED_MB, useAskFiles } from './files'
import { useAskIndex } from './useAskIndex'
import { isComposing } from '../../keyboard'
import '../chat/chat.css'
import './ask.css'

/** Where the model Ask answers with is kept. */
export const ASK_MODEL_KEY = 'fabricator.ask.model'
/** Example questions offered on an empty screen. */
const EXAMPLES = 4

export interface AskViewProps {
  projects: readonly StudioProject[]
  /** The model a question is asked with: the last one picked here, else the chat default. */
  model: ModelSelection
  onModelChange: (next: ModelSelection) => void
  onOpenProject: (projectId: string) => void
  /** Open a project with a chat message that lets Ask read its published app. */
  onFix: (projectId: string) => void
  onManageKeys?: () => void
  onClose: () => void
}

/**
 * Ask your apps (experimental): ask a question, and an agent finds the apps on
 * this computer that can answer it and reads their data as you.
 */
export default function AskView({
  projects,
  model,
  onModelChange,
  onOpenProject,
  onFix,
  onManageKeys,
  onClose
}: AskViewProps): JSX.Element {
  const { t } = useTranslation('ask')
  useSuppressPreview()
  const conversation = askConversation()
  const { exchanges, busy } = useSyncExternalStore(conversation.subscribe, conversation.getState)
  // An answer can show again what an earlier one did.
  const attachments = useMemo(() => {
    const all = new Map<string, AskAttachment>()
    for (const exchange of exchanges) for (const a of exchange.attachments) all.set(a.id, a)
    return all
  }, [exchanges])
  const { status, loaded, reload } = useAskIndex()
  const [showApps, setShowApps] = useState(false)
  const appsId = useId()
  const appsButton = useRef<HTMLButtonElement>(null)
  const appsWereOpen = useRef(false)
  const [text, setText] = useState('')
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const mainRef = useRef<HTMLDivElement | null>(null)
  const stick = useRef(true)
  const toast = useToast()
  const box = useAskFiles(
    (message) => toast.error(message, { title: t('composer.attachFailed'), record: false }),
    {
      tooMany: t('composer.tooMany', { most: MAX_FILES }),
      tooBig: (name) => t('composer.tooBig', { name, size: MAX_PASTED_MB })
    }
  )
  const dropping = useFileDrop(mainRef, box.addPaths)
  // A model on the user's own key that can't see pictures gets none: the one
  // chosen, or without Copilot, the one standing in for Auto.
  const { models } = useCopilotModels(true)
  const chosen = standInFor(models, model.model) ?? models.find((m) => m.id === model.model)
  const noImages = Boolean(chosen?.byok && !chosen.vision)
  const picturesAttached = box.files.some((f) => f.file?.kind === 'image' || f.file?.kind === 'pdf')

  useEffect(() => {
    void conversation.load()
  }, [conversation])

  // Opening Ask reads again the apps whose facts are old or missing.
  const projectsRef = useRef(projects)
  projectsRef.current = projects
  useEffect(() => {
    indexStale(projectsRef.current).catch(() => {})
  }, [])

  useEffect(() => {
    if (!showApps) {
      if (appsWereOpen.current) appsButton.current?.focus()
      else if (!busy) inputRef.current?.focus()
    }
    appsWereOpen.current = showApps
  }, [busy, showApps])

  // Older webviews don't grow a plain textarea with field-sizing: content.
  useLayoutEffect(() => {
    const el = inputRef.current
    if (!el || globalThis.CSS?.supports?.('field-sizing', 'content')) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [text])

  useEffect(() => {
    const el = scrollRef.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [exchanges])

  const onScroll = useCallback((): void => {
    const el = scrollRef.current
    if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48
  }, [])

  const ask = useCallback(
    (question: string): void => {
      const q = question.trim()
      if (!q || busy || box.busy) return
      stick.current = true
      setText('')
      const { model: id, effort } = selectionArgs(model)
      const files = box.take()
      void conversation.ask(q, { model: id, effort, files, noImages })
    },
    [box, busy, conversation, model, noImages]
  )

  const pickFiles = useCallback(async (): Promise<void> => {
    try {
      const picked = await window.api.ask.pickFiles()
      if (picked.length) box.addPaths(picked)
    } catch (reason) {
      toast.error(reportThrown(reason, { operation: 'ask_files_pick', area: 'ui' }), {
        title: t('composer.attachFailed'),
        record: false
      })
    }
  }, [box, t, toast])

  const onPaste = useCallback(
    (event: React.ClipboardEvent<HTMLTextAreaElement>): void => {
      const pasted = Array.from(event.clipboardData.files)
      if (pasted.length === 0) return
      event.preventDefault()
      box.addPasted(pasted)
    },
    [box]
  )

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || topLayerOpen()) return
      if (showApps) setShowApps(false)
      else if (busy) conversation.stop()
      else onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, conversation, onClose, showApps])

  const apps = status.apps
  const readable = apps.filter((a) => a.state !== 'noData').length
  const examples = useMemo(
    () => apps.flatMap((a) => (a.questions?.[0] ? [a.questions[0]] : [])).slice(0, EXAMPLES),
    [apps]
  )
  const headline = !loaded
    ? t('head.reading')
    : status.summarizing > 0
      ? t('head.knowsDescribing', { count: apps.length, describing: status.summarizing })
      : t('head.knows', { count: apps.length })

  return (
    <div className="ask">
      <div className="chat ask-main" ref={mainRef}>
        {dropping && (
          <div className="composer-drop ask-drop" aria-hidden="true">
            <Codicon name="attach" />
            {t('composer.drop')}
          </div>
        )}
        <header className="ask-head">
          <div className="ask-titles">
            <p className="ask-eyebrow">{t('eyebrow')}</p>
            <h1 className="ask-title">{t('title')}</h1>
            <p className="ask-sub">
              <span
                className={`ask-dot ask-dot--${status.summarizing > 0 || !loaded ? 'busy' : readable > 0 ? 'ok' : 'idle'}`}
                aria-hidden="true"
              />
              {headline}
            </p>
          </div>
          <div className="ask-head-tools">
            {exchanges.length > 0 && (
              <button
                type="button"
                className="btn btn--sm btn--ghost"
                onClick={() => conversation.startNew(box.ids())}
                title={t('head.newTitle')}
              >
                <Codicon name="add" /> {t('head.new')}
              </button>
            )}
            <button
              ref={appsButton}
              type="button"
              className={`chat-tool${showApps ? ' is-on' : ''}`}
              aria-expanded={showApps}
              aria-controls={showApps ? appsId : undefined}
              onClick={() => setShowApps((v) => !v)}
              title={t('head.appsTitle')}
            >
              <Codicon name="library" /> {t('head.apps', { count: apps.length })}
            </button>
          </div>
        </header>

        <div className="chat-scroll" ref={scrollRef} onScroll={onScroll}>
          {exchanges.length === 0 ? (
            <div className="chat-welcome">
              <div className="chat-welcome-mark" aria-hidden="true">
                <FabricatorMark />
              </div>
              <h2 className="chat-welcome-title">{t('welcome.title')}</h2>
              <p className="chat-welcome-sub">{t('welcome.lead')}</p>
              {loaded && apps.length === 0 ? (
                <p className="chat-welcome-sub">{t('welcome.noApps')}</p>
              ) : (
                examples.length > 0 && (
                  <div className="chat-ideas">
                    <h3 className="chat-ideas-head">{t('welcome.examples')}</h3>
                    <div className="chat-suggestions">
                      {examples.map((example) => (
                        <button
                          key={example}
                          type="button"
                          className="chat-suggestion"
                          onClick={() => {
                            setText(example)
                            inputRef.current?.focus()
                          }}
                        >
                          <span className="chat-suggestion-icon">
                            <Codicon name="comment" />
                          </span>
                          <span className="chat-suggestion-text">{example}</span>
                          <Codicon name="arrow-right" className="chat-suggestion-arrow" />
                        </button>
                      ))}
                    </div>
                  </div>
                )
              )}
              <p className="ask-welcome-privacy">
                <Codicon name="shield" />
                {t('welcome.privacy')}
              </p>
              <button
                type="button"
                className="ask-welcome-docs"
                onClick={() => openDocs('askApps')}
              >
                {t('welcome.learnMore')}
                <Codicon name="link-external" />
              </button>
            </div>
          ) : (
            exchanges.map((exchange, i) => (
              <div key={exchange.id} className="turn">
                {exchange.restored && i === 0 && (
                  <p className="ask-earlier">{t('answer.earlier')}</p>
                )}
                <AskExchangeView
                  exchange={exchange}
                  attachments={attachments}
                  onApprove={(id, approved) => void conversation.approve(id, approved)}
                  onOpenProject={onOpenProject}
                />
              </div>
            ))
          )}
        </div>

        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault()
            ask(text)
          }}
        >
          <div className={`composer-box${dropping ? ' composer-box--drag' : ''}`}>
            {busy && <div className="composer-busyline" aria-hidden="true" />}
            {box.files.length > 0 && <PendingFiles files={box.files} onRemove={box.remove} />}
            {noImages && picturesAttached && chosen && (
              <p className="chat-attachments-note">
                <Codicon name="info" />
                {t('composer.cantSeePictures', { model: chosen.name })}
              </p>
            )}
            <textarea
              ref={inputRef}
              className="composer-input ask-input"
              rows={1}
              value={text}
              placeholder={t('composer.placeholder')}
              aria-label={t('composer.label')}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !isComposing(e.nativeEvent)) {
                  e.preventDefault()
                  ask(text)
                }
              }}
              onPaste={onPaste}
            />
            <div className="composer-actions">
              <div className="composer-left">
                <button
                  type="button"
                  className="composer-icon-btn"
                  onClick={() => void pickFiles()}
                  title={t('composer.attach')}
                  aria-label={t('composer.attach')}
                >
                  <Codicon name="attach" />
                </button>
                <ModelPicker
                  value={model}
                  disabled={busy}
                  onChange={(next) => {
                    writeStoredSelection(ASK_MODEL_KEY, next)
                    onModelChange(next)
                  }}
                  onManageKeys={onManageKeys}
                  label={t('head.model')}
                />
              </div>
              <div className="composer-right">
                <span className="composer-hint">
                  <Trans
                    t={t}
                    i18nKey={busy ? 'composer.hintBusy' : 'composer.hintIdle'}
                    components={{ kbd: <kbd /> }}
                  />
                </span>
                {busy ? (
                  <button
                    type="button"
                    className="composer-send composer-send--stop"
                    onClick={() => conversation.stop()}
                    title={t('composer.stop')}
                    aria-label={t('composer.stop')}
                  >
                    <StopIcon />
                  </button>
                ) : (
                  <button
                    type="submit"
                    className="composer-send"
                    disabled={!text.trim() || box.busy}
                    title={box.busy ? t('composer.readingFiles') : t('composer.ask')}
                    aria-label={t('composer.ask')}
                  >
                    <SendIcon />
                  </button>
                )}
              </div>
            </div>
          </div>
        </form>
      </div>

      {showApps && (
        <AppsPanel
          id={appsId}
          apps={apps}
          loaded={loaded}
          onOpenProject={onOpenProject}
          onFix={onFix}
          onRefresh={() => {
            reload()
            indexStale(projectsRef.current, Number.POSITIVE_INFINITY).catch(() => {})
          }}
          onClose={() => setShowApps(false)}
        />
      )}
    </div>
  )
}
