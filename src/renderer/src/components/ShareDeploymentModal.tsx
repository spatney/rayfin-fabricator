import { useEffect, useId, useMemo, useRef, useState, type JSX } from 'react'
import type {
  FabricDeployment,
  FabricDirectoryPerson,
  FabricShareGrant,
  FabricShareModelGrant,
  FabricShareResult,
  SemanticModelRef,
  StudioProject
} from '@shared/ipc'
import { useSuppressPreview } from '../overlay'
import { useModalFocus } from '../modalFocus'
import { useToast } from '../toast'
import { authErrorMessage } from '../authErrors'
import { Trans, translator, useTranslation } from '../i18n'
import { Codicon } from './icons'
import { isComposing } from '../keyboard'

interface Props {
  project: StudioProject
  /** The deployment being shared (its `workspaceId` hosts the app). */
  deployment: FabricDeployment
  onClose: () => void
  /** Refresh app auth after sign-in; rejection prevents retrying the share. */
  onSignedIn?: () => Promise<void> | void
}

/** A chosen recipient: always an email, with a friendly name when resolved. */
interface Recipient {
  email: string
  displayName?: string
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** Case-insensitive workspace equality (ids can disagree on GUID casing). */
function sameWorkspace(a?: string, b?: string): boolean {
  return (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase()
}

/** A grant's status as an icon + label + tone for a result row. */
function grantStatus(g: FabricShareGrant | FabricShareModelGrant): {
  icon: string
  label: string
  tone: 'ok' | 'skip' | 'error'
} {
  const t = translator('publish')
  if (!g.ok) return { icon: 'error', label: g.error ?? t('share.status.failed'), tone: 'error' }
  if (g.skipped) return { icon: 'check', label: t('share.status.skipped'), tone: 'skip' }
  return { icon: 'check', label: t('share.status.shared'), tone: 'ok' }
}

/** Teams-like avatar palette; a stable colour is picked per email. */
const AVATAR_COLORS = [
  '#5b8def',
  '#46ccb0',
  '#e0a878',
  '#c8a6f0',
  '#f2749b',
  '#5fc6cc',
  '#8fd6a0',
  '#f5c451'
]

function avatarColor(key: string): string {
  let h = 0
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0
  return AVATAR_COLORS[h % AVATAR_COLORS.length]
}

/** Up-to-two-letter initials from a display name (or the email's local part). */
function initials(nameOrEmail: string): string {
  const base = nameOrEmail.includes('@') ? nameOrEmail.split('@')[0] : nameOrEmail
  const parts = base.split(/[\s._-]+/).filter(Boolean)
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase()
  return (base.slice(0, 2) || '?').toUpperCase()
}

function Avatar({ name, email }: { name?: string; email: string }): JSX.Element {
  return (
    <span className="share-avatar" style={{ backgroundColor: avatarColor(email) }} aria-hidden="true">
      {initials(name || email)}
    </span>
  )
}

/** Bold the matched substring of `q` within `text` (first occurrence). */
function highlight(text: string, q: string): React.ReactNode {
  const query = q.trim()
  if (!text || !query) return text
  const i = text.toLowerCase().indexOf(query.toLowerCase())
  if (i < 0) return text
  return (
    <>
      {text.slice(0, i)}
      <span className="share-hl">{text.slice(i, i + query.length)}</span>
      {text.slice(i + query.length)}
    </>
  )
}

/**
 * Share a deployed app with tenant users/groups. A people-picker (name/email
 * autocomplete backed by Microsoft Graph) grants each recipient Contributor on
 * the app's hosting workspace and — for every semantic model the app uses in a
 * *different* workspace — Build on that model. Reuses the existing re-auth
 * patterns for an expired Fabric session (`needsLogin`) or a signed-out Azure CLI
 * (`needsAz`, required to resolve recipients).
 */
export default function ShareDeploymentModal({
  project,
  deployment,
  onClose,
  onSignedIn
}: Props): JSX.Element {
  const { t } = useTranslation('publish')
  const toast = useToast()
  useSuppressPreview()
  const titleId = useId()
  const dialogRef = useModalFocus<HTMLDivElement>()

  const [recipients, setRecipients] = useState<Recipient[]>([])
  const [draft, setDraft] = useState('')
  const [models, setModels] = useState<SemanticModelRef[] | null>(null)
  const [sharing, setSharing] = useState(false)
  const [reauthing, setReauthing] = useState(false)
  const [result, setResult] = useState<FabricShareResult | null>(null)
  const loginSeqRef = useRef(0)
  const loginBusyRef = useRef(false)
  const sharingRef = useRef(false)

  // Directory autocomplete (Graph people search).
  const [suggestions, setSuggestions] = useState<FabricDirectoryPerson[]>([])
  const [showSuggest, setShowSuggest] = useState(false)
  const [searching, setSearching] = useState(false)
  const [activeSuggest, setActiveSuggest] = useState(-1)
  const [directoryError, setDirectoryError] = useState<string | null>(null)
  const [directoryAuth, setDirectoryAuth] = useState<'rayfin' | 'az' | null>(null)
  const [directoryReloadTick, setDirectoryReloadTick] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const searchSeq = useRef(0)

  const busy = sharing || reauthing
  const workspaceId = deployment.workspaceId?.trim() || ''
  const appLabel = deployment.name || deployment.workspaceName
  const appUrl = deployment.hostingUrl || deployment.apiUrl || undefined

  const buildModels = useMemo(
    () => (models ?? []).filter((m) => !sameWorkspace(m.workspaceId, workspaceId)),
    [models, workspaceId]
  )

  useEffect(() => {
    let alive = true
    loginBusyRef.current = false
    setReauthing(false)
    setModels(null)
    void window.api.fabric.projectSemanticModels(project.id).then(
      (m) => {
        if (alive) setModels(m)
      },
      (reason) => {
        if (alive) {
          setModels([])
          toast.error(authErrorMessage(reason, t('share.modelCheck.failed')), {
            title: t('share.modelCheck.title')
          })
        }
      }
    )
    return () => {
      alive = false
      ++loginSeqRef.current
    }
  }, [project.id, workspaceId, toast])

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || busy) return
      // Escape closes the suggestions first, then the dialog.
      if (showSuggest) setShowSuggest(false)
      else onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, onClose, showSuggest])

  // Debounced directory search. The dropdown opens immediately with a spinner so
  // typing feels responsive. Failed lookups still allow entering an email, but
  // explain the failure rather than presenting an auth error as "no matches".
  useEffect(() => {
    const seq = ++searchSeq.current
    const q = draft.trim()
    setDirectoryError(null)
    setDirectoryAuth(null)
    setSuggestions([])
    setActiveSuggest(-1)
    // Spaces are allowed — people search by full name ("Ada Lovelace"). Only a
    // comma/semicolon (explicit email separators) skips the lookup; those are
    // handled as a bulk commit instead.
    if (q.length < 1 || /[,;]/.test(q)) {
      setShowSuggest(false)
      setSearching(false)
      return
    }
    setShowSuggest(true)
    setSearching(true)
    const timer = setTimeout(() => {
      void window.api.fabric
        .directorySearch(q)
        .then((res) => {
          if (seq !== searchSeq.current) return
          if (!res.ok) {
            setDirectoryAuth(res.needsAz ? 'az' : res.needsLogin ? 'rayfin' : null)
            setDirectoryError(authErrorMessage(
              res.error,
              res.needsAz
                ? t('share.directory.signInAzure')
                : res.needsLogin
                  ? t('share.directory.signInFabric')
                  : t('share.directory.failed')
            ))
          }
          const taken = new Set(recipients.map((r) => r.email.toLowerCase()))
          const people = (res.ok ? res.people : []).filter(
            (p) => p.email && !taken.has(p.email.toLowerCase())
          )
          setSuggestions(people)
          setActiveSuggest(people.length ? 0 : -1)
          setSearching(false)
        })
        .catch((reason) => {
          if (seq !== searchSeq.current) return
          setSuggestions([])
          setSearching(false)
          setDirectoryError(
            authErrorMessage(reason, t('share.directory.failed'))
          )
        })
    }, 150)
    return () => {
      clearTimeout(timer)
      ++searchSeq.current
    }
  }, [draft, recipients, directoryReloadTick])

  useEffect(() => {
    if (directoryReloadTick > 0) inputRef.current?.focus()
  }, [directoryReloadTick])

  // Keep the keyboard-highlighted suggestion scrolled into view.
  useEffect(() => {
    if (activeSuggest < 0) return
    const items = listRef.current?.querySelectorAll<HTMLElement>('.share-suggest-item')
    const el = items?.[activeSuggest]
    if (el && typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'nearest' })
  }, [activeSuggest])

  function addRecipients(next: Recipient[]): void {
    if (next.length === 0) return
    setRecipients((prev) => {
      const merged = [...prev]
      for (const r of next) {
        const lower = r.email.toLowerCase()
        if (!merged.some((e) => e.email.toLowerCase() === lower)) merged.push(r)
      }
      return merged
    })
    setDraft('')
  }

  /** Commit free-typed text as recipients. Splits on comma/semicolon/newline;
   * a chunk is only split on spaces when every space-separated part is itself an
   * email, so a typed name ("Ada Lovelace") stays intact rather than becoming two
   * bad chips. */
  function addFromText(raw: string): void {
    const out: Recipient[] = []
    for (const chunk of raw.split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean)) {
      const parts = chunk.split(/\s+/)
      if (parts.length > 1 && parts.every((p) => EMAIL_RE.test(p))) {
        for (const email of parts) out.push({ email })
      } else {
        out.push({ email: chunk })
      }
    }
    addRecipients(out)
  }

  function selectPerson(p: FabricDirectoryPerson): void {
    if (p.email) addRecipients([{ email: p.email, displayName: p.displayName }])
    setSuggestions([])
    setShowSuggest(false)
    setActiveSuggest(-1)
    inputRef.current?.focus()
  }

  function removeRecipient(email: string): void {
    setRecipients((prev) => prev.filter((r) => r.email !== email))
  }

  function onDraftKeyDown(e: React.KeyboardEvent<HTMLInputElement>): void {
    if (showSuggest && suggestions.length) {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        setActiveSuggest((i) => (i + 1) % suggestions.length)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        setActiveSuggest((i) => (i - 1 + suggestions.length) % suggestions.length)
        return
      }
      if (e.key === 'Enter' && activeSuggest >= 0 && !isComposing(e.nativeEvent)) {
        e.preventDefault()
        selectPerson(suggestions[activeSuggest])
        return
      }
    }
    if (isComposing(e.nativeEvent)) return
    if (e.key === 'Enter' || e.key === ',' || e.key === ';') {
      e.preventDefault()
      addFromText(draft)
    } else if (e.key === 'Backspace' && !draft && recipients.length) {
      setRecipients((prev) => prev.slice(0, -1))
    }
  }

  const pendingDraft = draft.trim()
  const validDraft = EMAIL_RE.test(pendingDraft)
  const invalidEmails = recipients.map((r) => r.email).filter((e) => !EMAIL_RE.test(e))
  // A well-formed but not-yet-committed draft counts as a recipient too.
  const effectiveCount = recipients.length + (validDraft ? 1 : 0)
  const canShare = effectiveCount > 0 && invalidEmails.length === 0 && !!workspaceId && !busy

  async function runShare(): Promise<void> {
    if (sharingRef.current) return
    // Fold a valid pending draft into the recipient list before sharing.
    let list = recipients
    if (validDraft && !recipients.some((r) => r.email.toLowerCase() === pendingDraft.toLowerCase())) {
      list = [...recipients, { email: pendingDraft }]
      setRecipients(list)
      setDraft('')
    }
    const emails = list.map((r) => r.email)
    if (emails.length === 0 || invalidEmails.length > 0 || !workspaceId) return
    sharingRef.current = true
    setSharing(true)
    try {
      const res = await window.api.fabric.shareApp(project.id, workspaceId, emails)
      setResult(res)
      if (res.ok) {
        toast.success(t('share.shared', { count: emails.length }), {
          title: t('share.sharedTitle')
        })
      }
    } catch (err) {
      setResult({
        ok: false,
        recipients: [],
        error: authErrorMessage(err, t('share.failed'))
      })
    } finally {
      sharingRef.current = false
      setSharing(false)
    }
  }

  /** Directory recovery is read-only; only an explicit share retry can grant access. */
  async function reauthAndRetry(
    kind: 'rayfin' | 'az',
    target: 'share' | 'directory' = 'share'
  ): Promise<void> {
    if (loginBusyRef.current || sharingRef.current) return
    loginBusyRef.current = true
    const seq = ++loginSeqRef.current
    setReauthing(true)
    try {
      const login =
        kind === 'az' ? await window.api.auth.loginAz() : await window.api.auth.loginRayfin()
      if (seq !== loginSeqRef.current) return
      if (!login.ok) {
        throw new Error(authErrorMessage(login.error, t('signIn.notCompleted')))
      }
      await onSignedIn?.()
      if (seq !== loginSeqRef.current) return
      if (target === 'directory') {
        setDirectoryReloadTick((n) => n + 1)
      } else {
        setResult(null)
        await runShare()
      }
    } catch (reason) {
      if (seq === loginSeqRef.current) {
        toast.error(authErrorMessage(reason, t('signIn.notCompleted')), {
          title: t('signIn.failed')
        })
      }
    } finally {
      if (seq === loginSeqRef.current) {
        loginBusyRef.current = false
        setReauthing(false)
      }
    }
  }

  /** Copy the deployed app's link to the clipboard (to send to recipients). */
  async function copyLink(): Promise<void> {
    if (!appUrl) return
    try {
      await navigator.clipboard.writeText(appUrl)
      toast.success(t('share.linkCopied'), { title: t('actions.copied') })
    } catch {
      toast.error(t('copy.linkFailed'), { title: t('copy.failed') })
    }
  }

  const needsLogin = result && !result.ok && result.needsLogin
  const needsAz = result && !result.ok && result.needsAz
  const globalError = result && !result.ok && result.error && !needsLogin && !needsAz

  return (
    <div className="modal-backdrop" onClick={busy ? undefined : onClose}>
      <div
        className="modal share-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        ref={dialogRef}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2 id={titleId}>{t('share.title')}</h2>
        </div>

        <div className="modal-body">
          <p className="share-intro">
            {buildModels.length > 0 ? (
              <Trans
                t={t}
                i18nKey="share.introBuild"
                count={buildModels.length}
                values={{ app: appLabel }}
                components={{ strong: <strong /> }}
              />
            ) : (
              <Trans
                t={t}
                i18nKey="share.intro"
                values={{ app: appLabel }}
                components={{ strong: <strong /> }}
              />
            )}
          </p>

          <div className="share-field">
            <label className="share-label" htmlFor={`${titleId}-input`}>
              {t('share.people')}
            </label>
            <div className="share-combo">
              <div className="share-chips" onClick={() => inputRef.current?.focus()}>
                {recipients.map((r) => {
                  const bad = !EMAIL_RE.test(r.email)
                  return (
                    <span
                      key={r.email}
                      className={`share-chip${bad ? ' share-chip--bad' : ''}`}
                      title={r.email}
                    >
                      {!bad && <Avatar name={r.displayName} email={r.email} />}
                      <span className="share-chip-name">{r.displayName || r.email}</span>
                      <button
                        type="button"
                        className="share-chip-x"
                        aria-label={t('share.remove', { name: r.displayName || r.email })}
                        onClick={() => removeRecipient(r.email)}
                        disabled={busy}
                      >
                        <Codicon name="close" />
                      </button>
                    </span>
                  )
                })}
                <input
                  id={`${titleId}-input`}
                  ref={inputRef}
                  className="share-chip-input"
                  type="text"
                  autoFocus
                  spellCheck={false}
                  role="combobox"
                  aria-expanded={showSuggest}
                  aria-autocomplete="list"
                  placeholder={recipients.length ? '' : t('share.placeholder')}
                  value={draft}
                  disabled={busy}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={onDraftKeyDown}
                  onBlur={() => {
                    // Commit a fully-typed email on blur; keep partial text so an
                    // accidental blur doesn't create a bad chip.
                    if (validDraft) addFromText(draft)
                    setShowSuggest(false)
                  }}
                />
              </div>
              {showSuggest && (
                <ul className="share-suggest" role="listbox" ref={listRef}>
                  {searching && (
                    <li className="share-suggest-state">
                      <span className="btn-spin" aria-hidden="true" /> {t('share.searching')}
                    </li>
                  )}
                  {!searching &&
                    suggestions.map((p, i) => (
                      <li
                        key={p.id ?? p.email}
                        role="option"
                        aria-selected={i === activeSuggest}
                        className={`share-suggest-item${i === activeSuggest ? ' share-suggest-item--active' : ''}`}
                        onMouseDown={(e) => e.preventDefault()}
                        onMouseEnter={() => setActiveSuggest(i)}
                        onClick={() => selectPerson(p)}
                      >
                        <Avatar name={p.displayName} email={p.email ?? ''} />
                        <span className="share-suggest-text">
                          <span className="share-suggest-name">
                            {highlight(p.displayName || p.email || '', draft)}
                          </span>
                          {p.displayName && p.email && (
                            <span className="share-suggest-mail">{highlight(p.email, draft)}</span>
                          )}
                        </span>
                      </li>
                    ))}
                  {!searching &&
                    suggestions.length === 0 &&
                    (validDraft ? (
                      <li
                        className="share-suggest-item share-suggest-add"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          addFromText(draft)
                          inputRef.current?.focus()
                        }}
                      >
                        <span className="share-avatar share-avatar--add" aria-hidden="true">
                          <Codicon name="add" />
                        </span>
                        <span className="share-suggest-text">
                          <span className="share-suggest-name">
                            {t('share.add', { email: pendingDraft })}
                          </span>
                        </span>
                      </li>
                    ) : !directoryError ? (
                      <li className="share-suggest-state">{t('share.noMatches')}</li>
                    ) : null)}
                </ul>
              )}
            </div>
            {invalidEmails.length > 0 && (
              <span className="share-hint share-hint--bad">
                {t('share.invalid', { emails: invalidEmails.join(', ') })}
              </span>
            )}
            {directoryError && (
              <div className="share-banner share-banner--bad" role="alert">
                <span>{directoryError}</span>
                {directoryAuth && (
                  <button
                    type="button"
                    className="btn btn--sm btn--primary"
                    disabled={busy}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => void reauthAndRetry(directoryAuth, 'directory')}
                  >
                    {reauthing
                      ? t('signIn.busy')
                      : directoryAuth === 'az'
                        ? t('share.searchSignIn.azure')
                        : t('share.searchSignIn.fabric')}
                  </button>
                )}
              </div>
            )}
          </div>

          {/* What the share will grant, so it's transparent before submitting. */}
          <div className="share-targets">
            <div className="share-target">
              <Codicon name="globe" />
              <span className="share-target-main">{deployment.workspaceName}</span>
              <span className="share-target-tag">{t('share.contributor')}</span>
            </div>
            {models === null ? (
              <div className="share-target share-target--muted">{t('share.checkingModels')}</div>
            ) : (
              (models ?? []).map((m) => {
                const build = !sameWorkspace(m.workspaceId, workspaceId)
                return (
                  <div key={`${m.alias}-${m.itemId}`} className="share-target">
                    <Codicon name="database" />
                    <span className="share-target-main">{m.alias}</span>
                    <span className={`share-target-tag${build ? '' : ' share-target-tag--muted'}`}>
                      {build ? t('share.build') : t('share.covered')}
                    </span>
                  </div>
                )
              })
            )}
          </div>

          {needsLogin && (
            <div className="share-banner">
              <span>{t('share.expired')}</span>
              <button
                className="btn btn--sm btn--primary"
                disabled={busy}
                onClick={() => void reauthAndRetry('rayfin')}
              >
                {reauthing ? t('signIn.busy') : t('share.signInRetry')}
              </button>
            </div>
          )}
          {needsAz && (
            <div className="share-banner">
              <span>{t('share.azRequired')}</span>
              <button
                className="btn btn--sm btn--primary"
                disabled={busy}
                onClick={() => void reauthAndRetry('az')}
              >
                {reauthing ? t('signIn.busy') : t('share.azRetry')}
              </button>
            </div>
          )}
          {globalError && (
            <div className="share-banner share-banner--bad" role="alert">{result?.error}</div>
          )}

          {result && result.recipients.length > 0 && (
            <ul className="share-results">
              {result.recipients.map((r) => {
                const app = grantStatus(r.app)
                return (
                  <li key={r.email} className="share-result">
                    <div className="share-result-head">
                      <span className="share-result-email">{r.email}</span>
                    </div>
                    <ul className="share-result-lines">
                      <li className={`share-line share-line--${app.tone}`}>
                        <Codicon name={app.icon} />
                        <span className="share-line-what">{t('share.app')}</span>
                        <span className="share-line-status">{app.label}</span>
                      </li>
                      {r.models.map((m) => {
                        const s = grantStatus(m)
                        return (
                          <li
                            key={`${m.alias}-${m.itemId}`}
                            className={`share-line share-line--${s.tone}`}
                          >
                            <Codicon name={s.icon} />
                            <span className="share-line-what">{m.alias ?? t('share.model')}</span>
                            <span className="share-line-status">{s.label}</span>
                          </li>
                        )
                      })}
                    </ul>
                  </li>
                )
              })}
            </ul>
          )}
        </div>

        <div className="modal-footer">
          {result?.ok && appUrl && (
            <button className="btn btn--ghost share-copy-link" onClick={() => void copyLink()}>
              <Codicon name="link" /> {t('copy.link')}
            </button>
          )}
          <button className="btn btn--ghost" onClick={onClose} disabled={busy}>
            {result?.ok ? t('actions.done') : t('actions.cancel')}
          </button>
          <button className="btn btn--primary" onClick={() => void runShare()} disabled={!canShare}>
            {sharing ? (
              <span className="btn-busy">
                <span className="btn-spin" aria-hidden="true" />
                {t('share.sharing')}
              </span>
            ) : result ? (
              t('share.again')
            ) : (
              t('share.share')
            )}
          </button>
        </div>
      </div>
    </div>
  )
}
