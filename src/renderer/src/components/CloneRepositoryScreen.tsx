import { useEffect, useRef, useState, type JSX, type ReactNode } from 'react'
import {
  CLONE_PROVIDERS,
  GITHUB_DEFAULT_HOST,
  type AppSelection,
  type AzureAccountsResult,
  type AzureRepoAccount,
  type CloneConflict,
  type CloneOptions,
  type CloneProvider,
  type CloneRepo,
  type CloneReposResult,
  type GithubAccountsResult,
  type InstallResult
} from '@shared/ipc'
import { authErrorMessage } from '../authErrors'
import { useTranslation } from '../i18n'
import { useSuppressPreview } from '../overlay'
import { normalizeGithubHost } from './github/GithubHostForm'
import { useMascotInstall } from './mascot/stage'
import { displayPath } from './projectDisplay'
import './clone.css'

interface Props {
  workspaceRoot: string
  accountsOpen: boolean
  onManageAccounts: () => void
  onCancel: () => void
  onChoose: (choices: AppSelection) => void
}

interface SourceProps extends Props {
  provider: CloneProvider
  input: string
  busy: boolean
  setBusy: (busy: boolean) => void
}

/** Only a routing hint. The core validates the host, account and destination
 * again and builds the credential-free HTTPS URL used for the checkout. */
function githubHost(input: string): string | null {
  const host = input.match(
    /^(?:(?:https:\/\/|ssh:\/\/git@|git@)?([a-z0-9.-]+\.[a-z]+))(?::443|:22)?[/:]/i
  )?.[1]
  return host ? normalizeGithubHost(host) : null
}

const SOURCES = {
  github: {
    icon: 'github',
    hint: 'clone.githubHint',
    matches: (input: string) =>
      !!githubHost(input) || /^[\w-]+\/[\w.-]+\/?(?:[?#].*)?$/.test(input),
    Picker: GitHubSource
  },
  azureDevOps: {
    icon: 'azure-devops',
    hint: 'clone.azureHint',
    matches: (input: string) =>
      /^(?:(?:https:\/\/)?(?:[\w-]+@)?(?:dev\.azure\.com|[\w-]+\.visualstudio\.com)(?::443)?\/|(?:git@|ssh:\/\/git@)ssh\.dev\.azure\.com[:/])/i.test(
        input
      ),
    Picker: AzureSource
  }
} as const

export default function CloneRepositoryScreen(props: Props): JSX.Element {
  useSuppressPreview()
  const { t } = useTranslation('home')
  const [browse, setBrowse] = useState<CloneProvider | null>(null)
  const [link, setLink] = useState('')
  const [busy, setBusy] = useState(false)
  const input = link.trim()
  const provider = input ? CLONE_PROVIDERS.find((p) => SOURCES[p.id].matches(input))?.id : browse
  const Picker = provider && SOURCES[provider].Picker
  const screen = useRef<HTMLDivElement>(null)
  useMascotInstall('clone', busy ? 'running' : 'idle', screen)

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.defaultPrevented && !busy && !props.accountsOpen)
        props.onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, props.accountsOpen, props.onCancel])

  return (
    <div className="create-screen clone-screen" ref={screen}>
      <div
        className={`create-shell clone-shell repo-dialog${!provider || input ? ' repo-dialog--short' : ''}`}
      >
        <header className="create-head clone-head" data-mascot-avoid="">
          <span className="repo-symbol codicon codicon-repo-clone" aria-hidden="true" />
          <div className="create-head-text">
            <h1 className="create-title">{t('openExisting.clone')}</h1>
            <p className="create-sub">{t('clone.intro')}</p>
          </div>
          {!busy && (
            <button className="btn btn--ghost btn--sm" onClick={props.onManageAccounts}>
              <span className="codicon codicon-account" aria-hidden="true" /> {t('clone.accounts')}
            </button>
          )}
        </header>

        {!busy && (
          <div className={`repo-entry${provider ? ' repo-entry--active' : ''}`}>
            <label className="clone-search">
              <span className="sr-only">{t('clone.manual.title')}</span>
              <span className="clone-search-icon codicon codicon-link" aria-hidden="true" />
              <input
                autoFocus
                type="search"
                className="field-input clone-search-input"
                placeholder={t('clone.manual.placeholder')}
                value={link}
                autoCapitalize="off"
                autoCorrect="off"
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => setLink(event.target.value)}
              />
            </label>
            {input && !provider && (
              <span className="field-hint field-hint--warn" role="status">
                {t('clone.invalid')}
              </span>
            )}
            <div
              className={`repo-sources${provider ? ' repo-sources--compact' : ''}`}
              role="group"
              aria-label={t('clone.sources')}
            >
              {CLONE_PROVIDERS.map(({ id, name }) => (
                <button
                  key={id}
                  type="button"
                  className="repo-source"
                  aria-pressed={provider === id}
                  onClick={() => {
                    setLink('')
                    setBrowse(id)
                  }}
                >
                  <span className={`codicon codicon-${SOURCES[id].icon}`} aria-hidden="true" />
                  <span>
                    <strong>{name}</strong>
                    {!provider && <span className="field-hint">{t(SOURCES[id].hint)}</span>}
                  </span>
                  {!provider && <span className="codicon codicon-arrow-right" aria-hidden="true" />}
                </button>
              ))}
            </div>
          </div>
        )}

        {Picker && provider ? (
          <Picker {...props} provider={provider} input={input} busy={busy} setBusy={setBusy} />
        ) : (
          <>
            <div className="repo-empty">
              <span className="codicon codicon-folder-opened" aria-hidden="true" />
              <div>
                <strong>{t('clone.destination')}</strong>
                <code>{displayPath(props.workspaceRoot)}</code>
                <p className="field-hint">{t('clone.reviewHint')}</p>
              </div>
            </div>
            <footer className="create-foot clone-foot">
              <button className="btn btn--ghost" onClick={props.onCancel}>
                {t('actions.cancel')}
              </button>
            </footer>
          </>
        )}
      </div>
    </div>
  )
}

const LOGIN_WAIT_MS = 10 * 60 * 1000

function GitHubSource(props: SourceProps): JSX.Element {
  const { t } = useTranslation('home')
  const [accounts, setAccounts] = useState<GithubAccountsResult | null>(null)
  const [checking, setChecking] = useState(true)
  const [choice, setChoice] = useState<string>()
  const [error, setError] = useState<string | null>(null)
  const [installing, setInstalling] = useState(false)
  const [installResult, setInstallResult] = useState<InstallResult | null>(null)
  const [installLog, setInstallLog] = useState('')
  const [startingLogin, setStartingLogin] = useState(false)
  const [waitingLogin, setWaitingLogin] = useState(false)
  const statusSeq = useRef(0)
  const loginSeq = useRef(0)
  const requestedHost = githubHost(props.input)
  const available = (accounts?.accounts ?? []).filter(
    (a) => a.signedIn && (!requestedHost || a.host === requestedHost)
  )
  const preferred =
    available.find((a) => a.active && a.host === GITHUB_DEFAULT_HOST) ??
    available.find((a) => a.active) ??
    available[0]
  const account =
    choice === '' && (!requestedHost || requestedHost === GITHUB_DEFAULT_HOST)
      ? undefined
      : (available.find((a) => a.id === choice) ?? preferred)
  const needsHost = requestedHost && requestedHost !== GITHUB_DEFAULT_HOST && !account

  async function refresh(): Promise<void> {
    const seq = ++statusSeq.current
    setChecking(true)
    setError(null)
    try {
      const next = await window.api.github.accounts()
      if (seq !== statusSeq.current) return
      setAccounts(next)
      if (next.error) setError(next.error)
      if (
        !next.ghInstalled ||
        next.error ||
        next.accounts.some((a) => a.signedIn && a.host === GITHUB_DEFAULT_HOST)
      ) {
        setWaitingLogin(false)
      }
    } catch (reason) {
      if (seq !== statusSeq.current) return
      setAccounts(null)
      setWaitingLogin(false)
      setError(authErrorMessage(reason, t('clone.errors.check')))
    } finally {
      if (seq === statusSeq.current) setChecking(false)
    }
  }

  useEffect(() => {
    if (!props.accountsOpen) void refresh()
    return () => {
      ++statusSeq.current
    }
  }, [props.accountsOpen])

  useEffect(
    () => () => {
      ++loginSeq.current
    },
    []
  )

  useEffect(
    () =>
      window.api.onProcLog((event) => {
        if (event.channel === 'install:gh') setInstallLog((prev) => prev + event.data)
      }),
    []
  )

  useEffect(() => {
    if (!waitingLogin) return
    const deadline = Date.now() + LOGIN_WAIT_MS
    let cancelled = false
    let timer: number
    const tick = async (): Promise<void> => {
      if (Date.now() >= deadline) {
        setWaitingLogin(false)
        setError(t('clone.errors.notDetected'))
        return
      }
      await refresh()
      if (!cancelled) timer = window.setTimeout(() => void tick(), 2000)
    }
    timer = window.setTimeout(() => void tick(), 2000)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [waitingLogin])

  async function login(): Promise<void> {
    if (startingLogin || waitingLogin) return
    const seq = ++loginSeq.current
    setStartingLogin(true)
    setError(null)
    try {
      const result = await window.api.github.login()
      if (seq !== loginSeq.current) return
      if (!result.ok) setError(authErrorMessage(result.error, t('clone.errors.terminal')))
      else {
        setChoice(undefined)
        setWaitingLogin(true)
      }
    } catch (reason) {
      if (seq === loginSeq.current) setError(authErrorMessage(reason, t('clone.errors.signIn')))
    } finally {
      if (seq === loginSeq.current) setStartingLogin(false)
    }
  }

  async function install(): Promise<void> {
    setInstalling(true)
    setInstallResult(null)
    setInstallLog('')
    setError(null)
    try {
      const result = await window.api.doctor.install('gh')
      setInstallResult(result)
      if (!result.ok) setError(result.error || t('clone.errors.install'))
      else if (!result.requiresRelaunch) await refresh()
    } catch (reason) {
      setError(authErrorMessage(reason, t('clone.errors.install')))
    } finally {
      setInstalling(false)
    }
  }

  async function verify(): Promise<void> {
    if (!account) return
    const verified = await window.api.github.status(account.id)
    if (!verified.signedIn || verified.user?.toLowerCase() !== account.login.toLowerCase()) {
      throw new Error(t('clone.errors.accountChanged'))
    }
  }

  return (
    <CloneForm
      {...props}
      disabled={!!needsHost || installing || startingLogin || waitingLogin}
      options={{ account: account?.id }}
      listKey={!props.input ? account?.id : undefined}
      load={account ? (page) => window.api.github.listRepos(account.id, page) : undefined}
      verify={verify}
      refresh={refresh}
    >
      {checking && !accounts && (
        <div className="clone-loading-status" role="status" aria-label={t('clone.checking.label')}>
          <span className="ws-spinner" aria-hidden="true" /> {t('clone.checking.title')}
        </div>
      )}
      {available.length > 0 && (
        <div className="repo-identity">
          <label>
            {t('clone.repos.account')}
            <select
              className="field-input"
              value={account?.id ?? ''}
              onChange={(e) => setChoice(e.target.value)}
            >
              {available.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.login} · {a.host}
                </option>
              ))}
              {(!requestedHost || requestedHost === GITHUB_DEFAULT_HOST) && (
                <option value="">{t('clone.public')}</option>
              )}
            </select>
          </label>
          <span role="status" className="field-hint">
            {account
              ? t('clone.connection.connectedAs', { user: account.login })
              : t('clone.public')}
          </span>
        </div>
      )}
      {error && (
        <div className="alert alert--error" role="alert">
          {error}
        </div>
      )}
      {!account && !checking && !needsHost && !waitingLogin && available.length === 0 && (
        <div className="repo-connect">
          <span className="field-hint">{t('clone.signedOut')}</span>
          {accounts?.ghInstalled === false ? (
            <>
              <button className="btn btn--sm" disabled={installing} onClick={() => void install()}>
                {installing ? t('clone.install.installing') : t('clone.install.install')}
              </button>
              {installResult?.requiresRelaunch && (
                <button className="btn btn--sm" onClick={() => void window.api.relaunch()}>
                  {t('clone.install.restart')}
                </button>
              )}
              <button
                className="link-btn"
                onClick={() => void window.api.openExternal('https://cli.github.com')}
              >
                {t('clone.install.manually')}
              </button>
              {installResult?.manual && (
                <span className="field-hint">{t('clone.install.manualHint')}</span>
              )}
              {installLog && (
                <pre className="log-console log-console--sm clone-install-log">{installLog}</pre>
              )}
            </>
          ) : (
            accounts?.ghInstalled && (
              <button className="btn btn--sm" disabled={startingLogin} onClick={() => void login()}>
                {startingLogin ? t('clone.signIn.opening') : t('clone.signIn.button')}
              </button>
            )
          )}
          <button
            className="link-btn"
            disabled={installing || startingLogin}
            onClick={() => void refresh()}
          >
            {t('clone.recheck')}
          </button>
        </div>
      )}
      {needsHost && !checking && (
        <div className="repo-connect">
          <span className="field-hint">{t('clone.needHost', { host: requestedHost })}</span>
          <button className="btn btn--sm" onClick={props.onManageAccounts}>
            {t('clone.accounts')}
          </button>
        </div>
      )}
      {waitingLogin && (
        <section className="repo-connect">
          <strong>{t('clone.signIn.waiting')}</strong>
          <p className="field-hint">{t('clone.signIn.waitingDesc')}</p>
          <button className="btn btn--sm" disabled={checking} onClick={() => void refresh()}>
            {t('clone.signIn.recheckNow')}
          </button>
          <button
            className="link-btn"
            onClick={() => {
              ++statusSeq.current
              setChecking(false)
              setWaitingLogin(false)
            }}
          >
            {t('actions.cancel')}
          </button>
        </section>
      )}
    </CloneForm>
  )
}

function AzureSource(props: SourceProps): JSX.Element {
  const { t } = useTranslation('home')
  const [accounts, setAccounts] = useState<AzureAccountsResult | null>(null)
  const [choice, setChoice] = useState<string>()
  const [error, setError] = useState<string | null>(null)
  const [organization, setOrganization] = useState('')
  const [project, setProject] = useState('')
  const [request, setRequest] = useState(0)
  const [browse, setBrowse] = useState(false)
  const key = (a: AzureRepoAccount): string => `${a.user}/${a.tenant}/${a.subscription}`
  const active = accounts?.accounts.find((a) => a.active)
  const account =
    choice == null
      ? props.input
        ? undefined
        : active
      : accounts?.accounts.find((a) => key(a) === choice)
  const azureAccount = account && {
    user: account.user,
    tenant: account.tenant,
    subscription: account.subscription
  }

  useEffect(() => {
    if (props.accountsOpen) return
    let current = true
    void window.api.accounts.azure().then(
      (next) => {
        if (!current) return
        setAccounts(next)
        setError(next.error ?? null)
      },
      (reason) => {
        if (current) setError(authErrorMessage(reason, t('clone.azure.checkFailed')))
      }
    )
    return () => {
      current = false
    }
  }, [props.accountsOpen])

  const scope = JSON.stringify([
    organization.trim(),
    project.trim(),
    account && key(account),
    request
  ])
  return (
    <CloneForm
      {...props}
      options={{ azureAccount }}
      listKey={browse && !props.input ? scope : undefined}
      load={() =>
        window.api.repositories.listAzureRepos(organization.trim(), project.trim(), azureAccount)
      }
    >
      <div className="repo-identity">
        <label>
          {t('clone.azure.account')}
          <select
            className="field-input"
            value={account ? key(account) : ''}
            onChange={(event) => {
              setChoice(event.target.value)
              setBrowse(false)
            }}
          >
            <option value="">{props.input ? t('clone.azure.git') : t('clone.azure.public')}</option>
            {accounts?.accounts.map((a) => (
              <option key={key(a)} value={key(a)}>
                {a.user} · {a.tenantName ?? a.tenant}
              </option>
            ))}
          </select>
        </label>
        <span className="field-hint">
          {account
            ? t('clone.azure.signedIn')
            : props.input
              ? t('clone.azure.hint')
              : t('clone.azure.signIn')}
        </span>
      </div>
      {error && (
        <div className="alert alert--error" role="alert">
          {error}
        </div>
      )}
      {!props.input && (
        <form
          className="clone-azure"
          onSubmit={(event) => {
            event.preventDefault()
            if (!organization.trim()) return
            setBrowse(true)
            setRequest((n) => n + 1)
          }}
        >
          <label>
            {t('clone.azure.organization')}
            <input
              className="field-input"
              placeholder="contoso"
              value={organization}
              autoCapitalize="off"
              spellCheck={false}
              onChange={(event) => {
                setBrowse(false)
                setOrganization(event.target.value)
              }}
            />
          </label>
          <label>
            {t('clone.azure.project')}
            <input
              className="field-input"
              placeholder={t('clone.azure.allProjects')}
              value={project}
              autoCapitalize="off"
              spellCheck={false}
              onChange={(event) => {
                setBrowse(false)
                setProject(event.target.value)
              }}
            />
          </label>
          <button className="btn" disabled={!organization.trim()}>
            {t('clone.azure.browse')}
          </button>
        </form>
      )}
    </CloneForm>
  )
}

interface FormProps extends SourceProps {
  children: ReactNode
  options: CloneOptions
  listKey?: string
  load?: (page: number) => Promise<CloneReposResult>
  disabled?: boolean
  verify?: () => Promise<void>
  refresh?: () => Promise<void>
}

function CloneForm(props: FormProps): JSX.Element {
  const { t } = useTranslation('home')
  const { provider, input, options, busy, listKey } = props
  const [repos, setRepos] = useState<CloneRepo[]>([])
  const [listError, setListError] = useState<string | null>(null)
  const [loaded, setLoaded] = useState<string>()
  const [retry, setRetry] = useState(0)
  const [nextPage, setNextPage] = useState<number>()
  const [loadingMore, setLoadingMore] = useState(false)
  const listSeq = useRef(0)
  const [selected, setSelected] = useState<CloneRepo>()
  const [filter, setFilter] = useState('')
  const [limit, setLimit] = useState(40)
  const [folder, setFolder] = useState('')
  const [conflict, setConflict] = useState<CloneConflict>()
  const [error, setError] = useState<string>()
  const [progress, setProgress] = useState('')
  const [started, setStarted] = useState(0)
  const [seconds, setSeconds] = useState(0)
  /** Cancel was pressed: the clone is being stopped and cleared away. */
  const [cancelling, setCancelling] = useState(false)
  const inFlight = useRef(false)
  const cancelAsked = useRef(false)
  const current = listKey && loaded === listKey ? selected : undefined
  const target = input || current?.url || current?.nameWithOwner || ''
  const identity = JSON.stringify(options)
  const load = props.load

  useEffect(() => {
    const seq = ++listSeq.current
    setSelected(undefined)
    setLoaded(undefined)
    setNextPage(undefined)
    setLoadingMore(false)
    setFilter('')
    setLimit(40)
    setListError(null)
    if (!listKey || !load) return
    async function fetchRepos(request: NonNullable<FormProps['load']>): Promise<void> {
      try {
        const result = await request(1)
        if (seq !== listSeq.current) return
        if (!result.ok) throw new Error(result.error ?? t('clone.errors.repos'))
        setRepos(result.repos)
        setNextPage(result.hasMore ? 2 : undefined)
      } catch (reason) {
        if (seq !== listSeq.current) return
        setListError(authErrorMessage(reason, t('clone.errors.repos')))
        void props.refresh?.()
      } finally {
        if (seq === listSeq.current) setLoaded(listKey)
      }
    }
    void fetchRepos(load)
    return () => {
      ++listSeq.current
    }
  }, [listKey, retry])

  async function more(): Promise<void> {
    if (loadingMore || !nextPage || !load) return
    const seq = listSeq.current
    setLoadingMore(true)
    setError(undefined)
    try {
      const result = await load(nextPage)
      if (seq !== listSeq.current) return
      if (!result.ok) throw new Error(result.error ?? t('clone.errors.repos'))
      const seen = new Set(repos.map((r) => r.nameWithOwner))
      setRepos([...repos, ...result.repos.filter((r) => !seen.has(r.nameWithOwner))])
      setNextPage(result.hasMore ? nextPage + 1 : undefined)
      setLimit((n) => n + 40)
    } catch (reason) {
      if (seq === listSeq.current) setError(authErrorMessage(reason, t('clone.errors.repos')))
    } finally {
      if (seq === listSeq.current) setLoadingMore(false)
    }
  }

  useEffect(() => {
    if (target) setError(undefined)
    setConflict(undefined)
    setFolder('')
  }, [target, identity])

  useEffect(
    () =>
      window.api.onProcLog((event) => {
        if (event.channel !== 'clone:project' || !inFlight.current) return
        setProgress((log) => (log + event.data).slice(-4000))
      }),
    []
  )

  useEffect(() => {
    if (!busy) return
    const timer = window.setInterval(
      () => setSeconds(Math.floor((Date.now() - started) / 1000)),
      1000
    )
    return () => window.clearInterval(timer)
  }, [busy, started])

  async function clone(useExisting = false): Promise<void> {
    if (!target || busy || inFlight.current || props.disabled) return
    inFlight.current = true
    cancelAsked.current = false
    setCancelling(false)
    props.setBusy(true)
    setError(undefined)
    setProgress('')
    setStarted(Date.now())
    setSeconds(0)
    try {
      if (!useExisting) await props.verify?.()
      if (cancelAsked.current) return
      const destination = useExisting ? conflict?.folder : folder.trim()
      const result = await window.api.repositories.clone(provider, target, {
        ...options,
        folder: destination || undefined,
        useExisting
      })
      if ('choices' in result) {
        props.onChoose(result.choices)
      } else if ('conflict' in result) {
        setConflict(result.conflict)
        setFolder(result.conflict.suggestion)
      } else if (!('cancelled' in result)) {
        throw new Error(result.error)
      }
    } catch (reason) {
      if (cancelAsked.current) return
      setError(authErrorMessage(reason, t('clone.errors.failedRetry')))
      void props.refresh?.()
    } finally {
      inFlight.current = false
      setCancelling(false)
      props.setBusy(false)
    }
  }

  /** Stop the clone, and go back to the form as it was filled in. */
  async function cancelClone(): Promise<void> {
    cancelAsked.current = true
    setCancelling(true)
    try {
      await window.api.repositories.cancelClone()
    } catch (reason) {
      cancelAsked.current = false
      setCancelling(false)
      console.error('Could not cancel the clone', reason)
    }
  }

  const query = filter.trim().toLowerCase()
  const matches = repos.filter((repo) =>
    [repo.nameWithOwner, repo.primaryLanguage, repo.description].some((s) =>
      s?.toLowerCase().includes(query)
    )
  )
  const pending = listKey !== loaded
  const scanning = progress.includes('Verifying Rayfin')
  const percent = [...progress.matchAll(/Receiving objects: (\d+)%/g)].pop()?.[1]
  const elapsed = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`

  return (
    <>
      <div
        className={`create-body clone-body${busy ? ' clone-body--progress' : ''}`}
        data-mascot-avoid=""
      >
        {busy ? (
          <div className="create-progress clone-progress" role="status">
            <div className="clone-progress-head">
              <span className="ws-spinner" aria-hidden="true" />
              <strong>
                {cancelling
                  ? t('clone.phases.cancelling')
                  : scanning
                    ? t('clone.phases.verifying')
                    : t('clone.phases.cloning')}
              </strong>
            </div>
            <progress
              className="repo-progress"
              max={100}
              value={!scanning && !cancelling && percent ? Number(percent) : undefined}
            />
            <div className="create-progress-meta">
              <span>{t('progress.elapsed', { time: elapsed })}</span>
              {!scanning && percent && <span>{percent}%</span>}
            </div>
            {!scanning && !percent && !cancelling && (
              <span className="field-hint">{t('clone.waitHint')}</span>
            )}
          </div>
        ) : (
          <>
            {props.children}
            {listKey && (
              <section className="clone-repo-panel repo-list" aria-label={t('clone.repos.title')}>
                <label className="clone-search">
                  <span className="clone-search-icon codicon codicon-search" aria-hidden="true" />
                  <input
                    type="search"
                    className="field-input clone-search-input"
                    value={filter}
                    aria-label={t('clone.repos.filter')}
                    placeholder={t('clone.repos.filter')}
                    disabled={pending}
                    onChange={(e) => {
                      setFilter(e.target.value)
                      setLimit(40)
                      setSelected(undefined)
                    }}
                  />
                </label>
                {pending ? (
                  <p className="clone-loading-status" role="status">
                    <span className="ws-spinner" aria-hidden="true" /> {t('clone.repos.loading')}
                  </p>
                ) : listError ? (
                  <div className="clone-list-state" role="alert">
                    <p>{listError}</p>
                    <button className="btn btn--sm" onClick={() => setRetry((n) => n + 1)}>
                      {t('actions.tryAgain')}
                    </button>
                  </div>
                ) : !matches.length ? (
                  <p className="field-hint">
                    {repos.length ? t('clone.repos.noMatch') : t('clone.repos.none')}
                  </p>
                ) : (
                  <>
                    <div className="clone-repo-scroll">
                      {matches.slice(0, limit).map((repo) => (
                        <button
                          type="button"
                          key={repo.nameWithOwner}
                          aria-pressed={current === repo}
                          className={`clone-repo${current === repo ? ' clone-repo--active' : ''}`}
                          onClick={() => setSelected(repo)}
                        >
                          <span
                            className={`clone-repo-mark codicon codicon-${repo.isFork ? 'repo-forked' : 'repo'}`}
                            aria-hidden="true"
                          />
                          <span className="clone-repo-main">
                            <span className="clone-repo-name">
                              {repo.nameWithOwner}
                              {repo.isPrivate && (
                                <span className="clone-repo-tag">{t('clone.repos.private')}</span>
                              )}
                              {repo.isFork && (
                                <span className="clone-repo-tag">{t('clone.repos.fork')}</span>
                              )}
                            </span>
                            <span className="clone-repo-path">
                              {repo.description || repo.url || repo.primaryLanguage}
                            </span>
                          </span>
                          {current === repo && (
                            <span
                              className="clone-repo-selected codicon codicon-check"
                              aria-hidden="true"
                            />
                          )}
                        </button>
                      ))}
                    </div>
                    {matches.length > limit && (
                      <div className="clone-repo-more">
                        <span>
                          {t('clone.repos.showing', { shown: limit, count: matches.length })}
                        </span>
                        <button className="link-btn" onClick={() => setLimit((n) => n + 40)}>
                          {t('clone.repos.showMore', {
                            count: Math.min(40, matches.length - limit)
                          })}
                        </button>
                      </div>
                    )}
                  </>
                )}
                {!pending && !listError && nextPage && matches.length <= limit && (
                  <button className="link-btn" disabled={loadingMore} onClick={() => void more()}>
                    {loadingMore ? t('clone.repos.loading') : t('clone.repos.more')}
                  </button>
                )}
              </section>
            )}
            {conflict && (
              <div className="repo-destination">
                <span role="status">{t('clone.exists', { folder: conflict.folder })}</span>
                {conflict.matching && (
                  <button className="btn btn--sm" onClick={() => void clone(true)}>
                    {t('clone.useExisting')}
                  </button>
                )}
                <label>
                  {t('clone.otherFolder')}
                  <input
                    className="field-input"
                    value={folder}
                    onChange={(e) => setFolder(e.target.value)}
                  />
                </label>
              </div>
            )}
            {error && (
              <div className="alert alert--error repo-problem" role="alert">
                {error}
              </div>
            )}
          </>
        )}
      </div>
      <footer className="create-foot clone-foot" data-mascot-avoid="">
        {!busy && target && (
          <div className="repo-summary">
            {current && <strong>{current.nameWithOwner}</strong>}
            <span className="field-hint">
              {t('clone.into', { path: displayPath(props.workspaceRoot) })}
            </span>
          </div>
        )}
        <button
          className="btn btn--ghost"
          disabled={cancelling}
          onClick={busy ? () => void cancelClone() : props.onCancel}
        >
          {busy ? t('clone.cancel') : t('actions.cancel')}
        </button>
        <button
          className="btn btn--primary"
          disabled={!target || busy || props.disabled || (!!conflict && !folder.trim())}
          onClick={() => void clone()}
        >
          {busy ? t('clone.cloning') : t('clone.review')}
        </button>
      </footer>
    </>
  )
}
