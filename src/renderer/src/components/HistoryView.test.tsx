import type { DiffEditorProps } from '@monaco-editor/react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  GitChange,
  GitFileDiff,
  GitHistory,
  RayfinStudioApi,
  RevertResult,
  StudioProject
} from '@shared/ipc'
import { makeProject } from '../../test/harness'
import { setLanguage } from '../i18n'
import { ToastProvider } from '../toast'
import HistoryView from './HistoryView'

const editorProps = vi.hoisted(() => vi.fn<(props: DiffEditorProps) => void>())
vi.mock('../monaco', () => ({ monacoLanguage: () => 'json' }))
vi.mock('@monaco-editor/react', () => ({
  DiffEditor: (props: DiffEditorProps) => {
    editorProps(props)
    return (
      <div data-testid="diff-editor">
        <output data-testid="original">{props.original}</output>
        <output data-testid="modified">{props.modified}</output>
      </div>
    )
  }
}))

const before = '{\n  "name": "meow"\n}\n'
const after = '{\n  "name": "meow",\n  "private": true\n}\n'
const change: GitChange = {
  path: 'package.json',
  status: 'modified',
  insertions: 2,
  deletions: 1
}
const history: GitHistory = {
  isRepo: true,
  workingChanges: 1,
  head: 'abc123',
  commits: [
    {
      hash: 'abc123',
      shortHash: 'abc123',
      subject: 'Create app',
      author: 'Test',
      relativeDate: '1 minute ago',
      isoDate: '2026-10-04T06:00:00Z',
      filesChanged: 1,
      insertions: 3,
      deletions: 0
    }
  ]
}

function installApi(overrides: Partial<GitFileDiff> = {}, log: GitHistory = history) {
  const git = {
    log: vi.fn<RayfinStudioApi['projects']['git']['log']>().mockResolvedValue(log),
    changes: vi.fn<RayfinStudioApi['projects']['git']['changes']>().mockResolvedValue([change]),
    fileDiff: vi.fn<RayfinStudioApi['projects']['git']['fileDiff']>().mockResolvedValue({
      path: change.path,
      status: change.status,
      before,
      after,
      ...overrides
    }),
    fileLog: vi
      .fn<RayfinStudioApi['projects']['git']['fileLog']>()
      .mockResolvedValue(history.commits)
  }
  vi.stubGlobal('api', { projects: { git } })
  return git
}

function mount(): void {
  const project = {
    ...makeProject('p1'),
    path: 'C:\\team\\working copy\\apps\\meow',
    team: { workspaceId: 'w1', folder: 'meow', worktree: 'C:\\team\\working copy' }
  }
  render(<HistoryView project={project} refreshKey={0} theme="vs-dark" />)
}

beforeEach(() => editorProps.mockClear())
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('HistoryView uncommitted diffs', () => {
  it('passes the complete working content to both diff layouts using app-relative paths', async () => {
    const git = installApi()
    mount()
    expect((await screen.findByTestId('original')).textContent).toBe(before)
    expect(screen.getByTestId('modified').textContent).toBe(after)
    expect(git.fileDiff).toHaveBeenCalledWith('p1', 'WORKING', 'package.json', undefined)
    expect(editorProps.mock.lastCall?.[0].options?.renderSideBySide).toBe(false)

    fireEvent.keyDown(screen.getByRole('tab', { selected: true }), { key: 'ArrowLeft' })
    expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'Side by side', selected: true }))
    expect(editorProps.mock.lastCall?.[0].options?.renderSideBySide).toBe(true)
    expect(screen.getByTestId('modified').textContent).toBe(after)
    fireEvent.click(screen.getByTitle('See every change to this file'))
    await waitFor(() => expect(git.fileLog).toHaveBeenCalledWith('p1', 'package.json'))
  })

  it('keeps a genuinely deleted file as an empty modified side', async () => {
    installApi({ status: 'deleted', after: '' })
    mount()
    expect((await screen.findByTestId('original')).textContent).toBe(before)
    expect(screen.getByTestId('modified').textContent).toBe('')
  })

  it('shows read errors instead of a misleading deletion or a copy action', async () => {
    installApi({ before: '', after: '', error: 'Could not read package.json: Access is denied.' })
    mount()
    expect(await screen.findByText('Could not read package.json: Access is denied.')).toBeTruthy()
    expect(screen.queryByTestId('diff-editor')).toBeNull()
    expect(screen.queryByTitle("Copy this version's contents")).toBeNull()
  })

  it('recognizes binary working files even when the change list has no binary flag', async () => {
    installApi({ before: '', after: '', binary: true })
    mount()
    expect(await screen.findByText(/This is an image or binary file/)).toBeTruthy()
    expect(screen.queryByTestId('diff-editor')).toBeNull()
  })
})

describe('HistoryView live-version banner', () => {
  // HEAD (abc123) is not the published commit in either case.
  const project = makeProject('p1', {
    lastDeploy: { url: 'https://p1.example.app/', status: 'success', commit: 'old456' }
  })

  it('offers to publish when the published app lags the code', async () => {
    installApi({}, { ...history, liveDiffers: true })
    const onRequestDeploy = vi.fn()
    render(
      <HistoryView
        project={project}
        refreshKey={0}
        theme="vs-dark"
        onRequestDeploy={onRequestDeploy}
      />
    )
    expect(
      await screen.findByText('Your published app doesn’t match your current code.')
    ).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Publish current version' }))
    expect(onRequestDeploy).toHaveBeenCalledTimes(1)
  })

  it('stays quiet when only files that never ship changed since publishing', async () => {
    installApi({}, { ...history, liveDiffers: false })
    render(<HistoryView project={project} refreshKey={0} theme="vs-dark" onRequestDeploy={vi.fn()} />)
    await waitFor(() => expect(screen.getAllByText('Create app').length).toBeGreaterThan(0))
    expect(screen.queryByText(/match your current code/)).toBeNull()
    expect(screen.queryByRole('button', { name: 'Publish current version' })).toBeNull()
  })
})

describe('HistoryView in German', () => {
  afterEach(async () => {
    cleanup()
    await setLanguage('en')
    localStorage.clear()
  })

  it('says how long ago each version was made in German, not git’s English', async () => {
    const isoDate = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()
    const commit = { ...history.commits[0], relativeDate: '2 hours ago', isoDate }
    installApi({}, { ...history, commits: [commit] })
    await act(() => setLanguage('de'))
    mount()
    expect(await screen.findByText('vor 2 Stunden · Test')).toBeTruthy()
  })
})

describe('HistoryView restore', () => {
  const older = {
    ...history.commits[0],
    hash: 'old456',
    shortHash: 'old456',
    subject: 'First version'
  }

  /** Asks to restore the first version of `project`'s app; `result` is what restoring it gives. */
  async function confirmRestore(
    project: StudioProject,
    result: () => Promise<RevertResult> = async () => ({
      ok: true,
      head: 'new789',
      packagesChanged: true
    })
  ) {
    const git = installApi(
      {},
      { ...history, workingChanges: 0, commits: [...history.commits, older] }
    )
    const revert = vi
      .fn<RayfinStudioApi['projects']['git']['revert']>()
      .mockImplementation(result)
    Object.assign(git, { revert })
    const onRequestDeploy = vi.fn()
    const onRestored = vi.fn()
    render(
      <ToastProvider>
        <HistoryView
          project={project}
          refreshKey={0}
          theme="vs-dark"
          onRequestDeploy={onRequestDeploy}
          onRestored={onRestored}
        />
      </ToastProvider>
    )
    fireEvent.click(await screen.findByText('First version'))
    fireEvent.click(await screen.findByRole('button', { name: 'Restore this version' }))
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }))
    await waitFor(() => expect(revert).toHaveBeenCalledWith('p1', 'old456'))
    return { onRequestDeploy, onRestored }
  }

  async function restore(project: StudioProject): Promise<ReturnType<typeof vi.fn>> {
    const { onRequestDeploy } = await confirmRestore(project)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull())
    return onRequestDeploy
  }

  const published = makeProject('p1', {
    lastDeploy: { url: 'https://p1.example.app/', status: 'success', commit: 'abc123' }
  })

  it('keeps a personal app’s restore on this computer until the user publishes', async () => {
    expect(await restore(published)).not.toHaveBeenCalled()
  })

  it('only restores an app that was never published', async () => {
    expect(await restore(makeProject('p1', { lastDeploy: undefined }))).not.toHaveBeenCalled()
  })

  it('saves a team app’s restore for its pipeline', async () => {
    const team = {
      ...makeProject('p1'),
      team: { workspaceId: 'w1', folder: 'meow', worktree: 'C:\\team' }
    }
    expect(await restore(team)).toHaveBeenCalledTimes(1)
  })

  it('says it’s restored, shows the new version, and has the app read its files again', async () => {
    const { onRestored } = await confirmRestore(published)
    expect(await screen.findByText('Restored “First version”')).toBeTruthy()
    expect(onRestored).toHaveBeenCalledWith({ ok: true, head: 'new789', packagesChanged: true })
    await waitFor(() => expect(window.api.projects.git.changes).toHaveBeenLastCalledWith('p1', 'new789'))
  })

  it('says when the app already matches the version', async () => {
    const { onRestored } = await confirmRestore(published, async () => ({
      ok: true,
      noChanges: true,
      packagesChanged: false
    }))
    expect(await screen.findByText('Your app already matches that version.')).toBeTruthy()
    expect(onRestored).not.toHaveBeenCalled()
  })

  it('stays open to try again when restoring fails', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    await confirmRestore(published, () => Promise.reject(new Error('ipc closed')))
    expect((await screen.findByRole('alert')).textContent).toBeTruthy()
    const again = screen.getByRole('button', { name: 'Restore' }) as HTMLButtonElement
    expect(again.disabled).toBe(false)
    logged.mockRestore()
  })
})
