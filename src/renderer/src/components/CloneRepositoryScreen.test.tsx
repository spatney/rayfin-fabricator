import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type {
  CloneProvider,
  CloneRepo,
  CloneReposResult,
  GithubStatus,
  ProcResult
} from '@shared/ipc'
import { OverlayProvider } from '../overlay'
import CloneRepositoryScreen from './CloneRepositoryScreen'
import AppPickerScreen from './AppPickerScreen'
import { deferred } from '../../test/deferred'

/**
 * Guards the Clone-from-GitHub flow's state machine: gh-missing -> Install,
 * signed-out -> Sign in, signed-in -> stable repository loading -> clone.
 */

type CloneApi = {
  accounts: ReturnType<typeof vi.fn>
  azure: ReturnType<typeof vi.fn>
  status: ReturnType<typeof vi.fn>
  login: ReturnType<typeof vi.fn>
  listRepos: ReturnType<typeof vi.fn>
  clone: ReturnType<typeof vi.fn>
  listAzureRepos: ReturnType<typeof vi.fn>
  selectApps: ReturnType<typeof vi.fn>
}

function makeRepo(overrides: Partial<CloneRepo> = {}): CloneRepo {
  return {
    nameWithOwner: 'octocat/alpha-app',
    name: 'alpha-app',
    description: 'First app',
    isPrivate: false,
    isFork: false,
    primaryLanguage: 'TypeScript',
    ...overrides
  }
}

function installApi(overrides: Partial<CloneApi>): CloneApi {
  const api: CloneApi = {
    accounts: vi.fn(async () => {
      const status = await window.api.github.status()
      return {
        ghInstalled: status.ghInstalled,
        accounts: status.signedIn
          ? [
              {
                id: status.user,
                login: status.user,
                host: 'github.com',
                active: true,
                signedIn: true
              }
            ]
          : []
      }
    }),
    azure: vi.fn().mockResolvedValue({ azInstalled: false, accounts: [] }),
    status: vi.fn(() => Promise.resolve({ ghInstalled: true, signedIn: false })),
    login: vi.fn(() => Promise.resolve({ ok: true })),
    listRepos: vi.fn(() => Promise.resolve({ ok: true, repos: [] })),
    clone: vi.fn(() => Promise.resolve({ choices })),
    listAzureRepos: vi.fn(() => Promise.resolve({ ok: true, repos: [] })),
    selectApps: vi.fn(() => Promise.resolve({ ok: true })),
    ...overrides
  }
  ;(window as unknown as { api: unknown }).api = {
    github: api,
    accounts: { azure: api.azure },
    repositories: { clone: api.clone, listAzureRepos: api.listAzureRepos },
    projects: { selectApps: api.selectApps },
    doctor: { install: vi.fn(() => Promise.resolve({ ok: true, requiresRelaunch: true })) },
    onProcLog: vi.fn(() => () => {}),
    relaunch: vi.fn(() => Promise.resolve()),
    openExternal: vi.fn(() => Promise.resolve())
  }
  return api
}

function renderScreen(provider: CloneProvider | null = 'github') {
  const onCancel = vi.fn()
  const onChoose = vi.fn()
  const onManageAccounts = vi.fn()
  render(
    <OverlayProvider>
      <CloneRepositoryScreen
        workspaceRoot="C:\workspace"
        accountsOpen={false}
        onManageAccounts={onManageAccounts}
        onCancel={onCancel}
        onChoose={onChoose}
      />
    </OverlayProvider>
  )
  if (provider)
    fireEvent.click(
      screen.getByRole('button', { name: provider === 'github' ? /^GitHub/ : /^Azure DevOps/ })
    )
  return { onCancel, onChoose, onManageAccounts }
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  delete (window as unknown as { api?: unknown }).api
})

describe('From repo', () => {
  it('starts without contacting either provider and accepts a public fork with no CLI', async () => {
    const api = installApi({
      status: vi.fn().mockResolvedValue({ ghInstalled: false, signedIn: false })
    })
    const { onChoose } = renderScreen(null)
    expect(api.accounts).not.toHaveBeenCalled()
    expect(api.azure).not.toHaveBeenCalled()
    const url = 'https://github.com/octocat/public-fork'
    fireEvent.change(screen.getByLabelText('Paste a repository link'), { target: { value: url } })
    await screen.findByRole('button', { name: 'Install GitHub CLI' })
    fireEvent.click(screen.getByRole('button', { name: 'Clone and review' }))
    await waitFor(() => expect(onChoose).toHaveBeenCalledWith(choices))
    expect(api.clone).toHaveBeenCalledWith(
      'github',
      url,
      expect.objectContaining({ account: undefined })
    )
    expect(api.login).not.toHaveBeenCalled()
    expect(api.listRepos).not.toHaveBeenCalled()
    expect(api.azure).not.toHaveBeenCalled()
  })

  it('never uses a stale list or the default github.com sign-in on an enterprise host', async () => {
    const old = deferred<CloneReposResult>()
    const api = installApi({
      accounts: vi.fn().mockResolvedValue({
        ghInstalled: true,
        accounts: [
          { id: 'octo', login: 'octo', host: 'github.com', active: true, signedIn: true },
          {
            id: 'octo@contoso.ghe.com',
            login: 'octo',
            host: 'contoso.ghe.com',
            active: true,
            signedIn: true
          }
        ]
      }),
      status: vi.fn().mockResolvedValue({ ghInstalled: true, signedIn: true, user: 'octo' }),
      listRepos: vi
        .fn()
        .mockReturnValueOnce(old.promise)
        .mockResolvedValue({
          ok: true,
          repos: [
            makeRepo({
              nameWithOwner: 'octo/work',
              url: 'https://contoso.ghe.com/octo/work',
              isFork: true
            })
          ]
        })
    })
    renderScreen()
    const select = await screen.findByLabelText('GitHub account')
    fireEvent.change(select, { target: { value: 'octo@contoso.ghe.com' } })
    fireEvent.click(await screen.findByRole('button', { name: /octo\/work/ }))
    await act(async () => old.resolve({ ok: true, repos: [makeRepo()] }))
    expect(screen.queryByText('octocat/alpha-app')).toBeNull()
    expect(api.listRepos).toHaveBeenLastCalledWith('octo@contoso.ghe.com', 1)
    expect(screen.getByText('Fork')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Clone and review' }))
    await waitFor(() =>
      expect(api.clone).toHaveBeenCalledWith(
        'github',
        'https://contoso.ghe.com/octo/work',
        expect.objectContaining({ account: 'octo@contoso.ghe.com' })
      )
    )
  })

  it('offers a matching local checkout or a distinct folder without overwriting an existing one', async () => {
    const api = installApi({
      clone: vi
        .fn()
        .mockResolvedValueOnce({
          conflict: { folder: 'tools', matching: true, suggestion: 'tools-2' }
        })
        .mockResolvedValue({ choices })
    })
    const { onChoose } = renderScreen(null)
    fireEvent.change(screen.getByLabelText('Paste a repository link'), {
      target: { value: 'https://dev.azure.com/org/p/_git/tools' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Clone and review' }))
    const reuse = await screen.findByRole('button', { name: 'Review the local copy instead' })
    expect((screen.getByLabelText('New folder name') as HTMLInputElement).value).toBe('tools-2')
    fireEvent.click(reuse)
    await waitFor(() => expect(onChoose).toHaveBeenCalledOnce())
    expect(api.clone).toHaveBeenLastCalledWith(
      'azureDevOps',
      expect.any(String),
      expect.objectContaining({ folder: 'tools', useExisting: true })
    )
  })

  it('uses the selected Azure tenant for both the organization list and checkout', async () => {
    const identity = { user: 'dev@example.invalid', subscription: 'sub', tenant: 'tenant' }
    const url = 'https://dev.azure.com/org/A/_git/demo'
    const api = installApi({
      azure: vi
        .fn()
        .mockResolvedValue({ azInstalled: true, accounts: [{ ...identity, active: true }] }),
      listAzureRepos: vi
        .fn()
        .mockResolvedValue({ ok: true, repos: [makeRepo({ nameWithOwner: 'A/demo', url })] })
    })
    renderScreen('azureDevOps')
    await screen.findByText(/dev@example.invalid/)
    fireEvent.change(screen.getByLabelText('Organization'), { target: { value: 'org' } })
    fireEvent.click(screen.getByRole('button', { name: 'List repositories' }))
    fireEvent.click(await screen.findByRole('button', { name: /A\/demo/ }))
    expect(api.listAzureRepos).toHaveBeenCalledWith('org', '', identity)
    fireEvent.click(screen.getByRole('button', { name: 'Clone and review' }))
    await waitFor(() =>
      expect(api.clone).toHaveBeenCalledWith(
        'azureDevOps',
        url,
        expect.objectContaining({ azureAccount: identity })
      )
    )
  })
})

describe('Clone from GitHub', () => {
  it('keeps a picker-shaped loading state while the initial GitHub check is pending', async () => {
    const status = deferred<GithubStatus>()
    installApi({ status: vi.fn(() => status.promise) })
    renderScreen()

    expect(screen.getByLabelText('Checking GitHub connection')).toBeTruthy()
    expect(screen.getByText('Preparing your GitHub repositories')).toBeTruthy()
    expect(screen.queryByText('No repositories match your filter.')).toBeNull()
    const manual = screen.getByLabelText('Paste a repository link') as HTMLInputElement
    expect(manual.disabled).toBe(false)
    fireEvent.change(manual, { target: { value: 'octocat/alpha-app' } })
    expect(manual.value).toBe('octocat/alpha-app')

    await act(async () => {
      status.resolve({ ghInstalled: true, signedIn: false })
    })

    expect(await screen.findByRole('button', { name: 'Sign in with GitHub' })).toBeTruthy()
  })

  it('offers to install the GitHub CLI when it is missing', async () => {
    installApi({ status: vi.fn(() => Promise.resolve({ ghInstalled: false, signedIn: false })) })
    renderScreen()

    expect(await screen.findByRole('button', { name: 'Install GitHub CLI' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Sign in with GitHub' })).toBeNull()
  })

  it('prompts sign-in when gh is installed but signed out', async () => {
    installApi({ status: vi.fn(() => Promise.resolve({ ghInstalled: true, signedIn: false })) })
    renderScreen()

    expect(await screen.findByRole('button', { name: 'Sign in with GitHub' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Install GitHub CLI' })).toBeNull()
  })

  it('shows repository skeletons instead of a false empty list while repositories load', async () => {
    const repos = deferred<CloneReposResult>()
    installApi({
      status: vi.fn(() => Promise.resolve({ ghInstalled: true, signedIn: true, user: 'octocat' })),
      listRepos: vi.fn(() => repos.promise)
    })
    renderScreen()

    expect(await screen.findByText('Loading your repositories...')).toBeTruthy()
    expect(screen.queryByText('No repositories match your filter.')).toBeNull()
    expect((screen.getByPlaceholderText('Filter repositories') as HTMLInputElement).disabled).toBe(
      true
    )

    await act(async () => {
      repos.resolve({ ok: true, repos: [makeRepo()] })
    })

    expect(await screen.findByRole('button', { name: /alpha-app/ })).toBeTruthy()
  })

  it('keeps a failed repository request retryable', async () => {
    const api = installApi({
      status: vi.fn(() => Promise.resolve({ ghInstalled: true, signedIn: true, user: 'octocat' })),
      listRepos: vi
        .fn()
        .mockResolvedValueOnce({
          ok: false,
          error: 'GitHub did not return repositories.',
          repos: []
        })
        .mockResolvedValueOnce({ ok: true, repos: [makeRepo()] })
    })
    renderScreen()

    expect(await screen.findByText('GitHub did not return repositories.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))

    expect(await screen.findByText('Loading your repositories...')).toBeTruthy()
    expect(await screen.findByRole('button', { name: /alpha-app/ })).toBeTruthy()
    expect(api.listRepos).toHaveBeenCalledTimes(2)
  })

  it('renders repositories in pages so a large account does not block the picker', async () => {
    const repos = Array.from({ length: 45 }, (_, index) => {
      const number = String(index + 1).padStart(2, '0')
      return makeRepo({
        nameWithOwner: `octocat/repo-${number}`,
        name: `repo-${number}`
      })

      it('keeps the filter when fetching the next page of accessible organization repositories', async () => {
        const api = installApi({
          status: vi.fn().mockResolvedValue({ ghInstalled: true, signedIn: true, user: 'octo' }),
          listRepos: vi
            .fn()
            .mockResolvedValueOnce({ ok: true, repos: [makeRepo()], hasMore: true })
            .mockResolvedValueOnce({
              ok: true,
              repos: [makeRepo({ nameWithOwner: 'org/finance' })]
            })
        })
        renderScreen()
        await screen.findByText('octocat/alpha-app')
        fireEvent.change(screen.getByLabelText('Filter repositories'), {
          target: { value: 'finance' }
        })
        fireEvent.click(screen.getByRole('button', { name: 'Load more repositories' }))
        expect(await screen.findByText('org/finance')).toBeTruthy()
        expect(api.listRepos).toHaveBeenLastCalledWith('octo', 2)
        expect(screen.queryByText('octocat/alpha-app')).toBeNull()
      })
    })
    installApi({
      status: vi.fn(() => Promise.resolve({ ghInstalled: true, signedIn: true, user: 'octocat' })),
      listRepos: vi.fn(() => Promise.resolve({ ok: true, repos }))
    })
    renderScreen()

    expect(await screen.findByRole('button', { name: /repo-01/ })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /repo-45/ })).toBeNull()
    expect(screen.getByText('Showing 40 of 45 repositories')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Show 5 more' }))

    expect(screen.getByRole('button', { name: /repo-45/ })).toBeTruthy()
  })

  it('lists the user repos, filters them, and clones the selected one', async () => {
    const api = installApi({
      status: vi.fn(() => Promise.resolve({ ghInstalled: true, signedIn: true, user: 'octocat' })),
      listRepos: vi.fn(() =>
        Promise.resolve({
          ok: true,
          repos: [
            makeRepo({ isPrivate: true }),
            makeRepo({
              nameWithOwner: 'octocat/beta-tool',
              name: 'beta-tool',
              description: 'Second thing',
              primaryLanguage: 'Rust'
            })
          ]
        })
      )
    })
    const { onChoose } = renderScreen()

    expect(await screen.findByRole('button', { name: /alpha-app/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /beta-tool/ })).toBeTruthy()
    expect(api.listRepos).toHaveBeenCalledTimes(1)

    fireEvent.change(screen.getByPlaceholderText('Filter repositories'), {
      target: { value: 'beta' }
    })
    expect(screen.queryByRole('button', { name: /alpha-app/ })).toBeNull()
    expect(screen.getByRole('button', { name: /beta-tool/ })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /beta-tool/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Clone and review' }))

    await waitFor(() =>
      expect(api.clone).toHaveBeenCalledWith(
        'github',
        'octocat/beta-tool',
        expect.objectContaining({ account: 'octocat' })
      )
    )
    await waitFor(() => expect(onChoose).toHaveBeenCalledWith(choices))
  })

  it('marks only the selected repository with a checkmark', async () => {
    installApi({
      status: vi.fn(() => Promise.resolve({ ghInstalled: true, signedIn: true, user: 'octocat' })),
      listRepos: vi.fn(() =>
        Promise.resolve({
          ok: true,
          repos: [makeRepo(), makeRepo({ nameWithOwner: 'octocat/beta-tool', name: 'beta-tool' })]
        })
      )
    })
    renderScreen()

    const repo = await screen.findByRole('button', { name: /alpha-app/ })
    expect(repo.querySelector('.clone-repo-selected')).toBeNull()

    fireEvent.click(repo)

    expect(repo.classList.contains('clone-repo--active')).toBe(true)
    expect(repo.querySelector('.clone-repo-selected')).not.toBeNull()
    // The unselected repo has no checkmark.
    expect(
      screen.getByRole('button', { name: /beta-tool/ }).querySelector('.clone-repo-selected')
    ).toBeNull()
  })

  it('reports download progress and discovery without suggesting npm has run', async () => {
    const logs = new Set<(event: { channel: string; data: string }) => void>()
    const cloneCall = deferred<{ choices: typeof choices }>()
    installApi({
      status: vi.fn(() => Promise.resolve({ ghInstalled: true, signedIn: true, user: 'octocat' })),
      listRepos: vi.fn(() => Promise.resolve({ ok: true, repos: [makeRepo()] })),
      clone: vi.fn(() => cloneCall.promise)
    })
    // Capture the streamed-log subscriber so the test can drive phase markers.
    ;(
      window as unknown as {
        api: { onProcLog: (cb: (event: { channel: string; data: string }) => void) => () => void }
      }
    ).api.onProcLog = (cb) => {
      logs.add(cb)
      return () => logs.delete(cb)
    }

    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: /alpha-app/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Clone and review' }))
    expect(await screen.findByText('Cloning repository')).toBeTruthy()
    await act(async () => {
      logs.forEach((emit) => emit({ channel: 'clone:project', data: 'Receiving objects: 67%\n' }))
    })
    expect(screen.getByText('67%')).toBeTruthy()
    await act(async () => {
      logs.forEach((emit) => emit({ channel: 'clone:project', data: 'Verifying Rayfin apps…\n' }))
    })
    expect(screen.getByText('Looking for Rayfin apps')).toBeTruthy()
    expect(screen.queryByText('Installing dependencies')).toBeNull()
    await act(async () => {
      cloneCall.resolve({ choices })
    })
  })

  it('stops a clone that takes too long, and goes back to the form as it was filled in', async () => {
    const cloneCall = deferred<{ cancelled: true }>()
    const api = installApi({
      status: vi.fn(() => Promise.resolve({ ghInstalled: true, signedIn: true, user: 'octocat' })),
      listRepos: vi.fn(() => Promise.resolve({ ok: true, repos: [makeRepo()] })),
      clone: vi.fn(() => cloneCall.promise)
    })
    const cancelClone = vi.fn(() => Promise.resolve())
    Object.assign(window.api.repositories, { cancelClone })
    const { onCancel, onChoose } = renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: /alpha-app/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Clone and review' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Stop cloning' }))
    expect(cancelClone).toHaveBeenCalledOnce()
    expect(screen.getByText('Stopping and cleaning up')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Stop cloning' }) as HTMLButtonElement).disabled).toBe(
      true
    )

    await act(async () => cloneCall.resolve({ cancelled: true }))
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('button', { name: /alpha-app/ }).getAttribute('aria-pressed')).toBe(
      'true'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Clone and review' }))
    await waitFor(() => expect(api.clone).toHaveBeenCalledTimes(2))
    expect(onCancel).not.toHaveBeenCalled()
    expect(onChoose).not.toHaveBeenCalled()
  })

  it('never clones once it’s stopped while the account is still being checked', async () => {
    const checked = deferred<{ ghInstalled: boolean; signedIn: boolean; user: string }>()
    const api = installApi({
      status: vi.fn(() => Promise.resolve({ ghInstalled: true, signedIn: true, user: 'octocat' })),
      listRepos: vi.fn(() => Promise.resolve({ ok: true, repos: [makeRepo()] }))
    })
    Object.assign(window.api.repositories, { cancelClone: vi.fn(() => Promise.resolve(false)) })
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: /alpha-app/ }))
    vi.mocked(window.api.github.status).mockReturnValueOnce(checked.promise)
    fireEvent.click(screen.getByRole('button', { name: 'Clone and review' }))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Stop cloning' }))
    })
    await act(async () => checked.resolve({ ghInstalled: true, signedIn: true, user: 'octocat' }))
    expect(api.clone).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Clone and review' })).toBeTruthy()
  })

  it.each([
    ['says nothing of a clone that fails as it’s stopped', true],
    ['goes on when it can’t be stopped, and says how that ends', false]
  ])('%s', async (_what, stops) => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const cloneCall = deferred<{ error: string }>()
    installApi({
      status: vi.fn(() => Promise.resolve({ ghInstalled: true, signedIn: true, user: 'octocat' })),
      listRepos: vi.fn(() => Promise.resolve({ ok: true, repos: [makeRepo()] })),
      clone: vi.fn(() => cloneCall.promise)
    })
    const cancelClone = vi.fn(() => (stops ? Promise.resolve(true) : Promise.reject(new Error('ipc closed'))))
    Object.assign(window.api.repositories, { cancelClone })
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: /alpha-app/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Clone and review' }))
    const stop = (await screen.findByRole('button', { name: 'Stop cloning' })) as HTMLButtonElement
    await act(async () => {
      fireEvent.click(stop)
    })
    expect(stop.disabled).toBe(stops)
    await act(async () => cloneCall.resolve({ error: 'The connection was reset.' }))
    expect(screen.queryByRole('alert')?.textContent ?? '').toContain(stops ? '' : 'The connection was reset.')
    expect(Boolean(screen.queryByRole('alert'))).toBe(!stops)
    logged.mockRestore()
  })

  it.each(['failed result', 'rejected IPC'])(
    'preserves the actual GitHub login error from a %s',
    async (failure) => {
      const login = vi.fn()
      if (failure === 'failed result') {
        login.mockResolvedValue({ ok: false, exitCode: 1, error: 'Credential helper failed' })
      } else {
        login.mockRejectedValue('Credential helper failed')
      }
      installApi({ login })
      renderScreen()
      fireEvent.click(await screen.findByRole('button', { name: 'Sign in with GitHub' }))

      expect((await screen.findByRole('alert')).textContent).toContain('Credential helper failed')
      expect(screen.queryByText('Waiting for GitHub sign-in')).toBeNull()
      expect(
        (screen.getByRole('button', { name: 'Sign in with GitHub' }) as HTMLButtonElement).disabled
      ).toBe(false)
    }
  )

  it('does not open duplicate terminals while starting sign-in', async () => {
    const pending = deferred<ProcResult>()
    const api = installApi({ login: vi.fn(() => pending.promise) })
    renderScreen()
    const button = await screen.findByRole('button', { name: 'Sign in with GitHub' })
    fireEvent.click(button)
    fireEvent.click(button)
    expect(api.login).toHaveBeenCalledTimes(1)
    expect(
      (screen.getByRole('button', { name: 'Opening sign-in…' }) as HTMLButtonElement).disabled
    ).toBe(true)
    await act(async () => pending.resolve({ ok: false, exitCode: 1, error: 'Cancelled' }))
  })

  it('stops polling and shows rejected status checks instead of waiting forever', async () => {
    vi.useFakeTimers()
    const api = installApi({
      status: vi
        .fn()
        .mockResolvedValueOnce({ ghInstalled: true, signedIn: false })
        .mockRejectedValueOnce('GitHub verification disconnected')
    })
    renderScreen()
    await act(async () => {})
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Sign in with GitHub' }))
    )
    await act(async () => vi.advanceTimersByTimeAsync(2000))

    expect(screen.getByRole('alert').textContent).toContain('GitHub verification disconnected')
    expect(screen.queryByText('Waiting for GitHub sign-in')).toBeNull()
    await act(async () => vi.advanceTimersByTimeAsync(10_000))
    expect(api.status).toHaveBeenCalledTimes(2)
  })

  it('serializes slow polling checks and stops after live sign-in succeeds', async () => {
    vi.useFakeTimers()
    const pending = deferred<GithubStatus>()
    const api = installApi({
      status: vi
        .fn()
        .mockResolvedValueOnce({ ghInstalled: true, signedIn: false })
        .mockReturnValueOnce(pending.promise)
    })
    renderScreen()
    await act(async () => {})
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Sign in with GitHub' }))
    )
    await act(async () => vi.advanceTimersByTimeAsync(10_000))
    expect(api.status).toHaveBeenCalledTimes(2)
    await act(async () => pending.resolve({ ghInstalled: true, signedIn: true, user: 'octocat' }))
    await act(async () => vi.advanceTimersByTimeAsync(6000))
    expect(api.status).toHaveBeenCalledTimes(2)
    expect(screen.getByText('Connected as octocat')).toBeTruthy()
  })

  it('ignores a late successful poll after sign-in waiting is cancelled', async () => {
    vi.useFakeTimers()
    const pending = deferred<GithubStatus>()
    const api = installApi({
      status: vi
        .fn()
        .mockResolvedValueOnce({ ghInstalled: true, signedIn: false })
        .mockReturnValueOnce(pending.promise)
    })
    renderScreen()
    await act(async () => {})
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Sign in with GitHub' }))
    )
    await act(async () => vi.advanceTimersByTimeAsync(2000))
    const panel = screen.getByText('Waiting for GitHub sign-in').closest('section') as HTMLElement
    fireEvent.click(within(panel).getByRole('button', { name: 'Cancel' }))
    await act(async () => pending.resolve({ ghInstalled: true, signedIn: true, user: 'octocat' }))

    expect(screen.getByRole('button', { name: 'Sign in with GitHub' })).toBeTruthy()
    expect(screen.queryByText('Connected as octocat')).toBeNull()
    expect(api.listRepos).not.toHaveBeenCalled()
  })

  it('ends waiting with recovery guidance when no sign-in is detected before the deadline', async () => {
    vi.useFakeTimers()
    installApi({})
    renderScreen()
    await act(async () => {})
    await act(async () =>
      fireEvent.click(screen.getByRole('button', { name: 'Sign in with GitHub' }))
    )
    vi.setSystemTime(Date.now() + 10 * 60 * 1000)
    await act(async () => vi.advanceTimersByTimeAsync(2000))

    expect(screen.getByRole('alert').textContent).toContain('GitHub sign-in was not detected')
    expect(screen.getByRole('button', { name: 'Sign in with GitHub' })).toBeTruthy()
  })

  it('revalidates auth before cloning and does not clone after credentials expire', async () => {
    const api = installApi({
      status: vi
        .fn()
        .mockResolvedValueOnce({ ghInstalled: true, signedIn: true, user: 'octocat' })
        .mockResolvedValue({ ghInstalled: true, signedIn: false }),
      listRepos: vi.fn().mockResolvedValue({ ok: true, repos: [makeRepo()] })
    })
    const { onChoose } = renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: /alpha-app/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Clone and review' }))

    await screen.findByRole('button', { name: 'Sign in with GitHub' })
    expect(api.clone).not.toHaveBeenCalled()
    expect(onChoose).not.toHaveBeenCalled()
    expect(screen.queryByText('Connected as octocat')).toBeNull()
  })

  it('rechecks sign-in after a repository request fails', async () => {
    const api = installApi({
      status: vi
        .fn()
        .mockResolvedValueOnce({ ghInstalled: true, signedIn: true, user: 'octocat' })
        .mockResolvedValue({ ghInstalled: true, signedIn: false }),
      listRepos: vi.fn().mockResolvedValue({ ok: false, repos: [], error: 'Not logged in' })
    })
    renderScreen()
    await screen.findByRole('button', { name: 'Sign in with GitHub' })
    expect(api.status).toHaveBeenCalledTimes(2)
    expect(screen.queryByText('Connected as octocat')).toBeNull()
  })

  it.each(['failed result', 'rejected IPC'])(
    'rechecks sign-in after a clone %s and retains the failure message',
    async (failure) => {
      const clone = vi.fn()
      if (failure === 'failed result')
        clone.mockResolvedValue({ ok: false, error: 'GitHub session expired' })
      else clone.mockRejectedValue('GitHub session expired')
      const api = installApi({
        status: vi
          .fn()
          .mockResolvedValueOnce({ ghInstalled: true, signedIn: true, user: 'octocat' })
          .mockResolvedValueOnce({ ghInstalled: true, signedIn: true, user: 'octocat' })
          .mockResolvedValue({ ghInstalled: true, signedIn: false }),
        listRepos: vi.fn().mockResolvedValue({ ok: true, repos: [makeRepo()] }),
        clone
      })
      const { onChoose } = renderScreen()
      fireEvent.click(await screen.findByRole('button', { name: /alpha-app/ }))
      fireEvent.click(screen.getByRole('button', { name: 'Clone and review' }))

      await screen.findByRole('button', { name: 'Sign in with GitHub' })
      expect(screen.getByRole('alert').textContent).toContain('GitHub session expired')
      expect(api.status).toHaveBeenCalledTimes(3)
      expect(screen.queryByText('Connected as octocat')).toBeNull()
      expect(onChoose).not.toHaveBeenCalled()
    }
  )

  it('keeps a verified GitHub account and repository selected after a clone permission failure', async () => {
    const api = installApi({
      status: vi.fn().mockResolvedValue({ ghInstalled: true, signedIn: true, user: 'octocat' }),
      listRepos: vi.fn().mockResolvedValue({ ok: true, repos: [makeRepo()] }),
      clone: vi.fn().mockResolvedValue({ ok: false, error: 'Repository permission denied' })
    })
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: /alpha-app/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Clone and review' }))

    expect((await screen.findByRole('alert')).textContent).toContain('Repository permission denied')
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: 'Clone and review' }) as HTMLButtonElement).disabled
      ).toBe(false)
    )
    expect(api.status).toHaveBeenCalledTimes(3)
    expect(screen.getByText('Connected as octocat')).toBeTruthy()
    expect(
      screen.getByRole('button', { name: /alpha-app/ }).classList.contains('clone-repo--active')
    ).toBe(true)
    expect(screen.queryByRole('button', { name: 'Sign in with GitHub' })).toBeNull()
  })

  it('shows rejected GitHub CLI installation errors and releases the install button', async () => {
    installApi({ status: vi.fn().mockResolvedValue({ ghInstalled: false, signedIn: false }) })
    vi.mocked(window.api.doctor.install).mockRejectedValueOnce('Installer could not start')
    renderScreen()
    fireEvent.click(await screen.findByRole('button', { name: 'Install GitHub CLI' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Installer could not start')
    expect(
      (screen.getByRole('button', { name: 'Install GitHub CLI' }) as HTMLButtonElement).disabled
    ).toBe(false)
  })
})

const choices = {
  id: 'checkout',
  root: 'C:\\workspace\\collection',
  cloned: true,
  apps: [
    { path: '.', name: 'Home', known: false },
    { path: 'apps/east', name: 'Sales', known: false },
    { path: 'apps/west', name: 'Sales', known: false }
  ]
}

describe('Clone from Azure DevOps', () => {
  const url = 'https://dev.azure.com/contoso/Tools/_git/collection'

  it('can clone a URL without either CLI and hands the checkout to the picker instead of opening', async () => {
    const api = installApi({ clone: vi.fn().mockResolvedValue({ choices }) })
    const { onChoose } = renderScreen(null)
    fireEvent.change(screen.getByLabelText('Paste a repository link'), {
      target: { value: ` ${url} ` }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Clone and review' }))
    await waitFor(() => expect(onChoose).toHaveBeenCalledWith(choices))
    expect(api.clone).toHaveBeenCalledWith(
      'azureDevOps',
      url,
      expect.objectContaining({ useExisting: false })
    )
    expect(api.status).not.toHaveBeenCalled()
    expect(api.listAzureRepos).not.toHaveBeenCalled()
    expect(api.selectApps).not.toHaveBeenCalled()
  })

  it('ignores results from the previous project, then clones the selected repository URL', async () => {
    const first = deferred<CloneReposResult>()
    const api = installApi({
      listAzureRepos: vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockResolvedValue({
          ok: true,
          repos: [makeRepo({ nameWithOwner: 'Tools/collection', url })]
        })
    })
    const { onChoose } = renderScreen('azureDevOps')
    fireEvent.change(screen.getByLabelText('Organization'), { target: { value: 'contoso' } })
    const project = screen.getByLabelText('Azure DevOps project')
    fireEvent.change(project, { target: { value: 'Other' } })
    fireEvent.click(screen.getByRole('button', { name: 'List repositories' }))
    fireEvent.change(project, { target: { value: 'Tools' } })
    fireEvent.click(screen.getByRole('button', { name: 'List repositories' }))
    fireEvent.click(await screen.findByRole('button', { name: /Tools\/collection/ }))
    await act(async () => first.resolve({ ok: true, repos: [makeRepo()] }))
    expect(screen.queryByText('octocat/alpha-app')).toBeNull()
    expect(api.listAzureRepos).toHaveBeenLastCalledWith('contoso', 'Tools', undefined)
    fireEvent.click(screen.getByRole('button', { name: 'Clone and review' }))
    await waitFor(() => expect(onChoose).toHaveBeenCalledOnce())
    expect(api.clone).toHaveBeenCalledWith(
      'azureDevOps',
      url,
      expect.objectContaining({ useExisting: false })
    )
    expect(api.status).not.toHaveBeenCalled()
  })
})

describe('Choose apps', () => {
  it('requires a deliberate open even for the only app in a fresh checkout', async () => {
    const api = installApi({})
    const onOpened = vi.fn()
    const single = {
      ...choices,
      apps: [choices.apps[1]],
      repository: 'https://github.com/owner/repo.git'
    }
    render(
      <OverlayProvider>
        <AppPickerScreen
          choices={single}
          onCancel={vi.fn()}
          onOpened={onOpened}
          onAdded={vi.fn()}
        />
      </OverlayProvider>
    )
    expect(screen.getByText(single.repository)).toBeTruthy()
    expect(screen.getByText('apps/east')).toBeTruthy()
    expect(api.selectApps).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Trust and open' }))
    await waitFor(() => expect(onOpened).toHaveBeenCalledOnce())
    expect(api.selectApps).toHaveBeenCalledWith('checkout', ['apps/east'])
  })

  it('preserves selections across filters, adds just those apps and never opens one', async () => {
    const api = installApi({ selectApps: vi.fn().mockResolvedValue({ added: 2 }) })
    const onOpened = vi.fn()
    const onAdded = vi.fn()
    render(
      <OverlayProvider>
        <AppPickerScreen
          choices={choices}
          onCancel={vi.fn()}
          onOpened={onOpened}
          onAdded={onAdded}
        />
      </OverlayProvider>
    )
    fireEvent.click(screen.getByRole('checkbox', { name: /Home/ }))
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'west' } })
    fireEvent.click(screen.getByRole('checkbox', { name: /Sales.*west/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Add 2 apps' }))
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith(2))
    expect(api.selectApps).toHaveBeenCalledWith('checkout', ['.', 'apps/west'])
    expect(api.clone).not.toHaveBeenCalled()
    expect(onOpened).not.toHaveBeenCalled()
  })

  it('shows apps already added from disk and opens a single new selection without cloning', async () => {
    const api = installApi({})
    const onOpened = vi.fn()
    const local = {
      ...choices,
      cloned: false,
      apps: choices.apps.map((app) => ({ ...app, known: app.path !== 'apps/east' }))
    }
    render(
      <OverlayProvider>
        <AppPickerScreen choices={local} onCancel={vi.fn()} onOpened={onOpened} onAdded={vi.fn()} />
      </OverlayProvider>
    )
    expect(screen.getAllByText('Already added')).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open app' }))
    await waitFor(() => expect(onOpened).toHaveBeenCalledOnce())
    expect(api.selectApps).toHaveBeenCalledWith('checkout', ['apps/east'])
    expect(api.clone).not.toHaveBeenCalled()
  })
})
