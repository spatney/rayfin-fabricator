import { useEffect, useId, useRef, useState, type FormEvent, type JSX } from 'react'
import type { ByokGatewayOptions, ByokProviderStatus, ByokStatus } from '@shared/ipc'
import { authErrorMessage } from '../../authErrors'
import { invalidateCopilotModels } from '../../copilotModels'
import { openDocs } from '../../docsLinks'
import { useTranslation } from '../../i18n'
import { Codicon } from '../icons'
import { ProviderLogo } from '../models/ModelLogo'
import { formatTokens } from '../models/ModelPicker'
import { AccountCard, Foot, Row, errorLine, type CardState } from './AccountParts'
import './modelProviders.css'

/**
 * Accounts → Model providers (your own API keys): a card per
 * provider to add, check, replace or remove an API key, and to choose which of
 * its models the model pickers show. A key only ever goes to the backend, which
 * checks it with the provider and keeps it in the OS credential store.
 */
export function ModelProviders({ focus = false }: { focus?: boolean }): JSX.Element {
  const { t } = useTranslation('models')
  const [status, setStatus] = useState<ByokStatus | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  /** The running action, e.g. `anthropic:save`. One at a time. */
  const [action, setAction] = useState<string | null>(null)
  const [errors, setErrors] = useState<Record<string, string | undefined>>({})
  /** The provider whose key form is open. */
  const [editing, setEditing] = useState<string | null>(null)
  /** The provider asking to confirm removing its key. */
  const [confirming, setConfirming] = useState<string | null>(null)
  const [showAll, setShowAll] = useState<Record<string, boolean>>({})
  const mountedRef = useRef(true)
  const sectionRef = useRef<HTMLElement>(null)
  /** Model choices save in order, so the last one wins. */
  const savingRef = useRef<Promise<unknown>>(Promise.resolve())
  const titleId = useId()

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const load = (): void => {
    window.api.byok.status().then(
      (next) => {
        if (mountedRef.current) setStatus(next)
      },
      (reason) => {
        if (mountedRef.current) setLoadError(authErrorMessage(reason, t('providers.errors.read')))
      }
    )
  }
  useEffect(load, [])

  // Opened from a model picker's "Manage model providers…": show this section.
  const loaded = status !== null
  useEffect(() => {
    if (focus && loaded) sectionRef.current?.scrollIntoView?.({ block: 'start' })
  }, [focus, loaded])

  const update = (next: ByokProviderStatus): void =>
    setStatus(
      (s) => s && { ...s, providers: s.providers.map((p) => (p.id === next.id ? next : p)) }
    )

  /** Run one key action for `provider`, showing its failure on its card. */
  async function run(
    provider: string,
    verb: string,
    work: () => Promise<ByokProviderStatus>
  ): Promise<boolean> {
    if (action) return false
    setAction(`${provider}:${verb}`)
    setConfirming(null)
    setErrors((all) => ({ ...all, [provider]: undefined }))
    try {
      const next = await work()
      if (mountedRef.current) update(next)
      invalidateCopilotModels()
      return true
    } catch (reason) {
      if (mountedRef.current) {
        setErrors((all) => ({
          ...all,
          [provider]: authErrorMessage(reason, t('providers.errors.generic'))
        }))
        // A failed check of the saved key marks the card; a rejected new key doesn't.
        if (verb === 'refresh') load()
      }
      return false
    } finally {
      if (mountedRef.current) setAction(null)
    }
  }

  const saveKey = async (provider: string, key: string): Promise<void> => {
    if (await run(provider, 'save', () => window.api.byok.setKey(provider, key))) setEditing(null)
  }

  const connect = async (
    provider: string,
    url: string,
    key?: string,
    gateway?: ByokGatewayOptions
  ): Promise<void> => {
    const work = (): Promise<ByokProviderStatus> =>
      gateway
        ? window.api.byok.connect(provider, url, key, gateway)
        : window.api.byok.connect(provider, url, key)
    if (await run(provider, 'save', work)) setEditing(null)
  }

  function toggleModel(p: ByokProviderStatus, id: string, on: boolean): void {
    const enabled = on ? [...p.enabled, id] : p.enabled.filter((m) => m !== id)
    update({ ...p, enabled })
    setErrors((all) => ({ ...all, [p.id]: undefined }))
    savingRef.current = savingRef.current.then(() =>
      window.api.byok.setModels(p.id, enabled).then(
        () => invalidateCopilotModels(),
        (reason) => {
          if (!mountedRef.current) return
          setErrors((all) => ({
            ...all,
            [p.id]: authErrorMessage(reason, t('providers.errors.saveModels'))
          }))
          load()
        }
      )
    )
  }

  function stateOf(p: ByokProviderStatus): CardState {
    if (action === `${p.id}:save` || action === `${p.id}:refresh`) return 'checking'
    if (!p.connected) return 'off'
    return p.error ? 'error' : 'ok'
  }

  const busy = action !== null
  const keyLabels: Partial<Record<CardState, string>> = {
    ok: t('providers.state.ok'),
    off: t('providers.state.off'),
    error: t('providers.state.error')
  }
  const serverLabels: Partial<Record<CardState, string>> = {
    ok: t('providers.serverState.ok'),
    off: t('providers.serverState.off'),
    error: t('providers.state.error')
  }

  /** What a provider is for: billed to the user's account, or run on their own hardware. */
  function purposeOf(p: ByokProviderStatus): string {
    if (p.endpoint === 'local') return t('providers.purposeLocal', { description: p.description })
    if (p.endpoint === 'custom' || p.endpoint === 'gateway')
      return t('providers.purposeServer', { description: p.description })
    return t('providers.purpose', { description: p.description, name: p.name })
  }

  return (
    <section className="byok" ref={sectionRef} aria-labelledby={titleId}>
      <div className="byok-head">
        <h3 className="byok-title" id={titleId}>
          {t('providers.title')}
        </h3>
        <p className="byok-sub">
          {t('providers.sub')}{' '}
          <button type="button" className="byok-link" onClick={() => openDocs('apiKeys')}>
            {t('actions.learnMore')}
          </button>
        </p>
      </div>

      {!status ? (
        loadError ? (
          errorLine(loadError)
        ) : (
          <p className="acct-note">{t('status.loading')}</p>
        )
      ) : !status.supported ? (
        <p className="acct-note">{t('providers.unsupported')}</p>
      ) : (
        status.providers.map((p) => {
          const open = editing === p.id
          const server = p.endpoint !== 'fixed'
          const cancel = (): void => {
            setEditing(null)
            setErrors((all) => ({ ...all, [p.id]: undefined }))
          }
          const remove = (
            <>
              <span className="acct-confirm">
                {server
                  ? t('providers.confirmRemoveServer', { name: p.name })
                  : t('providers.confirmRemove', { name: p.name })}
              </span>
              <button
                className="btn btn--xs btn--danger"
                disabled={busy}
                onClick={() => void run(p.id, 'remove', () => window.api.byok.removeKey(p.id))}
              >
                {t('actions.remove')}
              </button>
              <button className="btn btn--xs btn--ghost" onClick={() => setConfirming(null)}>
                {t('actions.cancel')}
              </button>
            </>
          )
          const actions = (
            <>
              <button
                className="btn btn--xs btn--ghost"
                disabled={busy}
                title={
                  server
                    ? t('providers.checkServerTitle', { name: p.name })
                    : t('providers.checkTitle', { name: p.name })
                }
                onClick={() => void run(p.id, 'refresh', () => window.api.byok.refresh(p.id))}
              >
                {action === `${p.id}:refresh` ? t('status.checking') : t('providers.checkAgain')}
              </button>
              {!open && (
                <button
                  className="btn btn--xs btn--ghost"
                  disabled={busy}
                  onClick={() => setEditing(p.id)}
                >
                  {server ? t('providers.change') : t('providers.replace')}
                </button>
              )}
              <button
                className="btn btn--xs btn--ghost acct-quiet"
                disabled={busy}
                aria-label={
                  server
                    ? t('providers.removeServerLabel', { name: p.name })
                    : t('providers.removeLabel', { name: p.name })
                }
                onClick={() => setConfirming(p.id)}
              >
                {action === `${p.id}:remove` ? t('providers.removing') : t('actions.remove')}
              </button>
            </>
          )
          return (
            <AccountCard
              key={p.id}
              icon={<ProviderLogo provider={p.id} />}
              title={p.name}
              purpose={purposeOf(p)}
              state={stateOf(p)}
              stateLabels={server ? serverLabels : keyLabels}
              action={
                !p.connected &&
                !open && (
                  <button
                    className="btn btn--sm btn--primary"
                    disabled={busy}
                    aria-label={
                      server
                        ? t('providers.connectLabel', { name: p.name })
                        : t('providers.addKeyLabel', { name: p.name })
                    }
                    onClick={() => setEditing(p.id)}
                  >
                    {server ? t('providers.connect') : t('providers.addKey')}
                  </button>
                )
              }
            >
              {p.connected &&
                (server ? (
                  <Row
                    name={serverAddress(p)}
                    meta={
                      p.keyNeed === 'optional' || p.endpoint === 'gateway'
                        ? p.hasKey
                          ? t('providers.keySavedIn', { store: status.store })
                          : t('providers.noKeyUsed')
                        : undefined
                    }
                  >
                    {confirming === p.id ? remove : actions}
                  </Row>
                ) : (
                  <Row
                    name={t('providers.apiKey')}
                    meta={t('providers.savedIn', { store: status.store })}
                  >
                    {confirming === p.id ? remove : actions}
                  </Row>
                ))}
              {p.connected && p.models.length > 0 && (
                <ModelChoices
                  provider={p}
                  expanded={Boolean(showAll[p.id])}
                  onExpand={() => setShowAll((all) => ({ ...all, [p.id]: true }))}
                  onToggle={(id, on) => toggleModel(p, id, on)}
                />
              )}
              <Foot>
                {open &&
                  (p.endpoint === 'gateway' ? (
                    <GatewayForm
                      provider={p}
                      store={status.store}
                      busy={busy}
                      checking={action === `${p.id}:save`}
                      onSubmit={(url, key, gateway) => connect(p.id, url, key, gateway)}
                      onCancel={cancel}
                    />
                  ) : server ? (
                    <ServerForm
                      provider={p}
                      store={status.store}
                      busy={busy}
                      checking={action === `${p.id}:save`}
                      onSubmit={(url, key) => connect(p.id, url, key)}
                      onCancel={cancel}
                    />
                  ) : (
                    <KeyForm
                      provider={p}
                      store={status.store}
                      replacing={p.hasKey}
                      busy={busy}
                      checking={action === `${p.id}:save`}
                      onSubmit={(key) => saveKey(p.id, key)}
                      onCancel={cancel}
                    />
                  ))}
                {p.endpoint === 'local' && (p.connected || open) && (
                  <p className="acct-note">{t('providers.ollamaContext')}</p>
                )}
                {errorLine(errors[p.id] ?? p.error)}
              </Foot>
            </AccountCard>
          )
        })
      )}
    </section>
  )
}

/** Where a server the user runs is, as they'd write it: Ollama's address without
 *  the `/v1` its OpenAI-compatible API is under. */
function serverAddress(p: ByokProviderStatus): string {
  const url = p.baseUrl ?? p.defaultBaseUrl ?? ''
  return p.endpoint === 'local' ? url.replace(/\/v1\/?$/, '') : url
}

/** Lists this long get a box to find a model in (OpenRouter offers hundreds). */
const FILTER_FROM = 12

/** Which of a provider's models the model pickers show: the ones turned on and
 *  the recommended ones first, then all of them on request, or the ones a search finds. */
function ModelChoices({
  provider,
  expanded,
  onExpand,
  onToggle
}: {
  provider: ByokProviderStatus
  expanded: boolean
  onExpand: () => void
  onToggle: (id: string, on: boolean) => void
}): JSX.Element {
  const { t } = useTranslation('models')
  const [query, setQuery] = useState('')
  const enabled = new Set(provider.enabled)
  const preferred = provider.models.filter((m) => enabled.has(m.id) || m.recommended)
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const found = (m: ByokProviderStatus['models'][number]): boolean =>
    words.every((w) => `${m.name} ${m.id}`.toLowerCase().includes(w))
  const shown =
    words.length > 0
      ? provider.models.filter(found)
      : expanded || preferred.length === 0
        ? provider.models
        : preferred
  const hidden = words.length > 0 ? 0 : provider.models.length - shown.length
  return (
    <div className="byok-models">
      <div className="byok-models-head">
        <span>{t('providers.inPickers')}</span>
        <span className="byok-models-count">
          {t('providers.enabledCount', { enabled: enabled.size, total: provider.models.length })}
        </span>
      </div>
      {provider.models.length >= FILTER_FROM && (
        <input
          type="search"
          className="field-input byok-filter"
          aria-label={t('providers.filterLabel', { name: provider.name })}
          placeholder={t('providers.filterPlaceholder')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      )}
      <ul
        className="byok-model-list"
        aria-label={t('providers.pickerList', { name: provider.name })}
      >
        {shown.map((m) => (
          <li key={m.id} className="byok-model">
            <label className="byok-model-check">
              <input
                type="checkbox"
                checked={enabled.has(m.id)}
                onChange={(event) => onToggle(m.id, event.target.checked)}
              />
              <span className="byok-model-name" title={m.id}>
                {m.name}
              </span>
            </label>
            <span className="byok-model-meta">
              {formatTokens(m.contextWindow)}
              {m.vision ? ` · ${t('providers.images')}` : ''}
            </span>
            {m.recommended && <span className="acct-badge">{t('providers.recommended')}</span>}
            {m.deprecated && (
              <span
                className="acct-badge acct-badge--warn"
                title={t('providers.retiringTitle', { name: provider.name })}
              >
                {t('providers.retiring')}
              </span>
            )}
          </li>
        ))}
      </ul>
      {words.length > 0 && shown.length === 0 && (
        <p className="acct-note">{t('providers.noMatches')}</p>
      )}
      {hidden > 0 && (
        <button type="button" className="btn btn--xs btn--ghost byok-more" onClick={onExpand}>
          {t('providers.showAll', { total: provider.models.length })}
        </button>
      )}
    </div>
  )
}

/** Where a server the user runs is, with its key when it wants one; Fabricator
 *  reaches it and lists its models before keeping it. */
function ServerForm({
  provider,
  store,
  busy,
  checking,
  onSubmit,
  onCancel
}: {
  provider: ByokProviderStatus
  store: string
  busy: boolean
  checking: boolean
  onSubmit: (url: string, key?: string) => Promise<void>
  onCancel: () => void
}): JSX.Element {
  const { t } = useTranslation('models')
  const local = provider.endpoint === 'local'
  const [url, setUrl] = useState(() => serverAddress(provider))
  const [key, setKey] = useState('')
  const urlId = useId()
  const keyId = useId()

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault()
    if (url.trim()) await onSubmit(url.trim(), key.trim() || undefined)
  }

  return (
    <form
      className="acct-add"
      aria-label={t('providers.connectLabel', { name: provider.name })}
      onSubmit={(event) => void submit(event)}
    >
      <label className="field-label" htmlFor={urlId}>
        {t('providers.addressLabel', { name: provider.name })}
      </label>
      <input
        id={urlId}
        className="field-input"
        type="text"
        inputMode="url"
        autoCapitalize="none"
        autoComplete="off"
        spellCheck={false}
        autoFocus
        value={url}
        placeholder={local ? 'http://localhost:11434' : 'http://localhost:1234/v1'}
        disabled={checking}
        onChange={(event) => setUrl(event.target.value)}
      />
      {provider.keyNeed === 'optional' && (
        <>
          <label className="field-label" htmlFor={keyId}>
            {t('providers.optionalKey')}
          </label>
          <input
            id={keyId}
            className="field-input"
            type="password"
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
            value={key}
            disabled={checking}
            onChange={(event) => setKey(event.target.value)}
          />
        </>
      )}
      <span className="field-hint">
        {local
          ? t('providers.ollamaHint')
          : provider.hasKey
            ? t('providers.serverHintAgain', { store })
            : t('providers.serverHint', { store })}{' '}
        {provider.keyUrl && (
          <button
            type="button"
            className="byok-link"
            onClick={() => void window.api.openExternal(provider.keyUrl)}
          >
            {t('providers.getOllama')}
            <Codicon name="link-external" />
          </button>
        )}
      </span>
      <div className="acct-add-actions">
        <button type="submit" className="btn btn--sm btn--primary" disabled={busy || !url.trim()}>
          {checking ? t('status.checking') : t('providers.connect')}
        </button>
        <button
          type="button"
          className="btn btn--sm btn--ghost"
          disabled={checking}
          onClick={onCancel}
        >
          {t('actions.cancel')}
        </button>
      </div>
    </form>
  )
}

/** The header an LLM gateway's key goes in, by default, for each API. */
const USUAL_KEY_HEADER: Record<ByokGatewayOptions['api'], string> = {
  openai: 'authorization',
  anthropic: 'x-api-key'
}

/** Headers gateways commonly take a key in; any other can be typed. Header
 *  names stay as the gateway's docs write them. */
const KEY_HEADERS: { value: string; label: string }[] = [
  { value: 'authorization', label: 'Authorization: Bearer' },
  { value: 'x-api-key', label: 'x-api-key' },
  { value: 'api-key', label: 'api-key' }
]

/** Model ids typed one per line or separated by commas. */
export function parseModelIds(text: string): string[] {
  const ids = text
    .split(/[\n,]/)
    .map((id) => id.trim())
    .filter(Boolean)
  return [...new Set(ids)]
}

/** An address's scheme, host and port, read as the core reads a gateway's
 *  (`https://` when it has none); null when it isn't one. */
function originOf(address: string | undefined): string | null {
  const text = address?.trim()
  if (!text) return null
  try {
    return new URL(text.includes('://') ? text : `https://${text}`).origin
  } catch {
    return null
  }
}

/** An LLM gateway: its address, its key (kept when left empty on a change at
 *  the same gateway: a saved key goes nowhere else), the API it serves, the
 *  header the key goes in, and the models to offer when it doesn't list them.
 *  Fabricator reaches it with the key and lists its models before keeping it. */
function GatewayForm({
  provider,
  store,
  busy,
  checking,
  onSubmit,
  onCancel
}: {
  provider: ByokProviderStatus
  store: string
  busy: boolean
  checking: boolean
  onSubmit: (url: string, key: string | undefined, gateway: ByokGatewayOptions) => Promise<void>
  onCancel: () => void
}): JSX.Element {
  const { t } = useTranslation('models')
  const saved = provider.gateway
  const [url, setUrl] = useState(provider.baseUrl ?? '')
  const [key, setKey] = useState('')
  const [api, setApi] = useState<ByokGatewayOptions['api']>(saved?.api ?? 'openai')
  const savedHeader = saved?.keyHeader ?? USUAL_KEY_HEADER[api]
  const known = KEY_HEADERS.some((h) => h.value === savedHeader)
  /** The chosen header, or "other" to type one. */
  const [header, setHeader] = useState(known ? savedHeader : 'other')
  const [otherHeader, setOtherHeader] = useState(known ? '' : savedHeader)
  /** Whether people chose a header themselves, so changing the API keeps it. */
  const [headerChosen, setHeaderChosen] = useState(Boolean(saved?.keyHeader))
  const [models, setModels] = useState((saved?.models ?? []).join('\n'))
  const urlId = useId()
  const keyId = useId()
  const apiId = useId()
  const headerId = useId()
  const otherId = useId()
  const modelsId = useId()
  const keyHeader = header === 'other' ? otherHeader.trim() : header
  const keepsKey =
    provider.hasKey && originOf(url) !== null && originOf(url) === originOf(provider.baseUrl)
  const ready = url.trim() && (key.trim() || keepsKey) && keyHeader

  function chooseApi(next: ByokGatewayOptions['api']): void {
    setApi(next)
    if (!headerChosen) setHeader(USUAL_KEY_HEADER[next])
  }

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault()
    if (!ready) return
    const ids = parseModelIds(models)
    await onSubmit(url.trim(), key.trim() || undefined, {
      api,
      ...(keyHeader === USUAL_KEY_HEADER[api] ? {} : { keyHeader }),
      ...(ids.length > 0 ? { models: ids } : {})
    })
  }

  return (
    <form
      className="acct-add"
      aria-label={t('providers.connectLabel', { name: provider.name })}
      onSubmit={(event) => void submit(event)}
    >
      <label className="field-label" htmlFor={urlId}>
        {t('providers.addressLabel', { name: provider.name })}
      </label>
      <input
        id={urlId}
        className="field-input"
        type="text"
        inputMode="url"
        autoCapitalize="none"
        autoComplete="off"
        spellCheck={false}
        autoFocus
        value={url}
        placeholder={api === 'anthropic' ? 'https://llm.contoso.com' : 'https://llm.contoso.com/v1'}
        disabled={checking}
        onChange={(event) => setUrl(event.target.value)}
      />
      <label className="field-label" htmlFor={keyId}>
        {keepsKey ? t('providers.gatewayKeyKeep') : t('providers.apiKey')}
      </label>
      <input
        id={keyId}
        className="field-input"
        type="password"
        autoCapitalize="none"
        autoComplete="off"
        spellCheck={false}
        value={key}
        disabled={checking}
        onChange={(event) => setKey(event.target.value)}
      />
      <span className="field-label" id={apiId}>
        {t('providers.gatewayApi')}
      </span>
      <div className="seg byok-gateway-api" role="group" aria-labelledby={apiId}>
        {(['openai', 'anthropic'] as const).map((choice) => (
          <button
            key={choice}
            type="button"
            className={`seg-btn${api === choice ? ' seg-btn--active' : ''}`}
            aria-pressed={api === choice}
            disabled={checking}
            onClick={() => chooseApi(choice)}
          >
            {choice === 'openai'
              ? t('providers.gatewayApiOpenai')
              : t('providers.gatewayApiAnthropic')}
          </button>
        ))}
      </div>
      <label className="field-label" htmlFor={headerId}>
        {t('providers.keyHeader')}
      </label>
      <select
        id={headerId}
        className="field-input"
        value={header}
        disabled={checking}
        onChange={(event) => {
          setHeader(event.target.value)
          setHeaderChosen(true)
        }}
      >
        {KEY_HEADERS.map((h) => (
          <option key={h.value} value={h.value}>
            {h.label}
          </option>
        ))}
        <option value="other">{t('providers.keyHeaderOther')}</option>
      </select>
      {header === 'other' && (
        <>
          <label className="field-label" htmlFor={otherId}>
            {t('providers.keyHeaderName')}
          </label>
          <input
            id={otherId}
            className="field-input"
            type="text"
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
            value={otherHeader}
            placeholder="Ocp-Apim-Subscription-Key"
            disabled={checking}
            onChange={(event) => setOtherHeader(event.target.value)}
          />
        </>
      )}
      <label className="field-label" htmlFor={modelsId}>
        {t('providers.gatewayModels')}
      </label>
      <textarea
        id={modelsId}
        className="field-input byok-gateway-models"
        rows={2}
        autoCapitalize="none"
        autoComplete="off"
        spellCheck={false}
        value={models}
        placeholder={'gpt-6-astra\nclaude-sonnet-5-5'}
        disabled={checking}
        onChange={(event) => setModels(event.target.value)}
      />
      <span className="field-hint">{t('providers.gatewayModelsHint')}</span>
      <span className="field-hint">
        {keepsKey
          ? t('providers.gatewayHintAgain', { store })
          : t('providers.gatewayHint', { store })}
      </span>
      <div className="acct-add-actions">
        <button type="submit" className="btn btn--sm btn--primary" disabled={busy || !ready}>
          {checking ? t('status.checking') : t('providers.connect')}
        </button>
        <button
          type="button"
          className="btn btn--sm btn--ghost"
          disabled={checking}
          onClick={onCancel}
        >
          {t('actions.cancel')}
        </button>
      </div>
    </form>
  )
}

/** Paste an API key; it's checked with the provider before it's kept. */
function KeyForm({
  provider,
  store,
  replacing,
  busy,
  checking,
  onSubmit,
  onCancel
}: {
  provider: ByokProviderStatus
  store: string
  replacing: boolean
  busy: boolean
  checking: boolean
  onSubmit: (key: string) => Promise<void>
  onCancel: () => void
}): JSX.Element {
  const { t } = useTranslation('models')
  const [key, setKey] = useState('')
  const inputId = useId()

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault()
    if (key.trim()) await onSubmit(key.trim())
  }

  return (
    <form
      className="acct-add"
      aria-label={t('providers.keyLabel', { name: provider.name })}
      onSubmit={(event) => void submit(event)}
    >
      <label className="field-label" htmlFor={inputId}>
        {replacing
          ? t('providers.newKeyLabel', { name: provider.name })
          : t('providers.keyLabel', { name: provider.name })}
      </label>
      <input
        id={inputId}
        className="field-input"
        type="password"
        autoCapitalize="none"
        autoComplete="off"
        spellCheck={false}
        autoFocus
        value={key}
        placeholder={`${provider.keyPrefix}…`}
        disabled={checking}
        onChange={(event) => setKey(event.target.value)}
      />
      <span className="field-hint">
        {t('providers.keyHint', { name: provider.name, store })}{' '}
        <button
          type="button"
          className="byok-link"
          onClick={() => void window.api.openExternal(provider.keyUrl)}
        >
          {t('providers.getKey')}
          <Codicon name="link-external" />
        </button>
      </span>
      <div className="acct-add-actions">
        <button type="submit" className="btn btn--sm btn--primary" disabled={busy || !key.trim()}>
          {checking
            ? t('status.checking')
            : replacing
              ? t('providers.replaceKey')
              : t('providers.saveKey')}
        </button>
        <button
          type="button"
          className="btn btn--sm btn--ghost"
          disabled={checking}
          onClick={onCancel}
        >
          {t('actions.cancel')}
        </button>
      </div>
    </form>
  )
}
