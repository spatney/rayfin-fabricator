import { useId, useState, type JSX } from 'react'
import { GITHUB_DEFAULT_HOST } from '@shared/ipc'
import { useTranslation } from '../../i18n'

/**
 * A GitHub host as typed (`contoso.ghe.com`, `https://Contoso.ghe.com/`),
 * lowercase, when Fabricator can use it: github.com, or a GitHub Enterprise
 * Cloud host with data residency (`<name>.ghe.com`). The backend checks the same.
 */
export function normalizeGithubHost(input: string): string | null {
  const host = input
    .trim()
    .toLowerCase()
    .replace(/^https:\/\//, '')
    .replace(/\/+$/, '')
  if (host === GITHUB_DEFAULT_HOST) return host
  return /^(?!-)[a-z0-9-]{1,63}(?<!-)\.ghe\.com$/.test(host) ? host : null
}

/** How an account reads in a list: its login, with its host when that isn't github.com. */
export function githubAccountLabel(account: { login: string; host?: string }): string {
  return account.host && account.host !== GITHUB_DEFAULT_HOST
    ? `${account.login} (${account.host})`
    : account.login
}

interface Props {
  disabled?: boolean
  /** Sign in on `host` (already checked). */
  onSubmit: (host: string) => void
  onCancel: () => void
}

/**
 * Where to sign in to another GitHub account: github.com, or a GitHub
 * Enterprise host such as `contoso.ghe.com`.
 */
export default function GithubHostForm({
  disabled = false,
  onSubmit,
  onCancel
}: Props): JSX.Element {
  const { t } = useTranslation('accounts')
  const id = useId()
  const [input, setInput] = useState(GITHUB_DEFAULT_HOST)
  const host = normalizeGithubHost(input)
  const showError = !host && input.trim() !== ''
  return (
    // Not a <form>: these fields sit inside other forms, such as New project's.
    <div className="gh-host">
      <label className="gh-repo-label" htmlFor={id}>
        {t('githubHost.label')}
      </label>
      <div className="gh-host-row">
        <input
          id={id}
          className="field-input"
          value={input}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          autoFocus
          disabled={disabled}
          placeholder="github.com"
          aria-invalid={showError ? true : undefined}
          aria-describedby={`${id}-hint`}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              if (host) onSubmit(host)
            } else if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              onCancel()
            }
          }}
        />
        <button
          type="button"
          className="btn btn--sm"
          disabled={disabled || !host}
          onClick={() => host && onSubmit(host)}
        >
          {t('githubHost.signIn')}
        </button>
        <button type="button" className="link-btn" disabled={disabled} onClick={onCancel}>
          {t('githubHost.cancel')}
        </button>
      </div>
      <span
        id={`${id}-hint`}
        className={showError ? 'field-hint field-hint--warn' : 'field-hint'}
        role={showError ? 'alert' : undefined}
      >
        {showError ? t('githubHost.invalid') : t('githubHost.hint')}
      </span>
    </div>
  )
}
