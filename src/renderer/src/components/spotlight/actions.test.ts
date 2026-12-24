import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StudioProject } from '@shared/ipc'
import { setLanguage } from '../../i18n'
import { buildActions, type ActionContext, type ActionHandlers } from './actions'
import { prepare, rank } from './rank'

const project: StudioProject = {
  id: 'p1',
  name: 'Contoso Expenses',
  path: 'C:\\projects\\contoso',
  addedAt: '2026-10-01T00:00:00Z',
  workspace: 'ws-1',
  lastDeploy: { url: 'https://contoso.example.com', status: 'success' }
}

function context(overrides: Partial<ActionContext> = {}): ActionContext {
  const handlers = new Proxy({} as Record<string, unknown>, {
    get: (target, key: string) => (target[key] ??= vi.fn())
  }) as unknown as ActionHandlers
  return {
    project,
    toolsReady: true,
    onProjectScreen: true,
    onHome: false,
    view: 'build',
    deployed: true,
    deploying: false,
    chatBusy: false,
    autoDeploy: true,
    inGallery: false,
    theme: 'dark',
    uiScale: 1,
    fabricSignedIn: true,
    canSignInToFabric: true,
    modKey: 'Ctrl',
    do: handlers,
    ...overrides
  }
}

const ids = (ctx: ActionContext): string[] => buildActions(ctx).map((a) => a.id)

describe('Search actions', () => {
  it('offers starting a project, but nothing about one, when none is open', () => {
    const offered = ids(context({ project: null, onProjectScreen: false, onHome: true }))
    expect(offered).toEqual(
      expect.arrayContaining(['action:new-project', 'action:open-folder', 'action:clone'])
    )
    expect(offered).not.toEqual(expect.arrayContaining(['action:view-code']))
    expect(offered.some((id) => /deploy|share|home|manage/.test(id))).toBe(false)
  })

  it('words a publish as the publish control does, and runs it', () => {
    const ctx = context({ pending: { changed: true, files: 3 } })
    const deploy = buildActions(ctx).find((a) => a.id === 'action:deploy')!
    expect(deploy.title).toBe('Publish 3 changes')
    deploy.run()
    expect(ctx.do.deploy).toHaveBeenCalled()
    expect(buildActions(context()).find((a) => a.id === 'action:deploy')?.title).toBe('Publish')
  })

  it('still finds Publish for someone who types deploy', () => {
    const prepared = prepare(buildActions(context()))
    const top = (query: string): string | undefined => rank(prepared, query)[0]?.item.id
    expect(top('deploy')).toBe('action:deploy')
    expect(top('redeploy')).toBe('action:deploy')
    expect(top('deploy after each chat turn')).toBe('action:auto-deploy')
  })

  it('finds the same repository picker by either provider', () => {
    const ctx = context()
    const items = prepare(buildActions(ctx))
    const hit = rank(items, 'ado')[0]?.item
    expect(hit?.title).toBe('From repo')
    expect(rank(items, 'clone github')[0]?.item.id).toBe(hit?.id)
    hit?.run()
    expect(ctx.do.clone).toHaveBeenCalledOnce()
  })

  it('holds publishing back while Copilot works on the app or a publish is running', () => {
    expect(ids(context({ chatBusy: true }))).not.toContain('action:deploy')
    expect(ids(context({ deploying: true }))).not.toContain('action:deploy')
  })

  it('shows the terminal or puts it away, even before the project’s packages are ready', () => {
    const closed = context({ toolsReady: false })
    const show = buildActions(closed).find((a) => a.id === 'action:terminal')!
    expect(show.title).toBe('Terminal')
    show.run()
    expect(closed.do.showTerminal).toHaveBeenCalledWith(true)

    const open = context({ terminalOpen: true })
    const hide = buildActions(open).find((a) => a.id === 'action:terminal')!
    expect(hide.title).toBe('Hide terminal')
    hide.run()
    expect(open.do.showTerminal).toHaveBeenCalledWith(false)

    const none = context({ project: null, onProjectScreen: false, onHome: true })
    expect(ids(none)).not.toEqual(expect.arrayContaining(['action:terminal']))
    expect(ids(none)).not.toEqual(expect.arrayContaining(['action:new-terminal']))
  })

  it('offers a team app its overview, not Publish or Share', () => {
    const team = {
      ...project,
      team: { workspaceId: 'w1', folder: 'apps/contoso' }
    } as StudioProject
    const offered = ids(context({ project: team, teamWorkspaceName: 'Finance' }))
    expect(offered).toContain('action:overview')
    expect(offered).not.toContain('action:deploy')
    expect(offered).not.toContain('action:share')
  })

  it('marks the current view, theme and text size', () => {
    const actions = buildActions(context({ view: 'code', theme: 'light', uiScale: 1.25 }))
    const hinted = actions.filter((a) => a.hint === 'Current').map((a) => a.id)
    expect(hinted).toEqual(['action:view-code', 'action:theme-light', 'action:text-size-125'])
  })

  it('switches publishing after each chat turn the other way', () => {
    const ctx = context({ autoDeploy: true })
    const toggle = buildActions(ctx).find((a) => a.id === 'action:auto-deploy')!
    expect(toggle.title).toBe('Turn off Publish after each chat turn')
    toggle.run()
    expect(ctx.do.setAutoDeploy).toHaveBeenCalledWith(false)
  })

  it('starts a new chat once there’s a conversation to clear and Copilot is done with it', () => {
    const ctx = context()
    rank(prepare(buildActions(ctx)), 'new chat')[0].item.run()
    expect(ctx.do.newChat).toHaveBeenCalledOnce()
    expect(ids(context({ chatEmpty: true }))).not.toContain('action:new-chat')
    expect(ids(context({ chatBusy: true }))).not.toContain('action:new-chat')
  })

  it('lists the keyboard shortcuts, with or without a project open', () => {
    const ctx = context({ project: null, onProjectScreen: false, onHome: true })
    rank(prepare(buildActions(ctx)), 'hotkeys')[0].item.run()
    expect(ctx.do.showShortcuts).toHaveBeenCalledOnce()
  })

  it('offers the app gallery, except from the gallery itself', () => {
    const ctx = context()
    const gallery = buildActions(ctx).find((a) => a.id === 'action:gallery')!
    gallery.run()
    expect(ctx.do.openGallery).toHaveBeenCalled()
    expect(rank(prepare(buildActions(ctx)), 'fabric apps')[0]?.item.id).toBe('action:gallery')
    expect(ids(context({ inGallery: true }))).not.toContain('action:gallery')
  })

  it('offers Ask your apps only while its experiment is on', () => {
    expect(ids(context())).not.toContain('action:ask-apps')
    const ctx = context({ askApps: true })
    buildActions(ctx)
      .find((a) => a.id === 'action:ask-apps')!
      .run()
    expect(ctx.do.openAskApps).toHaveBeenCalled()
    expect(rank(prepare(buildActions(ctx)), 'ask your apps')[0]?.item.id).toBe('action:ask-apps')
  })

  it('offers Add data and AI for the open app, found by what it adds', () => {
    const ctx = context()
    const action = buildActions(ctx).find((a) => a.id === 'action:add-data-ai')!
    expect(action.title).toBe('Add data and AI')
    action.run()
    expect(ctx.do.addDataAndAi).toHaveBeenCalled()
    const prepared = prepare(buildActions(ctx))
    expect(rank(prepared, 'foundry')[0]?.item.id).toBe('action:add-data-ai')
    expect(rank(prepared, 'lakehouse')[0]?.item.id).toBe('action:add-data-ai')
    expect(ids(context({ project: null, onProjectScreen: false, onHome: true }))).not.toContain(
      'action:add-data-ai'
    )
  })

  it('finds both MCP server management and making a tool directly', () => {
    const ctx = context()
    const manage = buildActions(ctx).find((a) => a.id === 'action:mcp-servers')!
    manage.run()
    expect(ctx.do.openMcpServers).toHaveBeenCalled()
    expect(rank(prepare(buildActions(ctx)), 'mcp')[0]?.item.id).toBe('action:mcp-servers')
    const make = rank(prepare(buildActions(ctx)), 'make a tool')[0].item
    make.run()
    expect(ctx.do.openToolMaker).toHaveBeenCalledOnce()
  })

  it('offers Fabric sign-in only once there’s a project to sign in with', () => {
    const signedOut = context({ fabricSignedIn: false })
    expect(ids(signedOut)).toContain('action:fabric-sign-in')
    expect(ids({ ...signedOut, canSignInToFabric: false })).not.toContain('action:fabric-sign-in')
  })

  it('exports the open app, and imports one from anywhere', () => {
    const ctx = context()
    const prepared = prepare(buildActions(ctx))
    const top = (query: string): string | undefined => rank(prepared, query)[0]?.item.id
    expect(top('export contoso')).toBe('action:export-project')
    expect(top('hand off')).toBe('action:export-project')
    expect(top('import')).toBe('action:import-project')
    buildActions(ctx)
      .find((a) => a.id === 'action:export-project')!
      .run()
    expect(ctx.do.exportProject).toHaveBeenCalled()

    const none = context({ project: null, onProjectScreen: false, onHome: true })
    expect(ids(none)).not.toContain('action:export-project')
    expect(ids(none)).toContain('action:import-project')
    const team = {
      ...project,
      team: { workspaceId: 'w1', folder: 'apps/contoso' }
    } as StudioProject
    expect(ids(context({ project: team }))).not.toContain('action:export-project')
  })
})

describe('Search actions in another language', () => {
  afterEach(async () => {
    await setLanguage('en')
    localStorage.clear()
  })

  it('finds an action by its translated title, and still by its English one', async () => {
    await setLanguage('de')
    const actions = buildActions(context())
    expect(actions.find((a) => a.id === 'action:settings')?.title).toBe('Einstellungen')
    const prepared = prepare(actions)
    const top = (query: string): string | undefined => rank(prepared, query)[0]?.item.id
    expect(top('einstellungen')).toBe('action:settings')
    // "Settings" isn't one of its keywords; the English title is.
    expect(top('settings')).toBe('action:settings')
    expect(top('deploy')).toBe('action:deploy')
  })
})
