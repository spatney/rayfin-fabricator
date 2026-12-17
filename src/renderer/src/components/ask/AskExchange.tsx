import { useMemo, useState, type JSX } from 'react'
import type { AskAttachment, AskSource, ChatToolCall } from '@shared/ipc'
import { useTranslation } from '../../i18n'
import Markdown, { MarkdownMediaContext, type MarkdownMedia } from '../Markdown'
import { Codicon } from '../icons'
import { CopyButton } from '../chat/CopyButton'
import { formatElapsed } from '../help/HelpExchange'
import { Spinner } from '../help/parts'
import AskMedia from './AskMedia'
import { QuestionFiles } from './AskFiles'
import { ASK_FAILED, settled, type ApprovalCard, type AskExchange } from './conversation'

export interface ExchangeActions {
  onApprove: (approvalId: string, approved: boolean) => void
  onOpenProject: (projectId: string) => void
}

const PLACED = /attachment:([A-Za-z0-9_-]{1,64})/g

/** One question and its answer. */
export function AskExchangeView({
  exchange,
  attachments,
  ...actions
}: {
  exchange: AskExchange
  /** Everything the conversation shows, by id: an answer can show again what an earlier one did. */
  attachments?: ReadonlyMap<string, AskAttachment>
} & ExchangeActions): JSX.Element {
  const { t } = useTranslation('ask')
  const { status } = exchange
  const working = status === 'thinking' || status === 'streaming'
  const media = useMemo((): MarkdownMedia => {
    const own = new Map(exchange.attachments.map((a) => [a.id, a]))
    return {
      render: (id) => {
        const attachment = own.get(id) ?? attachments?.get(id)
        return attachment ? <AskMedia key={id} attachment={attachment} /> : null
      }
    }
  }, [attachments, exchange.attachments])
  // What the answer shows but didn't place goes under it, once it's done.
  const unplaced = useMemo(() => {
    if (!settled(exchange) || exchange.attachments.length === 0) return []
    const placed = new Set([...exchange.answer.matchAll(PLACED)].map((m) => m[1]))
    return exchange.attachments.filter((a) => !placed.has(a.id))
  }, [exchange])
  return (
    <article className="ask-x">
      <div className="turn turn--user">
        <div className="turn-main">
          {exchange.files && exchange.files.length > 0 && <QuestionFiles files={exchange.files} />}
          <div className="msg-text user-bubble">{exchange.question}</div>
          <div className="msg-meta">
            <CopyButton text={exchange.question} compact className="msg-meta-copy" />
          </div>
        </div>
      </div>
      {exchange.tools.length > 0 && <AskWorkLog tools={exchange.tools} working={working} />}
      {exchange.approvals.map((card) => (
        <ApprovalView key={card.approval.id} card={card} onApprove={actions.onApprove} />
      ))}
      {status === 'thinking' && !exchange.answer && (
        <p className="ask-thinking">
          <Spinner />
          {t('answer.thinking')}
        </p>
      )}
      {exchange.answer && (
        <div className="msg-text turn-answer ask-a">
          <MarkdownMediaContext.Provider value={media}>
            <Markdown>{exchange.answer}</Markdown>
          </MarkdownMediaContext.Provider>
          {status === 'streaming' && <span className="stream-caret" aria-hidden="true" />}
        </div>
      )}
      {unplaced.length > 0 && (
        <div className="ask-a-media">
          {unplaced.map((attachment) => (
            <AskMedia key={attachment.id} attachment={attachment} />
          ))}
        </div>
      )}
      {exchange.sources.length > 0 && status !== 'thinking' && (
        <Sources sources={exchange.sources} onOpenProject={actions.onOpenProject} />
      )}
      {status === 'error' && (
        <p className="ask-err">
          <Codicon name="error" />
          {exchange.error === ASK_FAILED || !exchange.error ? t('answer.failed') : exchange.error}
        </p>
      )}
      {status === 'stopped' && <p className="ask-meta">{t('answer.stopped')}</p>}
      {status === 'done' && exchange.elapsedMs !== undefined && (
        <p className="ask-meta">{formatElapsed(exchange.elapsedMs)}</p>
      )}
    </article>
  )
}

/** The apps the answer read, and where from. */
function Sources({
  sources,
  onOpenProject
}: {
  sources: AskSource[]
  onOpenProject: (projectId: string) => void
}): JSX.Element {
  const { t } = useTranslation('ask')
  const where = (source: AskSource): string =>
    source.connector
      ? t('answer.connector', { connector: source.connector })
      : source.source === 'published'
        ? t('answer.published')
        : source.fallback
          ? t('answer.fallback')
          : t('answer.local')
  // A connector's data is in Fabric, as live as a published app's.
  const dot = (source: AskSource): string =>
    source.connector || source.source === 'published'
      ? 'published'
      : source.fallback
        ? 'needsSetup'
        : 'local'
  return (
    <div className="ask-sources">
      <span className="ask-sources-label">{t('answer.sources')}</span>
      <ul>
        {sources.map((source) => (
          <li
            key={`${source.projectId}:${source.connector ?? source.source}`}
            className="ask-source"
          >
            <span className={`ask-dot ask-dot--${dot(source)}`} aria-hidden="true" />
            <span className="ask-source-name">{source.name}</span>
            <span className="ask-source-where">{where(source)}</span>
            {source.hostingUrl && (
              <button
                type="button"
                className="ask-link"
                onClick={() => void window.api.openExternal(source.hostingUrl!)}
                title={t('answer.openApp')}
                aria-label={`${t('answer.openApp')}: ${source.name}`}
              >
                <Codicon name="link-external" />
              </button>
            )}
            <button
              type="button"
              className="ask-link"
              onClick={() => onOpenProject(source.projectId)}
              title={t('answer.openProject')}
              aria-label={`${t('answer.openProject')}: ${source.name}`}
            >
              <Codicon name="arrow-right" />
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** What Ask did to answer, collapsed to one line until opened. */
export function AskWorkLog({
  tools,
  working
}: {
  tools: ChatToolCall[]
  working: boolean
}): JSX.Element {
  const { t } = useTranslation('ask')
  const [open, setOpen] = useState(false)
  const summary = useMemo(() => {
    const failed = tools.filter((tool) => tool.state === 'error').length
    if (working && tools.some((tool) => tool.state === 'running'))
      return t('workLog.working', { count: tools.length })
    return failed > 0
      ? t('workLog.failed', { count: tools.length, failed })
      : t('workLog.done', { count: tools.length })
  }, [tools, working, t])
  return (
    <div className={`worklog${working ? ' worklog--live' : ''}${open ? ' is-open' : ''}`}>
      <button
        type="button"
        className="worklog-head"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
      >
        <span className="worklog-icon">{working ? <Spinner /> : <Codicon name="checklist" />}</span>
        <span className="worklog-title">{summary}</span>
        <Codicon name="chevron-right" className="worklog-caret" />
      </button>
      {open && (
        <ol className="worklog-body ask-log-steps">
          {tools.map((tool) => (
            <Step key={tool.id} tool={tool} />
          ))}
        </ol>
      )}
    </div>
  )
}

function Step({ tool }: { tool: ChatToolCall }): JSX.Element {
  const { t } = useTranslation('ask')
  const [showQuery, setShowQuery] = useState(false)
  return (
    <li className={`ask-step ask-step--${tool.state}`}>
      <div className="ask-step-row">
        <span
          className={`ask-dot ask-dot--${tool.state === 'error' ? 'bad' : tool.state === 'running' ? 'busy' : 'ok'}`}
          aria-hidden="true"
        />
        <span className="ask-step-title">{tool.title || tool.name}</span>
        {tool.command && (
          <button type="button" className="ask-step-toggle" onClick={() => setShowQuery((v) => !v)}>
            {showQuery ? t('workLog.hideQuery') : t('workLog.showQuery')}
          </button>
        )}
      </div>
      {tool.output && <p className="ask-step-out">{tool.output}</p>}
      {showQuery && tool.command && <pre className="ask-step-query">{tool.command}</pre>}
    </li>
  )
}

/** A call that waits for the user's approval, or how that ended. */
function ApprovalView({
  card,
  onApprove
}: {
  card: ApprovalCard
  onApprove: (approvalId: string, approved: boolean) => void
}): JSX.Element {
  const { t } = useTranslation('ask')
  const { approval, outcome, sending } = card
  const change = approval.kind === 'change'
  const upload = approval.kind === 'upload'
  const input = useMemo(() => {
    const empty =
      approval.input == null ||
      (typeof approval.input === 'object' && Object.keys(approval.input as object).length === 0)
    return empty ? null : JSON.stringify(approval.input, null, 2)
  }, [approval.input])
  const where = approval.fallback
    ? t('approval.localFallback')
    : approval.source === 'published'
      ? t('approval.published')
      : t('approval.local')
  const outcomeText = !outcome
    ? null
    : (change || upload) && outcome !== 'approved'
      ? t(
          `approval.${upload ? 'upload' : 'change'}${outcome === 'declined' ? 'Declined' : 'Expired'}` as const
        )
      : t(`approval.${outcome}` as const)
  const title = upload
    ? t('approval.uploadTitle', {
        file: approval.file?.name ?? approval.target,
        app: approval.appName
      })
    : change
      ? t('approval.changeTitle', { app: approval.appName })
      : t('approval.title', { target: approval.target, app: approval.appName })
  return (
    <section
      className={`ask-approval${outcome ? ` is-${outcome}` : ''}`}
      aria-label={t('approval.label')}
    >
      <header className="ask-approval-head">
        <Codicon name="shield" />
        <span>{title}</span>
      </header>
      <dl className="ask-approval-facts">
        {upload ? (
          <>
            {approval.file && (
              <>
                <dt>{t('approval.file')}</dt>
                <dd>
                  <QuestionFiles files={[approval.file]} />
                </dd>
              </>
            )}
            <dt>{t('approval.to')}</dt>
            <dd>
              <code>{approval.target}</code>
            </dd>
          </>
        ) : (
          <>
            <dt>
              {change
                ? t('approval.changes')
                : approval.kind === 'function'
                  ? t('approval.function')
                  : t('approval.operation')}
            </dt>
            <dd>
              <code>{approval.target}</code>
            </dd>
          </>
        )}
        {approval.reason && (
          <>
            <dt>{t('approval.why')}</dt>
            <dd>{approval.reason}</dd>
          </>
        )}
        <dt>{t('approval.where')}</dt>
        <dd>{where}</dd>
        {upload ? (
          input && (
            <>
              <dt>{t('approval.fields')}</dt>
              <dd>
                <pre className="ask-approval-input">{input}</pre>
              </dd>
            </>
          )
        ) : change ? (
          <>
            <dt>{t('approval.mutation')}</dt>
            <dd>
              <pre className="ask-approval-input">{approval.document}</pre>
            </dd>
            {input && (
              <>
                <dt>{t('approval.variables')}</dt>
                <dd>
                  <pre className="ask-approval-input">{input}</pre>
                </dd>
              </>
            )}
          </>
        ) : (
          <>
            <dt>{t('approval.input')}</dt>
            <dd>
              {input ? <pre className="ask-approval-input">{input}</pre> : t('approval.noInput')}
            </dd>
          </>
        )}
      </dl>
      {outcomeText ? (
        <p className="ask-approval-outcome">{outcomeText}</p>
      ) : (
        <>
          <p className="ask-approval-note">
            {upload
              ? t('approval.uploadWarning')
              : change
                ? t('approval.changeWarning')
                : t('approval.warning')}
          </p>
          <div className="ask-approval-actions">
            <button
              type="button"
              className="btn btn--sm btn--primary"
              disabled={sending}
              onClick={() => onApprove(approval.id, true)}
            >
              <Codicon name={upload ? 'cloud-upload' : change ? 'edit' : 'play'} />{' '}
              {upload ? t('approval.upload') : change ? t('approval.apply') : t('approval.run')}
            </button>
            <button
              type="button"
              className="btn btn--sm btn--ghost"
              disabled={sending}
              onClick={() => onApprove(approval.id, false)}
            >
              {t('approval.decline')}
            </button>
          </div>
        </>
      )}
    </section>
  )
}
