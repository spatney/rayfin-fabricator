import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { AppSettings, AppVersions, Language } from '@shared/ipc'
import { setLanguage } from '../i18n'
import SettingsModal from './SettingsModal'

/** Install the minimal `window.api` surface SettingsModal touches. */
function installApi(
  exportImpl?: () => Promise<string>,
  systemLanguage: Language = 'en'
): {
  export: ReturnType<typeof vi.fn>
  openLogs: ReturnType<typeof vi.fn>
  openExternal: ReturnType<typeof vi.fn>
} {
  const exportFn = vi.fn(exportImpl ?? (() => Promise.resolve('C:/logs/bundle.md')))
  const openLogs = vi.fn(() => Promise.resolve('C:/logs'))
  const openExternal = vi.fn(() => Promise.resolve())
  ;(window as unknown as { api: unknown }).api = {
    projects: {
      state: vi.fn(() =>
        Promise.resolve({ workspaceRoot: 'C:/ws', activeProjectId: null, projects: [] })
      )
    },
    settings: { systemLanguage: vi.fn(() => Promise.resolve(systemLanguage)) },
    diagnostics: { export: exportFn },
    openLogs,
    openExternal
  }
  return { export: exportFn, openLogs, openExternal }
}

const settings: AppSettings = { theme: 'system' }

/** The Full-diagnostics checkbox, resolved via its wrapping ToggleRow label. */
function fullDiagnosticsCheckbox(): HTMLInputElement {
  const label = screen.getByText('Full diagnostics').closest('label')
  if (!label) throw new Error('Full diagnostics label not found')
  const cb = label.querySelector('input[type="checkbox"]') as HTMLInputElement | null
  if (!cb) throw new Error('Full diagnostics checkbox not found')
  return cb
}

async function renderModal(over: Partial<Parameters<typeof SettingsModal>[0]> = {}): Promise<{
  onChange: ReturnType<typeof vi.fn>
}> {
  const onChange = vi.fn()
  await act(async () => {
    render(
      <SettingsModal
        settings={settings}
        versions={null}
        onChange={onChange}
        onClose={() => {}}
        {...over}
      />
    )
  })
  return { onChange }
}

afterEach(() => {
  cleanup()
  delete (window as unknown as { api?: unknown }).api
})

describe('Settings navigation', () => {
  it('keeps experiments visible and moves focus between sections without changing settings', async () => {
    installApi()
    const { onChange } = await renderModal()
    const experiments = screen.getByRole('region', {
      name: 'Experiments',
      description: /off by default/
    })
    expect(within(experiments).getByRole('heading', { name: 'Experiments' })).toBeTruthy()
    expect(within(experiments).getAllByRole('checkbox')).toHaveLength(5)
    expect(screen.queryByRole('button', { name: /Experiments/ })).toBeNull()
    const nav = within(screen.getByRole('navigation', { name: 'Settings' }))
    const appearance = nav.getByRole('link', { name: 'Appearance' })
    fireEvent.click(appearance)
    expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Appearance' }))
    expect(appearance.getAttribute('aria-current')).toBe('location')
    fireEvent.click(nav.getByRole('link', { name: 'Experiments' }))
    expect(document.activeElement).toBe(experiments)
    expect(appearance.hasAttribute('aria-current')).toBe(false)
    expect(onChange).not.toHaveBeenCalled()
  })
})

describe('SettingsModal accounts and setup', () => {
  it('opens Accounts and setup when the workbench offers them', async () => {
    installApi()
    const onManageAccounts = vi.fn()
    const onReviewSetup = vi.fn()
    await renderModal({ onManageAccounts, onReviewSetup })
    fireEvent.click(screen.getByRole('button', { name: 'Manage accounts' }))
    expect(onManageAccounts).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Open setup' }))
    expect(onReviewSetup).toHaveBeenCalledTimes(1)
  })

  it('hides them otherwise', async () => {
    installApi()
    await renderModal()
    expect(screen.queryByRole('button', { name: 'Manage accounts' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Open setup' })).toBeNull()
  })
})

describe('SettingsModal diagnostics', () => {
  it('renders the Full diagnostics toggle plus Export and Open-logs buttons', async () => {
    installApi()
    await renderModal()
    expect(screen.getByText('Full diagnostics')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Export diagnostics' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Open logs folder' })).toBeTruthy()
  })

  it('reflects the persisted fullDiagnostics flag', async () => {
    installApi()
    await renderModal({ settings: { theme: 'system', fullDiagnostics: true } })
    expect(fullDiagnosticsCheckbox().checked).toBe(true)
  })

  it('is off by default (metadata-only capture)', async () => {
    installApi()
    await renderModal()
    expect(fullDiagnosticsCheckbox().checked).toBe(false)
  })

  it('persists a fullDiagnostics change via onChange', async () => {
    installApi()
    const { onChange } = await renderModal()
    fireEvent.click(fullDiagnosticsCheckbox())
    expect(onChange).toHaveBeenCalledWith({ fullDiagnostics: true })
  })

  it('exports diagnostics when the Export button is clicked', async () => {
    const api = installApi()
    await renderModal()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Export diagnostics' }))
    })
    expect(api.export).toHaveBeenCalledTimes(1)
  })

  it('never surfaces an error when diagnostics export fails', async () => {
    const api = installApi(() => Promise.reject(new Error('disk full')))
    await renderModal()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Export diagnostics' }))
    })
    // The rejection is swallowed inside the handler; the button re-enables.
    expect(api.export).toHaveBeenCalledTimes(1)
    expect(
      (screen.getByRole('button', { name: 'Export diagnostics' }) as HTMLButtonElement).disabled
    ).toBe(false)
  })
})

describe('SettingsModal help links', () => {
  it('opens the docs and the troubleshooting guide in the browser', async () => {
    const api = installApi()
    await renderModal()
    fireEvent.click(screen.getByRole('button', { name: 'Documentation' }))
    fireEvent.click(screen.getByRole('button', { name: 'Troubleshooting' }))
    expect(api.openExternal.mock.calls).toEqual([
      ['https://spatney.github.io/rayfin-fabricator/docs'],
      ['https://spatney.github.io/rayfin-fabricator/docs/troubleshooting']
    ])
  })
})

describe('SettingsModal team workspaces experiment', () => {
  function teamCheckbox(): HTMLInputElement {
    const label = screen.getByText('Team workspaces').closest('label')
    if (!label) throw new Error('Team workspaces label not found')
    return label.querySelector('input[type="checkbox"]') as HTMLInputElement
  }

  it('is off by default and turns on through the experiment flags', async () => {
    installApi()
    const { onChange } = await renderModal()
    const checkbox = teamCheckbox()
    expect(checkbox.checked).toBe(false)
    fireEvent.click(checkbox)
    expect(onChange).toHaveBeenCalledWith({ experiments: { teamWorkspaces: true } })
  })

  it('reflects the persisted flag', async () => {
    installApi()
    await renderModal({ settings: { theme: 'system', experiments: { teamWorkspaces: true } } })
    expect(teamCheckbox().checked).toBe(true)
  })
})

describe('SettingsModal report migration experiment', () => {
  function migrationCheckbox(): HTMLInputElement {
    const label = screen.getByText('Migrate Power BI reports').closest('label')
    if (!label) throw new Error('Migrate Power BI reports label not found')
    return label.querySelector('input[type="checkbox"]') as HTMLInputElement
  }

  it('is off by default and turns on through the experiment flags', async () => {
    installApi()
    const { onChange } = await renderModal()
    const checkbox = migrationCheckbox()
    expect(checkbox.checked).toBe(false)
    fireEvent.click(checkbox)
    expect(onChange).toHaveBeenCalledWith({ experiments: { reportMigration: true } })
  })

  it('reflects the persisted flag', async () => {
    installApi()
    await renderModal({ settings: { theme: 'system', experiments: { reportMigration: true } } })
    expect(migrationCheckbox().checked).toBe(true)
  })
})

describe('SettingsModal Work IQ experiment', () => {
  function checkbox(label: string): HTMLInputElement {
    const row = screen.getByText(label).closest('label')
    if (!row) throw new Error(`${label} label not found`)
    return row.querySelector('input[type="checkbox"]') as HTMLInputElement
  }

  it('is off by default and turns on through its own flag', async () => {
    installApi()
    const { onChange } = await renderModal()
    expect(checkbox('Work IQ').checked).toBe(false)
    fireEvent.click(checkbox('Work IQ'))
    expect(onChange).toHaveBeenCalledWith({ experiments: { workIq: true } })
  })

  it('reflects the persisted flag', async () => {
    installApi()
    await renderModal({ settings: { theme: 'system', experiments: { workIq: true } } })
    expect(checkbox('Work IQ').checked).toBe(true)
  })
})

describe('SettingsModal training data experiment', () => {
  function checkbox(): HTMLInputElement {
    const row = screen.getByText('Collect training data').closest('label')
    if (!row) throw new Error('Collect training data label not found')
    return row.querySelector('input[type="checkbox"]') as HTMLInputElement
  }

  it('is off by default and turns on through its own flag', async () => {
    installApi()
    const { onChange } = await renderModal()
    const toggle = checkbox()
    expect(toggle.checked).toBe(false)
    fireEvent.click(toggle)
    expect(onChange).toHaveBeenCalledWith({ experiments: { trainingData: true } })
  })

  it('reflects the persisted flag', async () => {
    installApi()
    await renderModal({ settings: { theme: 'system', experiments: { trainingData: true } } })
    expect(checkbox().checked).toBe(true)
  })

  it('offers Training data in General only while it is on', async () => {
    installApi()
    const onManageTrainingData = vi.fn()
    await renderModal({ onManageTrainingData })
    expect(screen.queryByRole('button', { name: 'Manage training data' })).toBeNull()
    cleanup()
    await renderModal({
      onManageTrainingData,
      settings: { theme: 'system', experiments: { trainingData: true } }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Manage training data' }))
    expect(onManageTrainingData).toHaveBeenCalledOnce()
  })
})

describe('SettingsModal retired controls', () => {
  it.each([false, true])(
    'does not show retired controls with legacy flags set to %s',
    async (enabled) => {
      installApi()
      const legacySettings = {
        ...settings,
        experiments: {
          compatibilityRendering: enabled,
          chatModeSelector: enabled,
          localDevPreview: enabled,
          manualDeploy: enabled,
          byok: enabled,
          localDevelopment: enabled,
          fabricIq: enabled,
          appGallery: enabled,
          mcpServers: enabled,
          appExport: enabled,
          parallelUi: enabled,
          supportingItems: enabled,
          proWorkspaces: enabled,
          teamWorkspaces: true
        }
      }
      await renderModal({ settings: legacySettings })

      for (const label of [
        'Compatibility rendering',
        'Chat mode selector',
        'Live local preview',
        'Deploy manually',
        'Your own API keys',
        'Local development',
        'Fabric IQ',
        'App gallery',
        'Export as an app',
        'Performance',
        'Ray',
        'Check for updates',
        'Parallel UI builder',
        'Supporting items',
        'Publish to Pro workspaces'
      ]) {
        expect(screen.queryByText(label)).toBeNull()
      }
      expect(screen.queryByRole('dialog', { name: 'Restart required' })).toBeNull()
      expect(screen.queryByRole('checkbox', { name: /^MCP servers/ })).toBeNull()
      expect(screen.getAllByRole('checkbox')).toHaveLength(6)
      expect(screen.getByText('Team workspaces')).toBeTruthy()
      expect(screen.getByText('Migrate Power BI reports')).toBeTruthy()
      expect(screen.getByText('Work IQ')).toBeTruthy()
      expect(screen.getByText('Make tools with Copilot')).toBeTruthy()
      expect(screen.getByText('Collect training data')).toBeTruthy()
      expect(screen.getByText('Full diagnostics')).toBeTruthy()
    }
  )
})

describe('SettingsModal API keys', () => {
  it('opens Model providers in Accounts, with no experiment to turn on first', async () => {
    installApi()
    const onManageKeys = vi.fn()
    await renderModal({ onManageKeys })
    fireEvent.click(screen.getByRole('button', { name: 'Manage model providers' }))
    expect(onManageKeys).toHaveBeenCalledOnce()
  })
})

describe('SettingsModal chat defaults', () => {
  it('opens Chat defaults', async () => {
    installApi()
    const onManageChatDefaults = vi.fn()
    await renderModal({ onManageChatDefaults })
    expect(screen.getByText('The model and plugins a new project’s chat starts with.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Manage chat defaults' }))
    expect(onManageChatDefaults).toHaveBeenCalledOnce()
  })
})

describe('SettingsModal custom instructions', () => {
  it('opens Custom instructions', async () => {
    installApi()
    const onManageCustomInstructions = vi.fn()
    await renderModal({ onManageCustomInstructions })
    fireEvent.click(screen.getByRole('button', { name: 'Edit instructions' }))
    expect(onManageCustomInstructions).toHaveBeenCalledOnce()
  })
})

describe('SettingsModal MCP servers', () => {
  it('opens MCP servers', async () => {
    installApi()
    const onManageMcpServers = vi.fn()
    await renderModal({ onManageMcpServers })
    fireEvent.click(screen.getByRole('button', { name: 'Manage MCP servers' }))
    expect(onManageMcpServers).toHaveBeenCalledOnce()
  })
})

describe('SettingsModal About', () => {
  const versions: AppVersions = {
    app: '1.18.0',
    tauri: '2.12.3',
    webview2: '155.0.4283.45',
    copilot: '1.0.98',
    copilotBundled: '1.0.96',
    rayfinLocal: '0.2.8'
  }
  const originalClipboard = (navigator as unknown as { clipboard?: unknown }).clipboard

  afterEach(() => {
    Object.defineProperty(navigator, 'clipboard', { value: originalClipboard, configurable: true })
  })

  it('lists the versions and copies them for a bug report', async () => {
    installApi()
    const writeText = vi.fn(() => Promise.resolve())
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    await renderModal({ versions })
    const about = screen.getByRole('region', { name: 'About' })
    expect(within(about).getByText('Version 1.18.0')).toBeTruthy()
    expect(within(about).getByText('1.0.98 (bundled 1.0.96)')).toBeTruthy()
    expect(within(about).getByText('rayfin-local').nextElementSibling?.textContent).toBe('0.2.8')

    await act(async () => {
      fireEvent.click(within(about).getByRole('button', { name: 'Copy version info' }))
    })
    expect(writeText).toHaveBeenCalledWith(
      'Fabricator 1.18.0\nTauri 2.12.3\nWebView2 155.0.4283.45\nCopilot CLI 1.0.98 (bundled 1.0.96)\nrayfin-local 0.2.8'
    )
    expect(within(about).getByText('Copied')).toBeTruthy()
  })

  it('says when the rayfin-local version is unknown', async () => {
    installApi()
    await renderModal({ versions: { ...versions, rayfinLocal: null } })
    const about = screen.getByRole('region', { name: 'About' })
    expect(within(about).getByText('rayfin-local').nextElementSibling?.textContent).toBe('unknown')
  })

  it('lists no versions until they load', async () => {
    installApi()
    await renderModal()
    const about = screen.getByRole('region', { name: 'About' })
    expect(within(about).queryByRole('button', { name: 'Copy version info' })).toBeNull()
    expect(within(about).getByRole('button', { name: 'Documentation' })).toBeTruthy()
  })
})

describe('SettingsModal language', () => {
  afterEach(async () => {
    await act(() => setLanguage('en'))
    localStorage.clear()
  })

  it('names the computer’s language and switches to the one picked', async () => {
    installApi(undefined, 'ja')
    const { onChange } = await renderModal()
    const picker = screen.getByRole('combobox', { name: 'Language' }) as HTMLSelectElement
    expect(picker.value).toBe('system')
    expect(within(picker).getByRole('option', { name: 'System (日本語)' })).toBeTruthy()
    expect(within(picker).getByRole('option', { name: 'Deutsch' }).getAttribute('lang')).toBe('de')

    await act(async () => {
      fireEvent.change(picker, { target: { value: 'de' } })
    })
    expect(onChange).toHaveBeenCalledWith({ language: 'de' })
    expect(await screen.findByRole('heading', { name: 'Einstellungen' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Fertig' })).toBeTruthy()
    expect(document.documentElement.lang).toBe('de')
  })

  it('shows a chosen language as chosen', async () => {
    installApi()
    await renderModal({ settings: { ...settings, language: 'es' } })
    expect((screen.getByRole('combobox', { name: 'Language' }) as HTMLSelectElement).value).toBe(
      'es'
    )
  })
})
