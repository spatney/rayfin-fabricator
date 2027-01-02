import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { GithubRepoResult } from '@shared/ipc'
import { OverlayProvider } from '../overlay'
import { ToastProvider } from '../toast'
import CreateProjectScreen from './CreateProjectScreen'

/**
 * Guards issue #2: the Project name field must not let macOS/WebKit auto-correct
 * or auto-capitalize what the user types (e.g. "app-builder" → "App-builder").
 * That is controlled by the DOM autocapitalize/autocorrect/spellcheck attributes,
 * so we assert they are disabled on the input.
 */

/** Minimal `window.api` surface CreateProjectScreen touches. */
function installApi(): void {
  ;(window as unknown as { api: unknown }).api = {
    projects: {
      communityTemplates: vi.fn(() => Promise.resolve({ ok: true, gallery: { templates: [] } })),
      rayfinLines: vi.fn(async () => []),
      checkName: vi.fn(() => Promise.resolve({ ok: true })),
      create: vi.fn(() => Promise.resolve({ ok: true }))
    },
    onProcLog: vi.fn(() => () => {})
  }
}

beforeEach(() => {
  installApi()
})

afterEach(() => {
  cleanup()
  localStorage.clear()
  delete (window as unknown as { api?: unknown }).api
})

describe('CreateProjectScreen project name input', () => {
  it('disables auto-capitalize / auto-correct / spellcheck so names are typed verbatim (issue #2)', async () => {
    await act(async () => {
      render(
        <OverlayProvider>
          <CreateProjectScreen onCancel={() => {}} />
        </OverlayProvider>
      )
    })

    const input = screen.getByPlaceholderText('My Rayfin App')
    expect(input.getAttribute('autocapitalize')).toBe('off')
    expect(input.getAttribute('autocorrect')).toBe('off')
    expect(input.getAttribute('spellcheck')).toBe('false')
  })
})

/**
 * Regression: while a project is being created (the slow scaffold + npm install),
 * the name / starting-point fields must be hidden so the progress status sits at
 * the top of the panel instead of below the (now-irrelevant) inputs.
 */
describe('CreateProjectScreen create progress', () => {
  it('hides the name + starting point once creation starts', async () => {
    let resolveCreate: (v: unknown) => void = () => {}
    const createPromise = new Promise((r) => {
      resolveCreate = r
    })
    ;(window as unknown as { api: unknown }).api = {
      projects: {
        communityTemplates: vi.fn(() =>
          Promise.resolve({ ok: true, gallery: { templates: [] } })
        ),
        create: vi.fn(() => createPromise)
      },
      onProcLog: vi.fn(() => () => {})
    }

    await act(async () => {
      render(
        <OverlayProvider>
          <CreateProjectScreen onCancel={() => {}} />
        </OverlayProvider>
      )
    })

    // Before creating: the starting point is on screen.
    const startField = screen
      .getByRole('button', { name: 'Start from a community example' })
      .closest('.field') as HTMLElement
    const nameField = screen.getByPlaceholderText('My Rayfin App').closest('.field') as HTMLElement
    expect(startField.className).not.toContain('create-field-hidden')
    expect(nameField.className).not.toContain('create-field-hidden')

    // Name it, then start creating. `create()` stays pending, so `busy` holds.
    await act(async () => {
      fireEvent.change(screen.getByPlaceholderText('My Rayfin App'), {
        target: { value: 'My App' }
      })
    })
    await act(async () => {
      fireEvent.click(screen.getByText('Create project'))
    })

    // Now the inputs are hidden and the header reflects the in-progress install.
    expect(startField.className).toContain('create-field-hidden')
    expect(nameField.className).toContain('create-field-hidden')
    expect(screen.getByText(/Setting up/)).toBeTruthy()

    // Resolve the pending create so no promise dangles past the test.
    await act(async () => {
      resolveCreate({ ok: false, error: 'stop' })
    })
  })
})

describe('CreateProjectScreen after creating', () => {
  it('hands the new app to the workbench, with no publish step', async () => {
    const project = { id: 'p1', name: 'Trip Logger', path: 'C:/projects/trip-logger', addedAt: '' }
    const create = (
      window as unknown as { api: { projects: { create: ReturnType<typeof vi.fn> } } }
    ).api.projects.create
    create.mockResolvedValue({ ok: true, project })
    const onCreated = vi.fn()
    await act(async () => {
      render(
        <OverlayProvider>
          <CreateProjectScreen onCancel={() => {}} onCreated={onCreated} />
        </OverlayProvider>
      )
    })
    expect(screen.queryByLabelText('Progress')).toBeNull()

    fireEvent.change(screen.getByPlaceholderText('My Rayfin App'), {
      target: { value: 'Trip Logger' }
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create project' }))
    })

    expect(onCreated).toHaveBeenCalledWith({ ok: true, project })
    expect(screen.queryByText('Publish your app')).toBeNull()
    expect(screen.queryByRole('button', { name: /Continue without publishing/ })).toBeNull()
    // The screen waits for the workbench to take over, and can't create it twice.
    const nameField = screen.getByPlaceholderText('My Rayfin App').closest('.field') as HTMLElement
    expect(nameField.className).toContain('create-field-hidden')
    const opening = screen.getByRole('button', { name: 'Opening…' }) as HTMLButtonElement
    const cancel = screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement
    expect(opening.disabled && cancel.disabled).toBe(true)
  })
})

describe('CreateProjectScreen from the keyboard', () => {
  async function typed(name: string): Promise<HTMLElement> {
    await act(async () => {
      render(
        <OverlayProvider>
          <CreateProjectScreen onCancel={() => {}} onCreated={() => {}} />
        </OverlayProvider>
      )
    })
    const field = screen.getByPlaceholderText('My Rayfin App')
    await act(async () => {
      fireEvent.change(field, { target: { value: name } })
    })
    return field
  }

  it('creates the project with Enter, once its name will do, and not while an input method composes', async () => {
    const { create } = window.api.projects
    vi.mocked(create).mockResolvedValue({ ok: false, error: 'stop' })
    const field = await typed('Trips & tricks')
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(create).not.toHaveBeenCalled()

    await act(async () => {
      fireEvent.change(field, { target: { value: 'Trip Logger' } })
    })
    fireEvent.keyDown(field, { key: 'Enter', isComposing: true })
    expect(create).not.toHaveBeenCalled()
    await act(async () => {
      fireEvent.keyDown(field, { key: 'Enter' })
    })
    expect(create).toHaveBeenCalledOnce()
  })

  it('says why creating stopped when Fabricator can’t start it, and keeps what was filled in', async () => {
    vi.mocked(window.api.projects.create).mockRejectedValue('The projects folder is read-only.')
    const field = await typed('Trip Logger')
    await act(async () => {
      fireEvent.keyDown(field, { key: 'Enter' })
    })
    expect(screen.getByRole('alert').textContent).toBe('The projects folder is read-only.')
    expect((field as HTMLInputElement).value).toBe('Trip Logger')
    const button = screen.getByRole('button', { name: 'Create project' }) as HTMLButtonElement
    expect(button.disabled).toBe(false)
  })
})

describe('CreateProjectScreen location', () => {
  it('creates a project in another folder, offering to create it, with recent folders to pick', async () => {
    const projects = (
      window as unknown as { api: { projects: Record<string, ReturnType<typeof vi.fn>> } }
    ).api.projects
    projects.checkLocation = vi.fn(async (path: string) =>
      path === 'C:\\code\\apps'
        ? { ok: false, missing: true, message: 'This folder doesn’t exist yet.' }
        : { ok: true }
    )
    projects.createLocation = vi.fn(async () => ({ ok: true }))
    await act(async () => {
      render(
        <OverlayProvider>
          <CreateProjectScreen
            onCancel={() => {}}
            projectsFolder="C:\Users\me\RayfinProjects"
            recentLocations={['C:\\code\\demos', 'c:\\users\\me\\rayfinprojects\\']}
          />
        </OverlayProvider>
      )
    })
    const location = screen.getByLabelText('Location') as HTMLInputElement
    expect(location.value).toBe('C:\\Users\\me\\RayfinProjects')
    // Folders other than the projects folder are offered.
    const recents = screen.getByRole('group', { name: 'Recent locations' })
    expect(
      within(recents)
        .getAllByRole('button')
        .map((b) => b.textContent)
    ).toEqual(['C:\\code\\demos'])

    fireEvent.change(screen.getByPlaceholderText('My Rayfin App'), {
      target: { value: 'Trip Logger' }
    })
    fireEvent.change(location, { target: { value: 'C:\\code\\apps' } })
    const create = screen.getByRole('button', { name: 'Create project' }) as HTMLButtonElement
    const offer = await screen.findByRole('button', { name: 'Create folder' })
    expect(create.disabled).toBe(true)
    await act(async () => {
      fireEvent.click(offer)
    })
    expect(projects.createLocation).toHaveBeenCalledWith('C:\\code\\apps')
    await waitFor(() => expect(create.disabled).toBe(false))
    await waitFor(() =>
      expect(projects.checkName).toHaveBeenLastCalledWith(
        'Trip Logger',
        undefined,
        'C:\\code\\apps'
      )
    )
    expect(
      within(screen.getByRole('group', { name: 'Recent locations' }))
        .getAllByRole('button')
        .map((b) => b.textContent)
    ).toEqual(['Projects folder', 'C:\\code\\demos'])

    await act(async () => {
      fireEvent.click(create)
    })
    expect(projects.create).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Trip Logger', location: 'C:\\code\\apps' })
    )
  })
})

describe('CreateProjectScreen suggested name', () => {
  it('starts with a random name that’s free where the project goes, until one is typed', async () => {
    const projects = (
      window as unknown as { api: { projects: Record<string, ReturnType<typeof vi.fn>> } }
    ).api.projects
    let first: string | undefined
    projects.checkName.mockImplementation(async (name: string) => {
      first ??= name
      return name === first ? { ok: false, message: 'Taken.' } : { ok: true }
    })
    projects.checkLocation = vi.fn(async () => ({ ok: true }))
    await act(async () => {
      render(
        <OverlayProvider>
          <CreateProjectScreen onCancel={() => {}} projectsFolder="C:\Users\me\RayfinProjects" />
        </OverlayProvider>
      )
    })
    const input = screen.getByPlaceholderText('My Rayfin App') as HTMLInputElement
    await waitFor(() => expect(input.value).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/), { timeout: 5000 })
    const suggested = input.value
    expect(suggested).not.toBe(first)
    expect(projects.checkName).toHaveBeenCalledWith(first, undefined, undefined)

    // Another folder keeps the name while it's free there too.
    fireEvent.change(screen.getByLabelText('Location'), { target: { value: 'C:\\code\\apps' } })
    await waitFor(
      () => expect(projects.checkName).toHaveBeenCalledWith(suggested, undefined, 'C:\\code\\apps'),
      { timeout: 5000 }
    )
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(input.value).toBe(suggested)

    fireEvent.change(input, { target: { value: 'Trip Logger' } })
    fireEvent.change(screen.getByLabelText('Location'), { target: { value: 'C:\\code\\demos' } })
    await new Promise((resolve) => setTimeout(resolve, 350))
    expect(input.value).toBe('Trip Logger')
  })
})

describe('CreateProjectScreen GitHub repository', () => {
  it.each<[string, GithubRepoResult, string, string]>([
    [
      'it’s created',
      { ok: true, url: 'https://github.com/octo/trip-logger' },
      'On GitHub',
      'The app’s first version is at github.com/octo/trip-logger.'
    ],
    [
      'it isn’t',
      { ok: false, error: 'github.com/octo/trip-logger already exists. Choose another name.' },
      'Not on GitHub yet',
      'github.com/octo/trip-logger already exists. Choose another name. Create it from the git item in the status bar.'
    ]
  ])(
    'creates the project, then its repository, and opens it when %s',
    async (_, repo, title, message) => {
      const api = (
        window as unknown as { api: Record<string, Record<string, ReturnType<typeof vi.fn>>> }
      ).api
      const project = {
        id: 'p1',
        name: 'Trip Logger',
        path: 'C:/projects/trip-logger',
        addedAt: ''
      }
      api.projects.create.mockResolvedValue({ ok: true, project })
      const createRepo = vi.fn().mockResolvedValue(repo)
      api.github = {
        accounts: vi.fn().mockResolvedValue({
          ghInstalled: true,
          accounts: [
            { id: 'octo', login: 'octo', host: 'github.com', active: true, signedIn: true }
          ]
        }),
        owners: vi.fn().mockResolvedValue({ ok: true, owners: [{ login: 'octo', isOrg: false }] }),
        checkRepo: vi.fn().mockResolvedValue({ ok: true }),
        createRepo
      }
      const onCreated = vi.fn()
      await act(async () => {
        render(
          <ToastProvider>
            <OverlayProvider>
              <CreateProjectScreen onCancel={() => {}} onCreated={onCreated} />
            </OverlayProvider>
          </ToastProvider>
        )
      })
      fireEvent.change(screen.getByPlaceholderText('My Rayfin App'), {
        target: { value: 'Trip Logger' }
      })
      fireEvent.click(screen.getByRole('checkbox', { name: /^Create a GitHub repository/ }))
      const create = screen.getByRole('button', { name: 'Create project' }) as HTMLButtonElement
      await waitFor(() => expect(create.disabled).toBe(false), { timeout: 5000 })
      await act(async () => {
        fireEvent.click(create)
      })

      await waitFor(() => expect(onCreated).toHaveBeenCalledWith({ ok: true, project }))
      expect(createRepo).toHaveBeenCalledWith('p1', {
        account: 'octo',
        owner: 'octo',
        private: true,
        name: 'trip-logger'
      })
      expect(api.projects.create.mock.invocationCallOrder[0]).toBeLessThan(
        createRepo.mock.invocationCallOrder[0]
      )
      expect(screen.getByText(title)).toBeTruthy()
      expect(screen.getByText(message)).toBeTruthy()
    }
  )
})

describe('CreateProjectScreen starting point', () => {
  function renderCreate({ onCancel = (): void => {} } = {}): { unmount(): void } {
    return render(
      <OverlayProvider>
        <CreateProjectScreen onCancel={onCancel} />
      </OverlayProvider>
    )
  }

  function api(): {
    create: ReturnType<typeof vi.fn>
    communityTemplates: ReturnType<typeof vi.fn>
    checkName: ReturnType<typeof vi.fn>
  } {
    return (window as unknown as { api: { projects: never } }).api.projects
  }

  it('says when the name is already taken and keeps Create disabled', async () => {
    api().checkName.mockResolvedValue({
      ok: false,
      message: 'A folder named “trip-logger” is already in your projects folder. Choose another name.'
    })
    await act(async () => renderCreate())
    fireEvent.change(screen.getByPlaceholderText('My Rayfin App'), { target: { value: 'Trip Logger' } })

    expect((await screen.findByRole('alert')).textContent).toContain('“trip-logger”')
    expect(api().checkName).toHaveBeenCalledWith('Trip Logger', undefined, undefined)
    expect(screen.getByPlaceholderText('My Rayfin App').getAttribute('aria-invalid')).toBe('true')
    expect((screen.getByRole('button', { name: 'Create project' }) as HTMLButtonElement).disabled).toBe(true)

    // A free name clears the warning.
    api().checkName.mockResolvedValue({ ok: true })
    fireEvent.change(screen.getByPlaceholderText('My Rayfin App'), { target: { value: 'Trip Planner' } })
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    expect((screen.getByRole('button', { name: 'Create project' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('says right away when the Rayfin CLI would refuse a name, and keeps Create disabled', async () => {
    await act(async () => renderCreate())
    fireEvent.change(screen.getByPlaceholderText('My Rayfin App'), { target: { value: 'SalesBenchmark (migrated)' } })

    expect(screen.getByRole('alert').textContent).toBe('Use only letters, numbers, spaces, hyphens and underscores.')
    expect((screen.getByRole('button', { name: 'Create project' }) as HTMLButtonElement).disabled).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 350))
    expect(api().checkName).not.toHaveBeenCalledWith(
      'SalesBenchmark (migrated)',
      undefined,
      undefined
    )
  })

  it("creates from the Rayfin CLI's default template unless Protos is chosen", async () => {
    await act(async () => renderCreate())
    expect((screen.getByRole('radio', { name: 'Default' }) as HTMLInputElement).checked).toBe(true)
    expect(api().communityTemplates).not.toHaveBeenCalled()

    fireEvent.change(screen.getByPlaceholderText('My Rayfin App'), { target: { value: 'Trip Logger' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create project' }))
    })
    expect(api().create).toHaveBeenCalledWith({
      name: 'Trip Logger',
      template: 'universal-app',
      templateName: undefined
    })
  })

  it('starts on the newest Rayfin line unless an earlier one is picked', async () => {
    vi.mocked(window.api.projects.rayfinLines).mockResolvedValue(['2.0', '1.36'])
    await act(async () => renderCreate())

    const version = screen.getByRole('combobox', { name: /Rayfin version/ }) as HTMLSelectElement
    expect(Array.from(version.options, (option) => option.textContent)).toEqual([
      'Rayfin 2.0 (recommended)',
      'Rayfin 1.36'
    ])
    expect(version.value).toBe('2.0')
    expect(screen.getByText(/if your npm registry doesn’t have the newest Rayfin packages/)).toBeTruthy()

    fireEvent.change(version, { target: { value: '1.36' } })
    fireEvent.change(screen.getByPlaceholderText('My Rayfin App'), { target: { value: 'Trip Logger' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create project' }))
    })
    expect(api().create).toHaveBeenCalledWith({
      name: 'Trip Logger',
      template: 'universal-app',
      templateName: undefined,
      rayfinLine: '1.36'
    })
  })

  it('creates from Protos on the Rayfin version it asks for, and offers what was used last', async () => {
    vi.mocked(window.api.projects.rayfinLines).mockResolvedValue(['2.0', '1.36'])
    let view: { unmount(): void } | undefined
    await act(async () => void (view = renderCreate()))
    fireEvent.click(screen.getByRole('radio', { name: 'Protos' }))
    expect(screen.getByText(/Copilot describes the screens/)).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: /Rayfin version/ })).toBeNull()

    fireEvent.change(screen.getByPlaceholderText('My Rayfin App'), { target: { value: 'Trip Logger' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create project' }))
    })
    expect(api().create).toHaveBeenCalledWith({
      name: 'Trip Logger',
      template: 'protos',
      templateName: undefined
    })

    view?.unmount()
    await act(async () => renderCreate())
    expect((screen.getByRole('radio', { name: 'Protos' }) as HTMLInputElement).checked).toBe(true)
    // An example is a template of its own.
    api().communityTemplates.mockRejectedValue('GitHub isn’t reachable.')
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Start from a community example' }))
    })
    expect(screen.queryByRole('radio')).toBeNull()
  })

  it('explains the templates at the info button, and Esc closes only that', async () => {
    const onCancel = vi.fn()
    await act(async () => void renderCreate({ onCancel }))
    const info = screen.getByRole('button', { name: 'About the templates' })
    const about = (): HTMLElement | null => screen.queryByRole('group', { name: 'About the templates' })
    expect(about()).toBeNull()

    // It shows while the mouse is there, and stays once the button is pressed.
    const area = info.parentElement!
    fireEvent.pointerEnter(area, { pointerType: 'mouse' })
    expect(about()?.textContent).toMatch(/React and Tailwind.*morphein/)
    fireEvent.pointerLeave(area)
    expect(about()).toBeNull()
    // A mouse that only passes by, while the page is busy.
    act(() => {
      fireEvent.pointerEnter(area, { pointerType: 'mouse' })
      fireEvent.pointerLeave(area)
    })
    expect(about()).toBeNull()
    fireEvent.pointerEnter(area, { pointerType: 'mouse' })
    fireEvent.click(info)
    fireEvent.pointerLeave(area)
    expect(about()).toBeTruthy()

    // Esc takes the link away that has the focus.
    const link = screen.getByRole('button', { name: 'Learn more' })
    link.focus()
    fireEvent.keyDown(link, { key: 'Escape' })
    expect(about()).toBeNull()
    expect(document.activeElement).toBe(info)
    expect(onCancel).not.toHaveBeenCalled()
    fireEvent.keyDown(info, { key: 'Escape' })
    expect(onCancel).toHaveBeenCalledOnce()

    fireEvent.click(info)
    fireEvent.pointerDown(about()!)
    fireEvent.blur(info)
    expect(about()).toBeTruthy()
    fireEvent.pointerDown(screen.getByPlaceholderText('My Rayfin App'))
    expect(about()).toBeNull()
  })

  it('says when the community examples can’t load, and tries again when asked', async () => {
    const gallery = { repoUrl: 'https://github.com/microsoft/awesome-rayfin', displayName: 'Awesome Rayfin', templates: [] }
    api().communityTemplates.mockRejectedValueOnce('GitHub isn’t reachable.').mockResolvedValue({ ok: true, gallery })
    await act(async () => renderCreate())
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Start from a community example' }))
    })
    expect(screen.getByText('GitHub isn’t reachable.')).toBeTruthy()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    })
    expect(api().communityTemplates).toHaveBeenCalledTimes(2)
    expect(screen.queryByText('GitHub isn’t reachable.')).toBeNull()
  })

  it('offers community examples on request, and goes back to the starter', async () => {
    const gallery = {
      repoUrl: 'https://github.com/microsoft/awesome-rayfin',
      displayName: 'Awesome Rayfin',
      templates: [
        { repoUrl: 'https://github.com/microsoft/awesome-rayfin', path: 'apps/field', name: 'Field technician', description: 'Jobs and visits.' },
        { repoUrl: 'https://github.com/microsoft/awesome-rayfin', path: 'apps/expenses', name: 'Expenses', description: 'Receipts and approvals.' }
      ]
    }
    api().communityTemplates.mockResolvedValue({ ok: true, gallery })
    vi.mocked(window.api.projects.rayfinLines).mockResolvedValue(['2.0', '1.36'])
    await act(async () => renderCreate())

    const versionPicker = { name: /Rayfin version/ }
    fireEvent.change(screen.getByRole('combobox', versionPicker), { target: { value: '1.36' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Start from a community example' }))
    })
    expect(api().communityTemplates).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('combobox', versionPicker)).toBeNull()
    expect(screen.queryByText(/if your npm registry doesn’t have the newest Rayfin packages/)).toBeNull()

    // Changing your mind returns to the starter.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Start from scratch instead' }))
    })
    expect(screen.getByRole('button', { name: 'Start from a community example' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Expenses/ })).toBeNull()
    expect((screen.getByRole('combobox', versionPicker) as HTMLSelectElement).value).toBe('1.36')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Start from a community example' }))
    })
    expect(api().communityTemplates).toHaveBeenCalledTimes(1)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Expenses/ }))
    })
    fireEvent.change(screen.getByPlaceholderText('My Rayfin App'), { target: { value: 'Spend' } })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create project' }))
    })
    expect(api().create).toHaveBeenLastCalledWith({
      name: 'Spend',
      template: 'https://github.com/microsoft/awesome-rayfin',
      templateName: 'Expenses'
    })
  })
})
