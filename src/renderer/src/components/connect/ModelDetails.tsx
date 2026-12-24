import { useState, type JSX } from 'react'
import type { TFunction } from 'i18next'
import type {
  FoundryAccess,
  FoundryDeployment,
  FoundryResource,
  FoundryTryResult
} from '@shared/ipc'
import { formatLocale, useTranslation } from '../../i18n'
import { canTry, logoModel, modelUse, roleFor, type ModelAuth } from '../../foundryModels'
import { Codicon } from '../icons'
import { SendIcon } from '../chat/icons'
import { ModelLogo } from '../models/ModelLogo'
import { isComposing } from '../../keyboard'

export type AccessLoad =
  | { status: 'loading' }
  | { status: 'error'; error: string; needsLogin: boolean }
  | { status: 'ready'; value: FoundryAccess }

interface Props {
  resource: FoundryResource
  deployment: FoundryDeployment
  /** The model is picked. */
  picked: boolean
  /** How the app's function calls it. */
  auth: ModelAuth
  access?: AccessLoad
  /** The Azure CLI account the list is for. */
  user?: string
  /** The models are in another tenant than the Fabric account the app publishes with. */
  tenantMismatch: boolean
  /** A team app: its pipeline's identity calls the model once published. */
  team: boolean
  /** Pick the model, or drop it. */
  onToggle: () => void
  /** Choose how the app's function calls it. */
  onAuth: (auth: ModelAuth) => void
  /** Check access again (after a role was granted). */
  onRecheck: () => void
  onOpenAccounts?: () => void
}

/** An endpoint's host, which is what tells resources apart. */
const hostOf = (endpoint: string): string => {
  try {
    return new URL(endpoint).host
  } catch {
    return endpoint
  }
}

export const compact = (n: number): string =>
  new Intl.NumberFormat(formatLocale(), { notation: 'compact', maximumFractionDigits: 1 }).format(n)

/**
 * The selected model in Add data and AI's AI models tab, in the order you
 * decide: whether you can call it (and how to get access), a test prompt, how
 * the app's function will call it, and where it's deployed.
 */
export default function ModelDetails({
  resource,
  deployment,
  picked,
  auth,
  access,
  user,
  tenantMismatch,
  team,
  onToggle,
  onAuth,
  onRecheck,
  onOpenAccounts
}: Props): JSX.Element {
  const { t } = useTranslation('dataModel')
  const use = modelUse(deployment)
  const role = roleFor(resource)
  const ready = access?.status === 'ready' ? access.value : undefined
  const canUseKey = Boolean(ready?.canUseKey)
  const [copied, setCopied] = useState<'endpoint' | 'request' | null>(null)

  function copy(what: 'endpoint' | 'request', text: string): void {
    void navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(what)
        window.setTimeout(() => setCopied(null), 1800)
      },
      () => {}
    )
  }

  const keyOff = !resource.keysAllowed
    ? t('connect.models.auth.keysOff')
    : ready && !ready.canUseKey
      ? t('connect.models.auth.noKeyAccess')
      : undefined
  const keyDisabled = Boolean(keyOff) || (!canUseKey && auth !== 'key')
  const radioName = `auth-${resource.id}-${deployment.name}`

  return (
    <div className="cn-md">
      <div className="cn-md-head">
        <ModelLogo model={logoModel(deployment)} />
        <div className="cn-md-title">
          <h3 className="cn-md-name">{deployment.name}</h3>
          <div className="cn-md-model">
            {[deployment.model !== deployment.name ? deployment.model : null, deployment.format]
              .filter(Boolean)
              .map((part, i) => (
                <span key={i}>{part}</span>
              ))}
          </div>
        </div>
        <button
          type="button"
          className={`btn btn--sm${picked ? ' is-active' : ' btn--primary'}`}
          aria-pressed={picked}
          onClick={onToggle}
        >
          {picked && <Codicon name="check" />}
          {t('connect.models.pick')}
        </button>
      </div>

      <AccessStatus
        access={access}
        auth={auth}
        resource={resource}
        role={role}
        user={user}
        copied={copied === 'request'}
        onCopy={(text) => copy('request', text)}
        onRecheck={onRecheck}
        onUseKey={() => onAuth('key')}
      />

      {tenantMismatch && auth === 'entra' && (
        <div className="cn-card cn-card--warn" role="note">
          <div className="cn-card-line">
            <Codicon name="warning" />
            <span>
              {resource.keysAllowed ? t('connect.models.tenant') : t('connect.models.tenantNoKey')}
            </span>
          </div>
          {(canUseKey || onOpenAccounts) && (
            <div className="cn-card-actions">
              {canUseKey && (
                <button type="button" className="btn btn--sm" onClick={() => onAuth('key')}>
                  {t('connect.models.access.useKey')}
                </button>
              )}
              {onOpenAccounts && (
                <button type="button" className="btn btn--sm btn--link" onClick={onOpenAccounts}>
                  {t('connect.models.openAccounts')}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {canTry(use) ? (
        <TryIt
          resource={resource}
          deployment={deployment}
          kind={use}
          useKey={auth === 'key'}
          onAccessProblem={onRecheck}
        />
      ) : (
        <section className="cn-section">
          <h4 className="cn-section-title">{t('connect.models.try.title')}</h4>
          <p className="cn-note">{t('connect.models.try.notChat')}</p>
        </section>
      )}

      <fieldset className="cn-section">
        <legend className="cn-section-title">{t('connect.models.auth.label')}</legend>
        <div className="seg cn-auth-seg">
          <label className={`seg-btn${auth === 'entra' ? ' seg-btn--active' : ''}`}>
            <input
              type="radio"
              className="sr-only"
              name={radioName}
              checked={auth === 'entra'}
              onChange={() => onAuth('entra')}
            />
            {t('connect.models.auth.entra')}
          </label>
          <label
            className={`seg-btn${auth === 'key' ? ' seg-btn--active' : ''}${keyDisabled ? ' is-disabled' : ''}`}
            title={keyOff}
          >
            <input
              type="radio"
              className="sr-only"
              name={radioName}
              checked={auth === 'key'}
              disabled={keyDisabled}
              onChange={() => onAuth('key')}
            />
            {t('connect.models.auth.key')}
          </label>
        </div>
        <p className="cn-auth-why">
          {auth === 'key'
            ? t('connect.models.auth.keyHint')
            : team
              ? t('connect.models.auth.entraWhyTeam', { role })
              : t('connect.models.auth.entraWhy', { role })}
        </p>
        {keyOff && auth !== 'key' && <p className="cn-auth-why cn-auth-why--off">{keyOff}</p>}
      </fieldset>

      <section className="cn-section">
        <h4 className="cn-section-title">{t('connect.models.details.title')}</h4>
        <dl className="cn-facts">
          <dt>{t('connect.models.details.resource')}</dt>
          <dd>
            {resource.name}
            {resource.location ? ` · ${resource.location}` : ''}
          </dd>
          <dt>{t('connect.models.details.endpoint')}</dt>
          <dd>
            <span className="cn-endpoint" title={resource.endpoint}>
              {hostOf(resource.endpoint)}
            </span>
            <button
              type="button"
              className="cn-icon-btn"
              onClick={() => copy('endpoint', resource.endpoint)}
              aria-label={t('connect.models.details.copyEndpoint')}
              title={
                copied === 'endpoint'
                  ? t('actions.copied')
                  : t('connect.models.details.copyEndpoint')
              }
            >
              <Codicon name={copied === 'endpoint' ? 'check' : 'copy'} />
            </button>
          </dd>
          {deployment.version ? (
            <>
              <dt>{t('connect.models.details.version')}</dt>
              <dd>{deployment.version}</dd>
            </>
          ) : null}
          {deployment.tokensPerMinute ? (
            <>
              <dt>{t('connect.models.details.limit')}</dt>
              <dd>{t('connect.models.tpm', { tokens: compact(deployment.tokensPerMinute) })}</dd>
            </>
          ) : null}
        </dl>
        <p className="cn-note">{t('connect.models.details.billing')}</p>
      </section>
    </div>
  )
}

/**
 * Whether the app can call the model the way it's set to: one line when it
 * can, and what to do when it can't.
 */
function AccessStatus({
  access,
  auth,
  resource,
  role,
  user,
  copied,
  onCopy,
  onRecheck,
  onUseKey
}: {
  access?: AccessLoad
  auth: ModelAuth
  resource: FoundryResource
  role: string
  user?: string
  copied: boolean
  onCopy: (text: string) => void
  onRecheck: () => void
  onUseKey: () => void
}): JSX.Element {
  const { t } = useTranslation('dataModel')
  const [grant, setGrant] = useState<
    | { step: 'idle' }
    | { step: 'confirm' }
    | { step: 'granting' }
    | { step: 'done'; already: boolean }
    | { step: 'error'; error: string }
  >({ step: 'idle' })

  if (auth === 'key') {
    return (
      <div className="cn-status" role="status">
        <Codicon name="key" />
        <span>{t('connect.models.access.key')}</span>
      </div>
    )
  }
  if (!access || access.status === 'loading') {
    return (
      <div className="cn-status" role="status">
        <span className="btn-spin" aria-hidden="true" />
        <span>{t('connect.models.access.checking')}</span>
      </div>
    )
  }
  if (access.status === 'error') {
    return (
      <div className="cn-card cn-card--warn" role="alert">
        <div className="cn-card-line">
          <Codicon name="warning" />
          <span>{t('connect.models.access.error', { error: access.error })}</span>
        </div>
        <div className="cn-card-actions">
          <button type="button" className="btn btn--sm" onClick={onRecheck}>
            {t('actions.retry')}
          </button>
        </div>
      </div>
    )
  }
  const a = access.value
  if (a.canCall) {
    return (
      <div className="cn-status cn-status--ok" role="status">
        <Codicon name="pass-filled" />
        <span>{t('connect.models.access.ok')}</span>
      </div>
    )
  }

  async function doGrant(): Promise<void> {
    setGrant({ step: 'granting' })
    try {
      const res = await window.api.foundry.grant(resource.id)
      if (!res.ok) {
        setGrant({ step: 'error', error: res.error ?? t('connect.models.access.grantFailed') })
        return
      }
      setGrant({ step: 'done', already: res.already })
      // Role assignments take a little while to show in the account's permissions.
      window.setTimeout(onRecheck, 4000)
    } catch (reason) {
      setGrant({ step: 'error', error: String(reason) })
    }
  }

  const who = user ?? t('connect.models.access.you')
  const request = t('connect.models.access.request', {
    user: who,
    role,
    resource: resource.name,
    id: resource.id
  })
  return (
    <div className="cn-card cn-card--warn">
      <div className="cn-card-line">
        <Codicon name="lock" />
        <span>{t('connect.models.access.missing', { role, resource: resource.name })}</span>
      </div>
      {grant.step === 'confirm' ? (
        <>
          <p className="cn-card-note">
            {t('connect.models.access.grantConfirm', { user: who, role, resource: resource.name })}
          </p>
          <div className="cn-card-actions">
            <button
              type="button"
              className="btn btn--sm btn--primary"
              onClick={() => void doGrant()}
            >
              {t('connect.models.access.grantYes')}
            </button>
            <button
              type="button"
              className="btn btn--sm btn--ghost"
              onClick={() => setGrant({ step: 'idle' })}
            >
              {t('actions.cancel')}
            </button>
          </div>
        </>
      ) : grant.step === 'done' ? (
        <p className="cn-card-note" role="status">
          {grant.already ? t('connect.models.access.already') : t('connect.models.access.granted')}
        </p>
      ) : (
        <>
          {grant.step === 'error' && (
            <p className="cn-card-note" role="alert">
              {grant.error}
            </p>
          )}
          {a.canGrant && (
            <div className="cn-card-actions">
              <button
                type="button"
                className="btn btn--sm btn--primary"
                disabled={grant.step === 'granting'}
                onClick={() => setGrant({ step: 'confirm' })}
              >
                {grant.step === 'granting'
                  ? t('connect.models.access.granting')
                  : t('connect.models.access.grant')}
              </button>
            </div>
          )}
          <div className="cn-card-actions">
            <button type="button" className="btn btn--sm btn--link" onClick={() => onCopy(request)}>
              {copied ? t('actions.copied') : t('connect.models.access.ask')}
            </button>
            {a.canUseKey && (
              <button type="button" className="btn btn--sm btn--link" onClick={onUseKey}>
                {t('connect.models.access.useKey')}
              </button>
            )}
          </div>
        </>
      )}
    </div>
  )
}

/** A test prompt, sent the way the app will call the model. Enter sends, Shift+Enter starts a new line. */
function TryIt({
  resource,
  deployment,
  kind,
  useKey,
  onAccessProblem
}: {
  resource: FoundryResource
  deployment: FoundryDeployment
  kind: 'chat' | 'embeddings'
  useKey: boolean
  onAccessProblem: () => void
}): JSX.Element {
  const { t } = useTranslation('dataModel')
  const [prompt, setPrompt] = useState(() =>
    kind === 'chat' ? t('connect.models.try.default') : t('connect.models.try.defaultEmbeddings')
  )
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<FoundryTryResult | null>(null)

  async function send(): Promise<void> {
    if (!prompt.trim() || running) return
    setRunning(true)
    try {
      const res = await window.api.foundry.tryModel({
        resourceId: resource.id,
        deployment: deployment.name,
        prompt,
        kind,
        format: deployment.format,
        key: useKey
      })
      setResult(res)
      if (res.problem === 'access') onAccessProblem()
    } catch (reason) {
      setResult({ ok: false, ms: 0, problem: 'other', error: String(reason) })
    } finally {
      setRunning(false)
    }
  }

  const seconds = result
    ? (result.ms / 1000).toLocaleString(formatLocale(), { maximumFractionDigits: 1 })
    : ''
  const tokens = (result?.promptTokens ?? 0) + (result?.completionTokens ?? 0)
  const problem = result && !result.ok ? problemText(t, result) : null

  return (
    <section className="cn-section cn-try">
      <h4 className="cn-section-title">{t('connect.models.try.title')}</h4>
      <div className="cn-try-box">
        <textarea
          aria-label={t('connect.models.try.label')}
          rows={2}
          value={prompt}
          maxLength={4000}
          spellCheck={false}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Enter' || e.shiftKey || isComposing(e.nativeEvent)) return
            e.preventDefault()
            e.stopPropagation()
            void send()
          }}
        />
        <button
          type="button"
          className={`cn-try-send${running ? ' is-running' : ''}`}
          disabled={running || !prompt.trim()}
          onClick={() => void send()}
          aria-label={t('connect.models.try.send')}
          title={t('connect.models.try.send')}
        >
          {running ? <span className="btn-spin" aria-hidden="true" /> : <SendIcon />}
        </button>
      </div>
      {running ? (
        <div
          className="cn-answer cn-answer--wait"
          aria-busy="true"
          aria-label={t('connect.models.try.sending')}
        >
          <span className="cn-skel cn-skel--text" />
          <span className="cn-skel cn-skel--text cn-skel--short" />
        </div>
      ) : result?.ok ? (
        <div className="cn-answer" role="status">
          <span>
            {kind === 'embeddings'
              ? t('connect.models.try.vector', { count: result.dimensions ?? 0 })
              : result.text?.trim() || t('connect.models.try.empty')}
          </span>
          <span className="cn-answer-stats">
            {tokens > 0
              ? t('connect.models.try.stats', { seconds, tokens })
              : t('connect.models.try.statsTime', { seconds })}
          </span>
        </div>
      ) : problem ? (
        <div className="cn-answer cn-answer--bad" role="alert">
          {problem}
        </div>
      ) : null}
    </section>
  )
}

function problemText(t: TFunction<'dataModel'>, result: FoundryTryResult): string {
  switch (result.problem) {
    case 'access':
      return t('connect.models.try.problem.access')
    case 'signIn':
      return t('connect.models.try.problem.signIn')
    case 'notFound':
      return t('connect.models.try.problem.notFound')
    case 'rateLimited':
      return result.retryAfter
        ? t('connect.models.try.problem.rateLimitedIn', { count: result.retryAfter })
        : t('connect.models.try.problem.rateLimited')
    case 'filtered':
      return t('connect.models.try.problem.filtered')
    case 'keysOff':
      return t('connect.models.try.problem.keysOff')
    default:
      return t('connect.models.try.problem.other', { error: result.error ?? '' })
  }
}
