import { useMemo, useState, type ComponentProps, type JSX } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type {
  ChatAdvisorFix,
  ChatAdvisorSummary,
  ChatEvent,
  ChatEventEnvelope,
  ChatPlanArtifact,
  ChatPlanQuestion,
  ChatSegment,
  ChatToolCall,
  FileDropEvent,
  SupportingReview
} from '@shared/ipc'
import { makeProject } from '../../test/harness'
import { deferred } from '../../test/deferred'
import { OverlayProvider } from '../overlay'
import type { PickedElement, PickTurn } from '../pick/useTouchUp'
import type { PendingShot } from './PreviewPane'
import type { FixOutcome } from '../advisor/lifecycle'
import { AdvisorFixContext, type AdvisorFixLinks } from './advisor/AdvisorFixSummary'
import ChatPanel, { reduceChatMessage, type OutboundPrompt, type UIChatMessage } from './ChatPanel'
import CreateProjectScreen from './CreateProjectScreen'
import { tryAgainPrompt, UNDONE_NOTE } from './chat/prompts'
import { invalidateCopilotModels } from '../copilotModels'
import { setPendingData } from '../fabricData'
import { setPendingModels, type ModelSource } from '../foundryModels'
import { setPendingFiles } from './chat/fileRefs'
import { stageImage } from './chat/images'

vi.mock('../monaco', () => ({}))
vi.mock('@monaco-editor/react', () => ({
  default: () => <textarea data-testid="plan-editor" />
}))
// jsdom has no canvas to re-encode an attached image with.
vi.mock('./chat/images', async (original) => ({
  ...(await original<typeof import('./chat/images')>()),
  toPngAndThumb: async (src: string) => ({ png: src, thumb: `${src}#thumb` }),
  stageImage: vi.fn(async (src: string) => ({ path: 'C:/tmp/drawn.png', thumb: `${src}#view` }))
}))
// The drawing editor has tests of its own; here it hands back a drawing.
vi.mock('./chat/ImageMarkup', () => ({
  ImageMarkup: ({
    label,
    onDone,
    onCancel
  }: {
    label: string
    onDone: (drawn: string | null) => void
    onCancel: () => void
  }) => (
    <div role="dialog" aria-label={label}>
      <button type="button" onClick={() => onDone('data:image/png;base64,DRAWN')}>
        Keep the drawing
      </button>
      <button type="button" onClick={onCancel}>
        Cancel drawing
      </button>
    </div>
  )
}))

/**
 * Guards issue #9: a typed-but-unsent prompt must survive ChatPanel unmounting.
 * The Build view renders ChatPanel only while `viewMode === 'build'`, so switching
 * to the Code tab tears the panel down; the composer draft is therefore lifted to
 * the parent (keyed by project) and re-seeded on remount. These tests exercise that
 * contract through a small parent harness that mirrors Workbench's draft plumbing.
 */

const PLACEHOLDER = /Message Fabricator about/i

interface InstalledApi {
  onChatEvent: ReturnType<typeof vi.fn>
  auth: { loginCopilot: ReturnType<typeof vi.fn> }
  chat: {
    send: ReturnType<typeof vi.fn>
    steer: ReturnType<typeof vi.fn>
    resolvePlan: ReturnType<typeof vi.fn>
    resolveQuestion: ReturnType<typeof vi.fn>
    exportPlan: ReturnType<typeof vi.fn>
  }
}

/** Minimal `window.api` surface ChatPanel touches on mount / while typing. */
function installApi(): InstalledApi {
  const api = {
    onChatEvent: vi.fn(() => () => {}),
    onProcLog: vi.fn(() => () => {}),
    auth: { loginCopilot: vi.fn(() => Promise.resolve({ ok: true, exitCode: 0 })) },
    chat: {
      suggest: vi.fn(() => Promise.resolve({ ok: false, suggestions: [] })),
      cancelSuggest: vi.fn(() => Promise.resolve(true)),
      setOptions: vi.fn(() => Promise.resolve(undefined)),
      listModels: vi.fn(() => Promise.resolve([])),
      autoTiers: vi.fn(async () => null),
      send: vi.fn(() =>
        Promise.resolve({ ok: true, filesModified: [], ranDeploy: false })
      ),
      steer: vi.fn(() => Promise.resolve({ steered: true })),
      resolvePlan: vi.fn(() => Promise.resolve(undefined)),
      resolveQuestion: vi.fn(() => Promise.resolve(undefined)),
      exportPlan: vi.fn(() => Promise.resolve(null)),
      reset: vi.fn(() => Promise.resolve(false))
    },
    mcp: { list: vi.fn(() => Promise.resolve([])) },
    projects: { files: { tree: vi.fn(() => Promise.resolve({ path: '', name: '', children: [] })) } },
    screenshot: { save: vi.fn(() => Promise.resolve('C:/tmp/shot.png')) }
  }
  ;(window as unknown as { api: unknown }).api = api
  return api
}

/**
 * Mirrors how Workbench keeps a per-project composer draft and conditionally
 * mounts ChatPanel. `onCode` flips the panel off (Code tab) and back (Build tab).
 */
function Harness({ initialDraft = '' }: { initialDraft?: string }): JSX.Element {
  const [drafts, setDrafts] = useState<Record<string, string>>(
    initialDraft ? { p1: initialDraft } : {}
  )
  const [onCode, setOnCode] = useState(false)
  const project = useMemo(() => makeProject('p1'), [])
  return (
    <div>
      <button type="button" onClick={() => setOnCode((v) => !v)}>
        toggle-tab
      </button>
      {!onCode && (
        <ChatPanel
          project={project}
          messages={[]}
          onChange={() => {}}
          draft={drafts.p1 ?? ''}
          onDraftChange={(value) => setDrafts((all) => ({ ...all, p1: value }))}
        />
      )}
    </div>
  )
}

function planArtifact(overrides: Partial<ChatPlanArtifact> = {}): ChatPlanArtifact {
  return {
    id: 'plan-1',
    phase: 'review',
    summary: 'Implement the durable workflow.',
    content: '# Plan\n\nImplement the durable workflow.',
    actions: ['interactive', 'autopilot'],
    recommendedAction: 'interactive',
    todos: [],
    dependencies: [],
    questions: [],
    liveRequestId: 'request-1',
    ...overrides
  }
}

function PlanHarness({
  plan,
  pending = true,
  onPlanExecutionStart
}: {
  plan: ChatPlanArtifact
  pending?: boolean
  onPlanExecutionStart?: () => void
}): JSX.Element {
  const [messages, setMessages] = useState<UIChatMessage[]>([
    {
      id: 'user-1',
      role: 'user',
      text: 'Improve the workflow',
      tools: [],
      pending: false
    },
    {
      id: 'assistant-1',
      role: 'assistant',
      text: '',
      tools: [],
      pending,
      interrupted: pending ? undefined : true,
      plan
    }
  ])
  return (
    <ChatPanel
      project={makeProject('p1')}
      messages={messages}
      onChange={(update) => setMessages(update)}
      draft=""
      onPlanExecutionStart={onPlanExecutionStart}
    />
  )
}

async function toggleTab(): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByText('toggle-tab'))
  })
}

let raf: typeof globalThis.requestAnimationFrame | undefined
let cancelRaf: typeof globalThis.cancelAnimationFrame | undefined

beforeEach(() => {
  localStorage.clear()
  installApi()
  // jsdom may not expose rAF; ChatPanel's scroll/flush effects rely on it.
  if (!globalThis.requestAnimationFrame) {
    raf = globalThis.requestAnimationFrame
    cancelRaf = globalThis.cancelAnimationFrame
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) =>
      setTimeout(() => cb(Date.now()), 0) as unknown as number) as typeof requestAnimationFrame
    globalThis.cancelAnimationFrame = ((id: number) =>
      clearTimeout(id)) as typeof cancelAnimationFrame
  }
})

afterEach(() => {
  cleanup()
  if (raf) {
    globalThis.requestAnimationFrame = raf
    globalThis.cancelAnimationFrame = cancelRaf as typeof cancelAnimationFrame
    raf = undefined
    cancelRaf = undefined
  }
  delete (window as unknown as { api?: unknown }).api
})

function AuthHarness({ onAuthChanged }: { onAuthChanged?: () => Promise<void> }): JSX.Element {
  const [messages, setMessages] = useState<UIChatMessage[]>([])
  const [draft, setDraft] = useState('')
  return (
    <ChatPanel project={makeProject('p1')} messages={messages} onChange={setMessages}
      draft={draft} onDraftChange={setDraft} onCopilotAuthChanged={onAuthChanged} />
  )
}

describe('ChatPanel first build', () => {
  it('offers free app ideas on a blank project, including after a chat without any edits', async () => {
    const project = makeProject('blank', { name: 'Bashful Badger', lastDeploy: undefined })
    Object.assign(window.api.projects, {
      checkName: vi.fn().mockResolvedValue({ ok: true }),
      rayfinLines: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({ ok: true, project })
    })
    vi.mocked(window.api.chat.reset).mockResolvedValue(false)
    const create = render(
      <OverlayProvider>
        <CreateProjectScreen initialName={project.name} onCancel={() => {}} />
      </OverlayProvider>
    )
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create project' }))
    })
    create.unmount()

    const chat = (messages: UIChatMessage[]) => (
      <ChatPanel project={project} messages={messages} onChange={() => {}} />
    )
    const welcome = render(chat([]))
    expect(screen.getByText('Apps you can build')).toBeTruthy()
    const ideas = screen.getAllByRole('button', { description: /^(Build|Create) / })
    expect(ideas).toHaveLength(4)
    expect(ideas.every((idea) => !/badger/i.test(idea.textContent ?? ''))).toBe(true)
    const expense = screen.getByRole('button', { name: /expense tracker/i })
    fireEvent.click(expense)
    const draft = screen.getByPlaceholderText(PLACEHOLDER) as HTMLTextAreaElement
    expect(draft.value).toBe('Build an expense tracker with receipt photos and monthly totals')
    expect(document.activeElement).toBe(draft)
    expect(window.api.chat.send).not.toHaveBeenCalled()
    welcome.unmount()

    // Switching tabs remounts the chat. Picking an idea isn't sending it.
    const { rerender } = render(chat([]))
    expect(screen.getByText('Apps you can build')).toBeTruthy()
    expect(window.api.chat.suggest).not.toHaveBeenCalled()
    rerender(chat([{ id: 'u1', role: 'user', text: 'What can I build?', tools: [], pending: false }]))
    fireEvent.click(screen.getByRole('button', { name: 'New chat' }))
    await act(async () => {
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'New chat' }))
    })
    rerender(chat([]))
    expect(screen.getByText('Apps you can build')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Generate ideas' })).toBeNull()
    expect(window.api.chat.suggest).not.toHaveBeenCalled()
  })

  it('neither guesses from a project name nor requests ideas when opening an existing app', async () => {
    const project = makeProject('existing', { name: 'Bashful Badger', template: 'universal-app' })
    await act(async () => {
      render(<ChatPanel project={project} messages={[]} onChange={() => {}} />)
    })
    expect(screen.getByText('Let’s build Bashful Badger')).toBeTruthy()
    expect(document.querySelector('.chat-ideas')).toBeNull()
    expect(window.api.chat.suggest).not.toHaveBeenCalled()
  })
})

describe('ChatPanel authentication recovery', () => {
  it('does not ask for a Copilot sign-in while the launch check is still running', async () => {
    installApi()
    const { rerender } = render(
      <ChatPanel project={makeProject('p1')} messages={[]} onChange={() => {}}
        copilotAuth={{ signedIn: false, checking: true }} />
    )
    expect(screen.queryByRole('button', { name: 'Sign in to Copilot' })).toBeNull()
    rerender(
      <ChatPanel
        project={makeProject('p1')}
        messages={[]}
        onChange={() => {}}
        copilotAuth={{ signedIn: false, ownModels: true }}
      />
    )
    expect(
      screen.queryByRole('button', { name: 'Sign in to Copilot' }),
      'their own models need no Copilot'
    ).toBeNull()
    const onManageKeys = vi.fn()
    rerender(
      <ChatPanel
        project={makeProject('p1')}
        messages={[]}
        onChange={() => {}}
        onManageKeys={onManageKeys}
        copilotAuth={{ signedIn: false, error: 'Session expired' }}
      />
    )
    expect(await screen.findByRole('button', { name: 'Sign in to Copilot' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Use your own models' }))
    expect(onManageKeys).toHaveBeenCalledOnce()
  })
  it('handles a failed result without streamed events and signs in without losing drafts or replaying', async () => {
    const api = installApi()
    api.chat.send.mockResolvedValue({ ok: false, error: 'Not logged in', filesModified: [], ranDeploy: false })
    const onAuthChanged = vi.fn(async () => {})
    render(<AuthHarness onAuthChanged={onAuthChanged} />)
    const composer = screen.getByPlaceholderText(PLACEHOLDER) as HTMLTextAreaElement
    fireEvent.change(composer, { target: { value: 'Build my dashboard' } })
    fireEvent.keyDown(composer, { key: 'Enter' })
    const signIn = await screen.findByRole('button', { name: 'Sign in to Copilot' })
    fireEvent.change(composer, { target: { value: 'Keep this unsent draft' } })
    fireEvent.click(signIn)
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Sign in to Copilot' })).toBeNull())
    expect(onAuthChanged).toHaveBeenCalledOnce()
    expect(api.chat.send).toHaveBeenCalledOnce()
    expect(composer.value).toBe('Keep this unsent draft')
    expect(screen.getByText('Build my dashboard')).toBeTruthy()
  })

  it('settles a rejected send and exposes the in-app sign-in action', async () => {
    const api = installApi()
    api.chat.send.mockRejectedValue(new Error('Not authenticated'))
    render(<AuthHarness />)
    const composer = screen.getByPlaceholderText(PLACEHOLDER)
    fireEvent.change(composer, { target: { value: 'Build my dashboard' } })
    fireEvent.keyDown(composer, { key: 'Enter' })
    await screen.findByText('Not authenticated')
    expect(screen.getByRole('button', { name: 'Sign in to Copilot' })).toBeTruthy()
  })
})

describe('ChatPanel composer draft', () => {
  it('preserves a typed-but-unsent prompt when navigating to Code and back (issue #9)', async () => {
    render(<Harness />)

    const ta = screen.getByPlaceholderText(PLACEHOLDER) as HTMLTextAreaElement
    await act(async () => {
      fireEvent.change(ta, { target: { value: 'build me a sales dashboard' } })
    })

    expect(ta.value).toBe('build me a sales dashboard')

    // Switch to the Code tab — ChatPanel unmounts.
    await toggleTab()
    expect(screen.queryByPlaceholderText(PLACEHOLDER)).toBeNull()

    // Return to Build — ChatPanel remounts and must restore the draft.
    await toggleTab()
    const restored = screen.getByPlaceholderText(PLACEHOLDER) as HTMLTextAreaElement
    expect(restored.value).toBe('build me a sales dashboard')
  })

  it('seeds the composer from the persisted draft on first mount', async () => {
    await act(async () => {
      render(<Harness initialDraft="a prompt I left earlier" />)
    })
    const ta = screen.getByPlaceholderText(PLACEHOLDER) as HTMLTextAreaElement
    expect(ta.value).toBe('a prompt I left earlier')
  })

  it('starts empty when there is no persisted draft', async () => {
    await act(async () => {
      render(<Harness />)
    })
    const ta = screen.getByPlaceholderText(PLACEHOLDER) as HTMLTextAreaElement
    expect(ta.value).toBe('')
  })
})

/** The chat with its messages held outside it, as the workbench does. */
function LiveChat({
  initial = [],
  ...props
}: { initial?: UIChatMessage[] } & Partial<ComponentProps<typeof ChatPanel>>): JSX.Element {
  const [messages, setMessages] = useState(initial)
  return (
    <ChatPanel project={makeProject('p1')} messages={messages} onChange={setMessages} {...props} />
  )
}

const asked = (id: string, text: string): UIChatMessage => ({
  id,
  role: 'user',
  text,
  tools: [],
  pending: false
})
const answered = (id: string, patch: Partial<UIChatMessage> = {}): UIChatMessage => ({
  id,
  role: 'assistant',
  text: 'Done.',
  tools: [],
  pending: false,
  ...patch
})
const composer = (): HTMLTextAreaElement =>
  screen.getByPlaceholderText(PLACEHOLDER) as HTMLTextAreaElement
const press = (init: KeyboardEventInit & { keyCode?: number }): Promise<void> =>
  act(async () => {
    fireEvent.keyDown(composer(), init)
  })
const type = (value: string): Promise<void> =>
  act(async () => {
    fireEvent.change(composer(), { target: { value } })
  })

describe('ChatPanel message box', () => {
  const handOff: OutboundPrompt = {
    id: 'o1',
    display: 'Fix the sign-in',
    prompt: 'Fix the sign-in',
    stage: true
  }

  it('adds what another view hands over after what’s typed, and never replaces it', () => {
    render(<LiveChat draft="Make the title blue" outbound={handOff} />)
    expect(composer().value).toBe('Make the title blue\n\nFix the sign-in')
    expect(window.api.chat.send).not.toHaveBeenCalled()
  })

  it('leaves Enter to an input method while it composes a word', async () => {
    render(<LiveChat draft="グラフ" />)
    await press({ key: 'Enter', isComposing: true })
    // WebKit ends composition before the key that ended it.
    await press({ key: 'Enter', keyCode: 229 })
    expect(window.api.chat.send).not.toHaveBeenCalled()
    await press({ key: 'Enter' })
    expect(window.api.chat.send).toHaveBeenCalledOnce()
  })

  it('brings back sent messages with the arrows from an empty box, and leaves an edited one be', async () => {
    const card = { ...asked('u3', 'Fix 2 issues'), prompt: 'A long Advisor prompt' }
    const sentMeanwhile = (text: string): ChatSegment => ({ kind: 'interjection', text })
    render(
      <LiveChat
        initial={[
          asked('u1', 'Add a chart'),
          answered('a1'),
          asked('u2', 'Make it blue'),
          answered('a2', { segments: [sentMeanwhile('Darker'), sentMeanwhile('Not that dark')] }),
          card,
          answered('a3')
        ]}
      />
    )
    const seen: string[] = []
    const up = ['ArrowUp', 'ArrowUp', 'ArrowUp', 'ArrowUp', 'ArrowUp']
    for (const key of [...up, 'ArrowDown', 'ArrowDown', 'ArrowDown', 'ArrowDown']) {
      await press({ key })
      seen.push(composer().value)
    }
    const sent = ['Not that dark', 'Darker', 'Make it blue', 'Add a chart']
    expect(seen).toEqual([...sent, 'Add a chart', 'Make it blue', 'Darker', 'Not that dark', ''])

    // Up moves through the message's own text, once the caret is in it.
    await press({ key: 'ArrowUp' })
    composer().setSelectionRange(0, 0)
    await press({ key: 'ArrowUp' })
    expect(composer().value).toBe('Not that dark')

    await type('Not that dark, please')
    await press({ key: 'ArrowUp' })
    expect(composer().value).toBe('Not that dark, please')
  })

  it('has the keyboard when it opens, unless someone uses it elsewhere, and when asked to', async () => {
    const elsewhere = document.body.appendChild(document.createElement('input'))
    elsewhere.focus()
    const { rerender, unmount } = render(<LiveChat />)
    expect(document.activeElement).toBe(elsewhere)
    rerender(<LiveChat focusRequest={1} />)
    expect(document.activeElement).toBe(composer())
    unmount()
    elsewhere.remove()

    render(<LiveChat />)
    expect(document.activeElement).toBe(composer())
  })

  it('says when a picture can’t be added, until the next message', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(window.api.screenshot.save).mockRejectedValue(new Error('disk full'))
    render(<LiveChat draft="Match this" onAddAttachment={vi.fn()} />)
    const picture = new File(['x'], 'mock.png', { type: 'image/png' })
    await act(async () => {
      fireEvent.paste(composer(), {
        clipboardData: { files: [picture], items: [{ kind: 'file', type: 'image/png', getAsFile: () => picture }] }
      })
    })
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Couldn’t add that picture. Try a PNG or JPEG file.'
    )
    await press({ key: 'Enter' })
    expect(screen.queryByRole('alert')).toBeNull()
    logged.mockRestore()
  })
})

describe('ChatPanel while its conversation loads', () => {
  it('neither greets a new app nor sends anything until the saved messages are there', async () => {
    const outbound: OutboundPrompt = { id: 'o1', display: 'Update', prompt: 'Update Rayfin' }
    const onOutboundConsumed = vi.fn()
    const chat = (messages: UIChatMessage[], loading: boolean): JSX.Element => (
      <ChatPanel
        project={makeProject('p1')}
        messages={messages}
        loading={loading}
        onChange={() => {}}
        draft="Add a chart"
        outbound={outbound}
        onOutboundConsumed={onOutboundConsumed}
      />
    )
    const { rerender } = render(chat([], true))
    expect(screen.getByRole('status', { name: 'Loading the conversation' })).toBeTruthy()
    expect(document.querySelector('.chat-welcome')).toBeNull()
    await press({ key: 'Enter' })
    expect(window.api.chat.send).not.toHaveBeenCalled()
    expect(onOutboundConsumed).not.toHaveBeenCalled()

    await act(async () => rerender(chat([asked('u1', 'Add a table'), answered('a1')], false)))
    expect(screen.getByText('Add a table')).toBeTruthy()
    expect(vi.mocked(window.api.chat.send).mock.calls.map((call) => call[2])).toEqual(['Update Rayfin'])
    expect(onOutboundConsumed).toHaveBeenCalledOnce()
  })
})

describe('ChatPanel stopping a turn', () => {
  const stopButton = (): HTMLButtonElement =>
    screen.getByRole('button', { name: 'Stop generating' }) as HTMLButtonElement

  it('shows that it’s stopping until the turn ends, then that you stopped it', async () => {
    const turn = deferred<{ ok: boolean; filesModified: string[]; ranDeploy: boolean }>()
    vi.mocked(window.api.chat.send).mockReturnValue(turn.promise)
    const cancel = vi.fn(async () => {})
    Object.assign(window.api.chat, { cancel })
    render(<LiveChat draft="Add a chart" />)
    await press({ key: 'Enter' })
    await act(async () => {
      fireEvent.click(stopButton())
    })
    expect(cancel).toHaveBeenCalledWith('p1')
    const stopping = screen.getByRole('button', { name: 'Stopping…' }) as HTMLButtonElement
    expect(stopping.disabled).toBe(true)
    // It won't take another message, which would be lost with the turn.
    await type('Make it blue')
    await press({ key: 'Enter' })
    expect(window.api.chat.steer).not.toHaveBeenCalled()
    expect(composer().value).toBe('Make it blue')

    await act(async () => turn.resolve({ ok: false, filesModified: [], ranDeploy: false }))
    expect(screen.getByText('You stopped this response.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Stopping…' })).toBeNull()
  })

  it('isn’t marked as stopped when it finished first, and can be stopped again when that failed', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const turn = deferred<{ ok: boolean; filesModified: string[]; ranDeploy: boolean }>()
    vi.mocked(window.api.chat.send).mockReturnValue(turn.promise)
    const cancel = vi.fn(async () => {}).mockRejectedValueOnce(new Error('ipc closed'))
    Object.assign(window.api.chat, { cancel })
    render(<LiveChat draft="Add a chart" />)
    await press({ key: 'Enter' })
    for (let i = 0; i < 2; i += 1) {
      await act(async () => {
        fireEvent.click(stopButton())
      })
    }
    expect(cancel).toHaveBeenCalledTimes(2)
    await act(async () => turn.resolve({ ok: true, filesModified: [], ranDeploy: false }))
    expect(screen.queryByText('You stopped this response.')).toBeNull()
    logged.mockRestore()
  })

  it('takes no answer to what the turn asked once you stop it', async () => {
    const turn = deferred<{ ok: boolean; filesModified: string[]; ranDeploy: boolean }>()
    vi.mocked(window.api.chat.send).mockReturnValue(turn.promise)
    Object.assign(window.api.chat, { cancel: vi.fn(async () => {}) })
    let emit: (envelope: ChatEventEnvelope) => void = () => {}
    window.api.onChatEvent = (callback) => {
      emit = callback
      return () => {}
    }
    render(<LiveChat draft="Add a chart" />)
    await press({ key: 'Enter' })
    const turnId = vi.mocked(window.api.chat.send).mock.calls[0][1]
    const event: ChatEvent = {
      type: 'agent-question',
      requestId: 'q1',
      question: 'Bar or line?',
      choices: ['Bar', 'Line'],
      allowFreeform: false
    }
    act(() => emit({ projectId: 'p1', turnId, event }))
    const bar = (await screen.findByRole('button', { name: 'Bar' })) as HTMLButtonElement
    expect(bar.disabled).toBe(false)
    await act(async () => {
      fireEvent.click(stopButton())
    })
    expect(bar.disabled).toBe(true)

    await act(async () => turn.resolve({ ok: false, filesModified: [], ranDeploy: false }))
    expect(screen.queryByRole('button', { name: 'Bar' })).toBeNull()
    expect(screen.getByText('Not answered before the turn was interrupted.')).toBeTruthy()
  })

  it('takes no decision on a plan or an approval either', () => {
    const review: SupportingReview = { id: 'r1', kind: 'apply', state: 'pending', reason: 'the dashboard', items: [] }
    const decisions = (stopped: boolean): boolean[] => {
      const waiting = answered('a1', {
        pending: true,
        turnId: 't1',
        stopped,
        plan: planArtifact(),
        supportingReviews: [review],
        segments: [{ kind: 'supporting', id: 'r1' }]
      })
      const { unmount } = render(<LiveChat initial={[asked('u1', 'Add a chart'), waiting]} />)
      const open = ['Build plan', 'Don’t apply'].map(
        (name) => !(screen.getByRole('button', { name }) as HTMLButtonElement).disabled
      )
      unmount()
      return open
    }
    expect(decisions(false)).toEqual([true, true])
    expect(decisions(true)).toEqual([false, false])
  })

  it('doesn’t tick off the work of a turn you stopped, and says what it changed is still there', () => {
    const app = 'src/App.tsx'
    const tools: ChatToolCall[] = [{ id: 't1', name: 'edit', title: app, paths: [app], state: 'success', added: 1 }]
    render(<LiveChat initial={[asked('u1', 'Add a chart'), answered('a1', { stopped: true, tools })]} />)
    expect(screen.getByText('You stopped this response. What it already changed is still in your app.')).toBeTruthy()
    expect(document.querySelector('.worklog-stopped')).toBeTruthy()
    expect(document.querySelector('.worklog-check')).toBeNull()
  })

  it('never sends a turn stopped while it was still being prepared', async () => {
    const onTurnStart = vi.fn<NonNullable<ComponentProps<typeof ChatPanel>['onTurnStart']>>()
    onTurnStart.mockImplementationOnce(
      (stopped) => new Promise((resolve) => stopped.addEventListener('abort', () => resolve()))
    )
    render(<LiveChat draft="Add a chart" onTurnStart={onTurnStart} />)
    await press({ key: 'Enter' })
    await act(async () => {
      fireEvent.click(stopButton())
    })
    expect(window.api.chat.send).not.toHaveBeenCalled()
    expect(screen.getByText('You stopped this response.')).toBeTruthy()

    await type('Add a table')
    await press({ key: 'Enter' })
    await waitFor(() => expect(window.api.chat.send).toHaveBeenCalledOnce())
  })

  it('makes what you add while a turn is still being prepared part of its message', async () => {
    const preparing = deferred<void>()
    const { send, steer } = window.api.chat
    vi.mocked(send).mockResolvedValueOnce({ ok: false, error: 'Offline', filesModified: [], ranDeploy: false })
    render(<LiveChat draft="Add a chart" onTurnStart={() => preparing.promise} />)
    await press({ key: 'Enter' })
    await type('In our brand colours')
    await press({ key: 'Enter' })
    await act(async () => preparing.resolve())
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    })
    const whole = 'Add a chart\n\nIn our brand colours'
    expect(vi.mocked(send).mock.calls.map((call) => call[2])).toEqual([whole, whole])
    expect(steer).not.toHaveBeenCalled()
    await press({ key: 'ArrowUp' })
    expect(composer().value).toBe(whole)
  })

  it('takes an older message along to the end when Resume sends it again, with what you add', async () => {
    const preparing = deferred<void>()
    const { send } = window.api.chat
    vi.mocked(send).mockResolvedValueOnce({ ok: false, error: 'Offline', filesModified: [], ranDeploy: false })
    const cutOff = answered('a1', { text: '', interrupted: true })
    render(
      <LiveChat
        initial={[asked('u1', 'Add a chart'), cutOff, asked('u2', 'Add a table'), answered('a2')]}
        onTurnStart={() => preparing.promise}
      />
    )
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
    })
    await type('In our brand colours')
    await press({ key: 'Enter' })
    const whole = 'Add a chart\n\nIn our brand colours'
    const said = [...document.querySelectorAll('.msg-text')].map((text) => text.textContent)
    expect(said).toEqual(['Add a table', 'Done.', whole])

    await act(async () => preparing.resolve())
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    })
    expect(vi.mocked(send).mock.calls.map((call) => call[2])).toEqual([whole, whole])
  })

  it('interrupts the turn with what you add once it’s sent', async () => {
    vi.mocked(window.api.chat.send).mockReturnValue(new Promise(() => {}))
    render(<LiveChat draft="Add a chart" onTurnStart={async () => {}} />)
    await press({ key: 'Enter' })
    await type('In our brand colours')
    await press({ key: 'Enter' })
    expect(window.api.chat.steer).toHaveBeenCalledWith('p1', 'In our brand colours', [])
  })
})

describe('ChatPanel undoing a turn', () => {
  const app = 'src/App.tsx'
  const edited: Partial<UIChatMessage> = {
    before: 'c0',
    after: 'c1',
    tools: [{ id: 't1', name: 'edit', title: app, paths: [app], state: 'success', added: 1 }]
  }
  const undoButtons = (): HTMLElement[] => screen.queryAllByRole('button', { name: 'Undo changes' })

  it('offers it on the latest finished turn that changed files, and holds new messages meanwhile', async () => {
    const onUndoTurn = vi.fn(async () => {})
    const turns = [asked('u1', 'Add a chart'), answered('a1', edited), asked('u2', 'Make it blue')]
    const chat = (undoingId?: string): JSX.Element => (
      <LiveChat
        initial={[...turns, answered('a2', edited)]}
        draft="Next"
        onUndoTurn={onUndoTurn}
        undoingId={undoingId}
      />
    )
    const { rerender, unmount } = render(chat())
    expect(undoButtons()).toHaveLength(1)
    fireEvent.click(undoButtons()[0])
    expect(onUndoTurn).toHaveBeenCalledWith('a2')
    rerender(chat('a2'))
    await press({ key: 'Enter' })
    expect((screen.getByRole('button', { name: 'Try again' }) as HTMLButtonElement).disabled).toBe(true)
    expect(window.api.chat.send).not.toHaveBeenCalled()
    rerender(chat())
    await press({ key: 'Enter' })
    expect(window.api.chat.send).toHaveBeenCalledOnce()
    unmount()

    // Not for a turn that runs, changed nothing, or started before Fabricator kept track.
    for (const turn of [
      { ...edited, pending: true },
      { before: 'c0' },
      { tools: edited.tools }
    ]) {
      const shown = render(<LiveChat initial={[...turns, answered('a2', turn)]} onUndoTurn={onUndoTurn} />)
      expect(undoButtons()).toHaveLength(0)
      shown.unmount()
    }
  })

  it('offers it for what a turn’s commands changed too', () => {
    const ran: Partial<UIChatMessage> = {
      before: 'c0',
      after: 'c1',
      tools: [{ id: 't1', name: 'powershell', title: 'npm install ms', state: 'success' }]
    }
    const show = (patch: Partial<UIChatMessage>): (() => void) =>
      render(
        <LiveChat initial={[asked('u1', 'Add ms'), answered('a1', { ...ran, ...patch })]} onUndoTurn={vi.fn(async () => {})} />
      ).unmount
    let hide = show({})
    expect(undoButtons()).toHaveLength(1)
    hide()
    hide = show({ undone: 'c2' })
    expect(screen.getByText('Undone')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Redo changes' })).toBeTruthy()
    hide()
    show({ stopped: true })
    expect(screen.getByText('You stopped this response. What it already changed is still in your app.')).toBeTruthy()
  })

  it('starts nothing else until it’s undone', async () => {
    const outbound: OutboundPrompt = { id: 'o1', display: 'Update', prompt: 'Update Rayfin' }
    const plan = planArtifact({ phase: 'interruptedExecution', liveRequestId: undefined })
    const failed = answered('a2', { ...edited, error: 'Rate limited' })
    const chat = (undoingId?: string): JSX.Element => (
      <LiveChat
        initial={[asked('u1', 'Plan it'), answered('a1', { plan }), asked('u2', 'Add a chart'), failed]}
        onUndoTurn={vi.fn(async () => {})}
        undoingId={undoingId}
        outbound={outbound}
      />
    )
    const { rerender } = render(chat('a2'))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Resume remaining work' }))
    })
    expect((screen.getByRole('button', { name: 'Retry' }) as HTMLButtonElement).disabled).toBe(true)
    expect(window.api.chat.send).not.toHaveBeenCalled()
    await act(async () => rerender(chat()))
    expect(vi.mocked(window.api.chat.send).mock.calls.map((call) => call[2])).toEqual(['Update Rayfin'])
  })

  it('waits while the app is being published, and says so', () => {
    render(
      <LiveChat
        initial={[asked('u1', 'Add a chart'), answered('a1', edited)]}
        onUndoTurn={vi.fn(async () => {})}
        deploying
        blockSubmitWhileDeploying
      />
    )
    const [undo] = undoButtons() as HTMLButtonElement[]
    expect(undo.disabled).toBe(true)
    expect(undo.title).toBe('Wait for publishing to finish')
  })

  it('offers to bring undone changes back, and tells Copilot about them with the next message', async () => {
    render(
      <LiveChat
        initial={[asked('u1', 'Add a chart'), answered('a1', { ...edited, undone: 'c2' })]}
        draft="Add a table instead"
        onUndoTurn={vi.fn(async () => {})}
      />
    )
    expect(screen.getByText('Undone')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Redo changes' })).toBeTruthy()
    await press({ key: 'Enter' })
    expect(vi.mocked(window.api.chat.send).mock.calls[0][2]).toBe(`${UNDONE_NOTE}Add a table instead`)
    // The transcript shows only what the user wrote.
    expect(screen.getByText('Add a table instead')).toBeTruthy()
  })

  it('keeps telling Copilot until a message gets through to it', async () => {
    const send = vi.mocked(window.api.chat.send)
    const offline = { ok: false, error: 'You’re offline.', filesModified: [], ranDeploy: false }
    render(
      <LiveChat
        initial={[asked('u1', 'Add a chart'), answered('a1', { ...edited, undone: 'c2' })]}
        draft="Add a table"
        onUndoTurn={vi.fn(async () => {})}
      />
    )
    send.mockResolvedValueOnce(offline)
    await press({ key: 'Enter' })
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    })
    await type('Make it blue')
    await press({ key: 'Enter' })
    expect(send.mock.calls.map((call) => call[2])).toEqual([
      `${UNDONE_NOTE}Add a table`,
      `${UNDONE_NOTE}Add a table`,
      'Make it blue'
    ])
  })
})

describe('ChatPanel new chat', () => {
  it('asks first when Search starts it, and sends nothing', async () => {
    const outbound: OutboundPrompt = { id: 'n1', display: '', prompt: '', newChat: true }
    render(<LiveChat initial={[asked('u1', 'Add a chart'), answered('a1')]} outbound={outbound} />)
    expect(within(screen.getByRole('dialog')).getByText('Start a new chat?')).toBeTruthy()
    expect(window.api.chat.reset).not.toHaveBeenCalled()
    expect(window.api.chat.send).not.toHaveBeenCalled()
  })

  it('keeps the conversation when starting over fails, and says so', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(window.api.chat.reset).mockRejectedValueOnce(new Error('ipc closed'))
    render(<LiveChat initial={[asked('u1', 'Add a chart'), answered('a1')]} />)
    fireEvent.click(screen.getByRole('button', { name: 'New chat' }))
    const dialog = screen.getByRole('dialog')
    const confirm = (): void => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'New chat' }))
    }
    await act(async () => confirm())
    expect(within(dialog).getByRole('alert').textContent).toMatch(/^Couldn’t start a new chat/)
    expect(screen.getByText('Add a chart')).toBeTruthy()

    await act(async () => confirm())
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByText('Add a chart')).toBeNull()
    logged.mockRestore()
  })
})

describe('ChatPanel Agent-mode entry', () => {
  const complexPrompt = [
    'Redesign authentication across the frontend and backend.',
    '1. Migrate token storage while preserving backward compatibility.',
    '2. Refactor the API middleware.',
    '3. Update the React sign-in flow and add integration tests.'
  ].join('\n')

  it('has no mode selector or Plan suggestion, even for a complex draft', async () => {
    render(
      <ChatPanel
        project={makeProject('p1')}
        messages={[]}
        onChange={() => {}}
        draft=""
      />
    )
    const input = screen.getByPlaceholderText(PLACEHOLDER)
    await act(async () => {
      fireEvent.change(input, { target: { value: complexPrompt } })
    })

    expect(screen.queryByText('This looks multi-step.')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Use Plan' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^(Agent|Plan|Autopilot)$/ })).toBeNull()
    expect(screen.getByRole('button', { name: /^Model:/ })).toBeTruthy()
  })

  it.each(['plan', 'autopilot'])('ignores a saved %s selection after remounting and sends as Agent', async (mode) => {
    const api = installApi()
    localStorage.setItem('rayfin.chatMode.p1', mode)
    const props = {
      project: makeProject('p1'),
      messages: [] as UIChatMessage[],
      onChange: () => {},
      draft: ''
    }
    const first = render(<ChatPanel {...props} />)
    first.unmount()
    render(<ChatPanel {...props} />)
    await act(async () => {
      const input = screen.getByPlaceholderText(PLACEHOLDER)
      fireEvent.change(input, { target: { value: complexPrompt } })
      fireEvent.keyDown(input, { key: 'Enter' })
    })
    expect(api.chat.send).toHaveBeenCalledWith('p1', expect.any(String), complexPrompt, [], 'agent')
  })

  it.each(['Retry', 'Resume', 'Try again'])('uses Agent for an ordinary %s despite a saved Autopilot selection', async (action) => {
    const api = installApi()
    localStorage.setItem('rayfin.chatMode.p1', 'autopilot')
    const prompt = 'Add a chart'
    const messages: UIChatMessage[] = [
      { id: 'u1', role: 'user', text: prompt, tools: [], pending: false },
      {
        id: 'a1',
        role: 'assistant',
        text: 'Previous response',
        tools: [],
        pending: false,
        error: action === 'Retry' ? 'Previous turn failed' : undefined,
        interrupted: action === 'Resume'
      }
    ]
    render(<ChatPanel project={makeProject('p1')} messages={messages} onChange={() => {}} draft="" />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: new RegExp(action) }))
    })
    expect(api.chat.send).toHaveBeenCalledWith(
      'p1',
      expect.any(String),
      action === 'Try again' ? tryAgainPrompt(prompt) : prompt,
      [],
      'agent'
    )
  })

  it('does not subscribe twice when the workbench owns chat events', () => {
    const api = installApi()
    render(
      <ChatPanel
        project={makeProject('p1')}
        messages={[]}
        onChange={() => {}}
        draft=""
        eventsManagedExternally
      />
    )
    expect(api.onChatEvent).not.toHaveBeenCalled()
  })
})

describe('ChatPanel Plan lifecycle integration', () => {
  it('writes the current plan before transitioning a live approval to execution', async () => {
    const api = installApi()
    const onPlanExecutionStart = vi.fn()
    render(
      <PlanHarness
        plan={planArtifact()}
        onPlanExecutionStart={onPlanExecutionStart}
      />
    )

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Build plan' }))
    })

    expect(api.chat.resolvePlan).toHaveBeenCalledWith(
      'p1',
      'request-1',
      'interactive',
      '# Plan\n\nImplement the durable workflow.',
      undefined
    )
    expect(screen.getByRole('button', { name: /expand plan progress/i })).toBeTruthy()
    expect(onPlanExecutionStart).toHaveBeenCalledTimes(1)
  })

  it('keeps a live plan actionable and surfaces the backend error when approval fails', async () => {
    const api = installApi()
    api.chat.resolvePlan.mockRejectedValueOnce(new Error('Could not save the edited plan'))
    render(<PlanHarness plan={planArtifact()} />)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Build plan' }))
    })

    expect(screen.getByText('Could not save the edited plan')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Build plan' }) as HTMLButtonElement).disabled).toBe(
      false
    )
  })

  it.each([
    { action: 'autopilot', label: 'Run in Autopilot' },
    { action: 'autopilot_fleet', label: 'Run with fleet' }
  ])('retains the explicit $action approval route', async ({ action, label }) => {
    const api = installApi()
    const onPlanExecutionStart = vi.fn()
    render(
      <PlanHarness
        plan={planArtifact({ actions: [action], recommendedAction: action })}
        onPlanExecutionStart={onPlanExecutionStart}
      />
    )
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: label }))
    })
    expect(api.chat.resolvePlan).toHaveBeenCalledWith(
      'p1',
      'request-1',
      action,
      '# Plan\n\nImplement the durable workflow.',
      undefined
    )
    expect(onPlanExecutionStart).toHaveBeenCalledOnce()
  })

  it('tells the agent to reconcile todos when approving a directly edited plan', async () => {
    const api = installApi()
    render(<PlanHarness plan={planArtifact({ edited: true, content: '# Edited plan' })} />)

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Build plan' }))
    })

    expect(api.chat.resolvePlan).toHaveBeenCalledWith(
      'p1',
      'request-1',
      'interactive',
      '# Edited plan',
      expect.stringContaining('reconcile the structured todos')
    )
  })

  it('routes composer feedback through plan revision instead of a generic interjection', async () => {
    const api = installApi()
    const onPlanExecutionStart = vi.fn()
    render(
      <PlanHarness
        plan={planArtifact()}
        onPlanExecutionStart={onPlanExecutionStart}
      />
    )
    const input = screen.getByPlaceholderText(PLACEHOLDER)

    await act(async () => {
      fireEvent.change(input, { target: { value: 'Split the UI work into two steps' } })
      fireEvent.keyDown(input, { key: 'Enter' })
    })

    expect(api.chat.resolvePlan).toHaveBeenCalledWith(
      'p1',
      'request-1',
      'keep_planning',
      '# Plan\n\nImplement the durable workflow.',
      'Split the UI work into two steps'
    )
    expect(api.chat.steer).not.toHaveBeenCalled()
    expect(onPlanExecutionStart).not.toHaveBeenCalled()
    expect(screen.getByText('Revising the plan…')).toBeTruthy()
    expect(screen.getByText('Split the UI work into two steps')).toBeTruthy()
  })

  it.each(['interactive', 'autopilot', 'autopilot_fleet'])('resumes unfinished work via %s without changing the next ordinary message mode', async (action) => {
    const api = installApi()
    render(
      <PlanHarness
        pending={false}
        plan={planArtifact({
          phase: 'interruptedExecution',
          selectedAction: action,
          liveRequestId: undefined,
          todos: [
            { id: 'done', title: 'Finished step', status: 'done' },
            { id: 'next', title: 'Remaining step', status: 'pending' }
          ]
        })}
      />
    )

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Resume remaining work' }))
    })

    await waitFor(() => expect(api.chat.send).toHaveBeenCalled())
    const calls = api.chat.send.mock.calls
    const [, , prompt, , mode] = calls[calls.length - 1] ?? []
    expect(mode).toBe(action === 'interactive' ? 'agent' : 'autopilot')
    expect(prompt).toContain('next: Remaining step')
    expect(prompt).toContain('done: Finished step')
    expect(prompt).toContain('do not redo')

    await act(async () => {
      const input = screen.getByPlaceholderText(PLACEHOLDER)
      fireEvent.change(input, { target: { value: 'Update the heading' } })
      fireEvent.keyDown(input, { key: 'Enter' })
    })
    expect(api.chat.send).toHaveBeenLastCalledWith(
      'p1', expect.any(String), 'Update the heading', [], 'agent'
    )
  })

  it('continues an interrupted planning turn in Plan mode without a selector', async () => {
    const api = installApi()
    render(
      <PlanHarness
        pending={false}
        plan={planArtifact({ phase: 'interruptedReview', content: '', liveRequestId: undefined })}
      />
    )
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Continue planning' }))
    })
    expect(api.chat.send).toHaveBeenCalledWith(
      'p1', expect.any(String), expect.stringContaining('Do not implement yet.'), [], 'plan'
    )
  })
})

/**
 * Regression: the embedded agent's `ask_user` tool was silently dropped in Agent
 * mode (the Rust `UserInputHandler` returned `None` when not in Plan mode), so the
 * tool resolved with "no response" and the user was never prompted. Agent-mode
 * questions now surface as a standalone question card, answered the same way a
 * Plan-mode clarifying question is.
 */
describe('ChatPanel Agent-mode ask_user questions', () => {
  function AgentQuestionHarness({ question }: { question: ChatPlanQuestion }): JSX.Element {
    const [messages, setMessages] = useState<UIChatMessage[]>([
      { id: 'user-1', role: 'user', text: 'Build the landing page', tools: [], pending: false },
      { id: 'assistant-1', role: 'assistant', text: '', tools: [], pending: true, questions: [question] }
    ])
    return (
      <ChatPanel
        project={makeProject('p1')}
        messages={messages}
        onChange={(update) => setMessages(update)}
        draft=""
      />
    )
  }

  const pendingAssistant: UIChatMessage = {
    id: 'assistant-1',
    role: 'assistant',
    text: '',
    tools: [],
    pending: true
  }

  it('reduceChatMessage surfaces an agent-question as a pending standalone question', () => {
    const next = reduceChatMessage(pendingAssistant, {
      type: 'agent-question',
      requestId: 'q1',
      question: 'Which theme?',
      choices: ['Light', 'Dark'],
      allowFreeform: true
    })
    // Agent-mode questions must NOT create a Plan artifact.
    expect(next.plan).toBeUndefined()
    expect(next.questions).toEqual([
      {
        id: 'q1',
        question: 'Which theme?',
        choices: ['Light', 'Dark'],
        allowFreeform: true,
        state: 'pending'
      }
    ])
  })

  it('reduceChatMessage marks a standalone question answered on resolution', () => {
    const asked = reduceChatMessage(pendingAssistant, {
      type: 'agent-question',
      requestId: 'q1',
      question: 'Which theme?',
      allowFreeform: true
    })
    const resolved = reduceChatMessage(asked, {
      type: 'plan-question-resolved',
      requestId: 'q1',
      answer: 'Dark'
    })
    expect(resolved.plan).toBeUndefined()
    expect(resolved.questions?.[0]).toMatchObject({ id: 'q1', state: 'answered', answer: 'Dark' })
  })

  it('renders a standalone question and answers a preset choice via resolveQuestion', async () => {
    const api = installApi()
    render(
      <AgentQuestionHarness
        question={{
          id: 'q1',
          question: 'Which theme should the site use?',
          choices: ['Light', 'Dark'],
          allowFreeform: false,
          state: 'pending'
        }}
      />
    )
    expect(screen.getByText('Fabricator needs your input')).toBeTruthy()
    expect(screen.getByText('Which theme should the site use?')).toBeTruthy()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Dark' }))
    })

    expect(api.chat.resolveQuestion).toHaveBeenCalledWith('q1', 'Dark', false)
  })

  it('answers a standalone question with a free-form reply', async () => {
    const api = installApi()
    render(
      <AgentQuestionHarness
        question={{
          id: 'q1',
          question: 'Describe the tone you want.',
          allowFreeform: true,
          state: 'pending'
        }}
      />
    )
    const box = screen.getByPlaceholderText(/Type an answer/)
    await act(async () => {
      fireEvent.change(box, { target: { value: 'Warm and playful' } })
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    })

    expect(api.chat.resolveQuestion).toHaveBeenCalledWith('q1', 'Warm and playful', true)
  })

  /**
   * Regression: the question card was appended to the *end* of the turn body, so
   * it slid further down the transcript as the rest of the turn kept streaming
   * (and ended up below the turn summary once the turn settled). It is now
   * anchored as a `'question'` segment where it was asked and rendered inline in
   * the chronological feed, so it stays docked at that point.
   */
  it('reduceChatMessage anchors an agent-question in the feed where it was asked', () => {
    const withTool = reduceChatMessage(
      { ...pendingAssistant, segments: [{ kind: 'text', text: 'Checking the deck.' }] },
      {
        type: 'tool-start',
        tool: { id: 't1', name: 'ask_user', title: 'ask_user', state: 'running' }
      }
    )
    const asked = reduceChatMessage(withTool, {
      type: 'agent-question',
      requestId: 'q1',
      question: 'Which theme?',
      allowFreeform: true
    })
    expect(asked.segments).toEqual([
      { kind: 'text', text: 'Checking the deck.' },
      { kind: 'tool', id: 't1' },
      { kind: 'question', id: 'q1' }
    ])

    // Later output appends *after* the anchor — the card does not drift down.
    const streamed = reduceChatMessage(asked, { type: 'delta', text: 'Now editing.' })
    expect((streamed.segments ?? []).slice(-1)[0]).toEqual({ kind: 'text', text: 'Now editing.' })
    expect(streamed.segments?.[2]).toEqual({ kind: 'question', id: 'q1' })

    // Re-emitting the same request id must not duplicate the anchor.
    const again = reduceChatMessage(streamed, {
      type: 'agent-question',
      requestId: 'q1',
      question: 'Which theme?',
      allowFreeform: true
    })
    expect(again.segments?.filter((s) => s.kind === 'question')).toHaveLength(1)
  })

  it('renders an anchored question inline in the feed, not after the turn body', () => {
    installApi()
    render(
      <ChatPanel
        project={makeProject('p1')}
        messages={[
          {
            id: 'assistant-1',
            role: 'assistant',
            text: 'Now editing.',
            tools: [],
            pending: true,
            segments: [
              { kind: 'question', id: 'q1' },
              { kind: 'text', text: 'Now editing.' }
            ],
            questions: [
              {
                id: 'q1',
                question: 'Which theme should the site use?',
                choices: ['Light', 'Dark'],
                allowFreeform: false,
                state: 'pending'
              }
            ]
          }
        ]}
        onChange={() => {}}
        draft=""
      />
    )
    const feed = document.querySelector('.turn-feed')
    expect(feed).toBeTruthy()
    const card = feed?.querySelector('.chat-agent-questions')
    expect(card).toBeTruthy()
    // Exactly one card (the trailing fallback block must not double-render it),
    // and it sits before the prose that streamed after the question.
    expect(document.querySelectorAll('.chat-agent-questions')).toHaveLength(1)
    expect(card?.parentElement).toBe(feed)
    const after = feed?.children[1]
    expect(after?.textContent).toContain('Now editing.')
  })
})

/**
 * Guards issue #13: on a long prompt the caret drifted from the typed text
 * ("typing occurs below the cursor line") because the transparent textarea and
 * the `.composer-highlight` overlay scrolled independently and were reconciled
 * only by the textarea's `onScroll`. The composer now shares a single scrollport
 * (`.composer-input-sizer`) so the two layers can never desync; because the
 * textarea can no longer scroll internally, ChatPanel scrolls that shared
 * scrollport itself to keep the caret visible.
 *
 * jsdom performs no layout, so real scroll geometry is faked: the scrollport is
 * made to overflow and the caret's measured rect is stubbed below the viewport.
 */
describe('ChatPanel composer scrollport (issue #13)', () => {
  const rect = (top: number, bottom: number): DOMRect =>
    (({
      top,
      bottom,
      left: 0,
      right: 0,
      width: 1,
      height: bottom - top,
      x: 0,
      y: top,
      toJSON: () => ({})
    }) as DOMRect)

  it('renders the textarea and highlight overlay inside one shared scrollport', async () => {
    await act(async () => {
      render(
        <ChatPanel project={makeProject('p1')} messages={[]} onChange={() => {}} draft="" />
      )
    })
    const sizer = document.querySelector('.composer-input-sizer')
    const textarea = document.querySelector('.composer-input')
    const highlight = document.querySelector('.composer-highlight')
    expect(sizer).not.toBeNull()
    expect(textarea).not.toBeNull()
    expect(highlight).not.toBeNull()
    // Both visible layers live in the same scroll container — the invariant that
    // makes caret/text drift structurally impossible.
    expect(sizer?.contains(textarea)).toBe(true)
    expect(sizer?.contains(highlight)).toBe(true)
  })

  it('scrolls the shared scrollport to reveal the caret when a long prompt overflows', async () => {
    const longPrompt = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join('\n')
    await act(async () => {
      render(
        <ChatPanel
          project={makeProject('p1')}
          messages={[]}
          onChange={() => {}}
          draft={longPrompt}
        />
      )
    })
    const ta = screen.getByPlaceholderText(PLACEHOLDER) as HTMLTextAreaElement
    const sizer = document.querySelector('.composer-input-sizer') as HTMLElement

    // Drain the reveal frame queued on mount (it early-returns with no layout),
    // so the only trigger left is re-entering the field below.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50))
    })

    // Fake an overflowing scrollport whose visible band is 100px tall.
    Object.defineProperty(sizer, 'clientHeight', { value: 100, configurable: true })
    Object.defineProperty(sizer, 'scrollHeight', { value: 400, configurable: true })
    sizer.getBoundingClientRect = () => rect(0, 100)
    // jsdom's Range has no getBoundingClientRect; report the caret ~380px down in
    // content space (below the visible band) so the reveal has to scroll.
    const proto = Range.prototype as unknown as { getBoundingClientRect?: () => DOMRect }
    const origRangeRect = proto.getBoundingClientRect
    proto.getBoundingClientRect = () => rect(380 - sizer.scrollTop, 396 - sizer.scrollTop)

    sizer.scrollTop = 0
    ta.setSelectionRange(longPrompt.length, longPrompt.length)
    // Re-enter the field (the issue's repro) and let the queued frame run.
    await act(async () => {
      fireEvent.focus(ta)
      await new Promise((r) => setTimeout(r, 50))
    })

    // Scrolled so the caret's bottom (396) sits at the viewport bottom: 396 - 100.
    expect(sizer.scrollTop).toBe(296)
    proto.getBoundingClientRect = origRangeRect
  })
})

/**
 * Live local preview: the host starts the project's Vite dev server
 * when a turn begins, so ChatPanel exposes an `onTurnStart` hook. It must fire
 * exactly once per fresh turn (a send), and only when a turn actually starts —
 * not on mount or while typing.
 */
describe('ChatPanel onTurnStart (live local preview hook)', () => {
  it('fires onTurnStart once when a fresh turn is dispatched', async () => {
    const onTurnStart = vi.fn()
    await act(async () => {
      render(
        <ChatPanel
          project={makeProject('p1')}
          messages={[]}
          onChange={() => {}}
          draft=""
          onTurnStart={onTurnStart}
        />
      )
    })

    const ta = screen.getByPlaceholderText(PLACEHOLDER) as HTMLTextAreaElement
    await act(async () => {
      fireEvent.change(ta, { target: { value: 'add a bar chart' } })
    })
    // Typing must not start a turn.
    expect(onTurnStart).not.toHaveBeenCalled()

    // Enter dispatches the turn → the hook fires so the host can start Vite.
    await act(async () => {
      fireEvent.keyDown(ta, { key: 'Enter' })
    })
    expect(onTurnStart).toHaveBeenCalledTimes(1)
    expect((window as unknown as { api: { chat: { send: unknown } } }).api.chat.send).toHaveBeenCalled()
  })

  it('does not fire onTurnStart on an empty send', async () => {
    const onTurnStart = vi.fn()
    await act(async () => {
      render(
        <ChatPanel
          project={makeProject('p1')}
          messages={[]}
          onChange={() => {}}
          draft=""
          onTurnStart={onTurnStart}
        />
      )
    })

    const ta = screen.getByPlaceholderText(PLACEHOLDER) as HTMLTextAreaElement
    // Enter with an empty composer is a no-op — no turn, no dev server.
    await act(async () => {
      fireEvent.keyDown(ta, { key: 'Enter' })
    })
    expect(onTurnStart).not.toHaveBeenCalled()
  })

  // The host may ask the user to settle a port conflict (and push a new port to
  // Fabric) before Copilot starts, so the turn waits for the hook.
  it('sends the turn only after an async onTurnStart settles', async () => {
    const gate = deferred<void>()
    const onTurnStart = vi.fn(() => gate.promise)
    const send = (window as unknown as { api: { chat: { send: ReturnType<typeof vi.fn> } } }).api.chat.send
    await act(async () => {
      render(
        <ChatPanel project={makeProject('p1')} messages={[]} onChange={() => {}} draft="" onTurnStart={onTurnStart} />
      )
    })
    const ta = screen.getByPlaceholderText(PLACEHOLDER) as HTMLTextAreaElement
    await act(async () => {
      fireEvent.change(ta, { target: { value: 'add a bar chart' } })
    })
    await act(async () => {
      fireEvent.keyDown(ta, { key: 'Enter' })
    })
    expect(onTurnStart).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()

    await act(async () => {
      gate.resolve()
    })
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
  })

  it('still sends the turn when onTurnStart fails', async () => {
    const onTurnStart = vi.fn(() => Promise.reject(new Error('port check failed')))
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const send = (window as unknown as { api: { chat: { send: ReturnType<typeof vi.fn> } } }).api.chat.send
    await act(async () => {
      render(
        <ChatPanel project={makeProject('p1')} messages={[]} onChange={() => {}} draft="" onTurnStart={onTurnStart} />
      )
    })
    const ta = screen.getByPlaceholderText(PLACEHOLDER) as HTMLTextAreaElement
    await act(async () => {
      fireEvent.change(ta, { target: { value: 'add a bar chart' } })
    })
    await act(async () => {
      fireEvent.keyDown(ta, { key: 'Enter' })
    })
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    expect(logged).toHaveBeenCalled()
    logged.mockRestore()
  })
})

/**
 * Live local preview lifecycle: submitting a new turn while a deploy is in flight
 * used to leave the local preview unable to start (and never come back). The host
 * pauses submitting during a deploy — typing stays enabled — so
 * a turn never overlaps a deploy.
 */
describe('ChatPanel submit-pause while deploying', () => {
  const sendMock = (): ReturnType<typeof vi.fn> =>
    (window as unknown as { api: { chat: { send: ReturnType<typeof vi.fn> } } }).api.chat.send

  it('blocks a new turn while deploying (typing stays enabled)', async () => {
    const onTurnStart = vi.fn()
    await act(async () => {
      render(
        <ChatPanel
          project={makeProject('p1')}
          messages={[]}
          onChange={() => {}}
          draft=""
          onTurnStart={onTurnStart}
          deploying
          blockSubmitWhileDeploying
        />
      )
    })

    const ta = screen.getByPlaceholderText(PLACEHOLDER) as HTMLTextAreaElement
    // Typing is still allowed during a deploy.
    await act(async () => {
      fireEvent.change(ta, { target: { value: 'do a thing' } })
    })
    expect(ta.value).toBe('do a thing')
    expect(ta.disabled).toBe(false)

    // Enter must NOT dispatch a turn while deploying.
    await act(async () => {
      fireEvent.keyDown(ta, { key: 'Enter' })
    })
    expect(onTurnStart).not.toHaveBeenCalled()
    expect(sendMock()).not.toHaveBeenCalled()
    // The draft is preserved (not cleared) so it can be sent once the deploy lands.
    expect(ta.value).toBe('do a thing')
  })

  it('allows submitting when the host has not requested a deployment interlock', async () => {
    const onTurnStart = vi.fn()
    await act(async () => {
      render(
        <ChatPanel
          project={makeProject('p1')}
          messages={[]}
          onChange={() => {}}
          draft=""
          onTurnStart={onTurnStart}
          deploying
        />
      )
    })

    const ta = screen.getByPlaceholderText(PLACEHOLDER) as HTMLTextAreaElement
    await act(async () => {
      fireEvent.change(ta, { target: { value: 'do a thing' } })
    })
    await act(async () => {
      fireEvent.keyDown(ta, { key: 'Enter' })
    })
    // Without the block, a deploy doesn't stop the user from queuing a turn.
    expect(onTurnStart).toHaveBeenCalledTimes(1)
    expect(sendMock()).toHaveBeenCalled()
  })
})

describe('ChatPanel before the first publish', () => {
  it('builds an app that has never been published', async () => {
    const onTurnStart = vi.fn()
    await act(async () => {
      render(
        <ChatPanel
          project={makeProject('p1', { lastDeploy: undefined })}
          messages={[]}
          onChange={() => {}}
          draft=""
          onTurnStart={onTurnStart}
        />
      )
    })
    const ta = screen.getByPlaceholderText(PLACEHOLDER) as HTMLTextAreaElement
    await act(async () => {
      fireEvent.change(ta, { target: { value: 'Add a task list' } })
    })
    await act(async () => {
      fireEvent.keyDown(ta, { key: 'Enter' })
    })
    expect(onTurnStart).toHaveBeenCalledTimes(1)
    expect(
      (window as unknown as { api: { chat: { send: ReturnType<typeof vi.fn> } } }).api.chat.send
    ).toHaveBeenCalled()
  })
})

describe('ChatPanel images and the chosen model', () => {
  it('holds images back from a model on your own key that can’t read them', async () => {
    const api = (window as unknown as { api: { chat: { listModels: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn> } } }).api
    api.chat.listModels.mockResolvedValue([
      {
        id: 'openai/o3-mini',
        name: 'o3-mini',
        supportedReasoningEfforts: ['low', 'medium', 'high'],
        vision: false,
        byok: { provider: 'openai', providerName: 'OpenAI', ready: true }
      }
    ])
    invalidateCopilotModels()
    await act(async () => {
      render(
        <ChatPanel
          project={makeProject('p1', { model: 'openai/o3-mini' })}
          messages={[]}
          onChange={() => {}}
          draft="What does this screen show?"
          attachments={[{ path: 'C:/tmp/shot.png', thumb: 'data:image/png;base64,AAAA' }]}
        />
      )
    })

    expect(await screen.findByText(/o3-mini can’t read images\. Remove the images/)).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(true)
    await act(async () => {
      fireEvent.keyDown(screen.getByPlaceholderText(PLACEHOLDER), { key: 'Enter' })
    })
    expect(api.chat.send).not.toHaveBeenCalled()
  })
})

describe('ChatPanel plugins', () => {
  it('saves a plugin for this app’s chat, and turns it back when that fails', async () => {
    const api = (window as unknown as { api: { chat: Record<string, ReturnType<typeof vi.fn>> } })
      .api
    api.chat.setPlugin = vi
      .fn()
      .mockResolvedValueOnce(['fabric-iq'])
      .mockRejectedValueOnce(new Error('Project not found.'))
    const onOptionsChanged = vi.fn()
    render(
      <ChatPanel
        project={makeProject('p1')}
        messages={[]}
        onChange={() => {}}
        onOptionsChanged={onOptionsChanged}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Plugins' }))
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /Fabric IQ/ }))
    expect(api.chat.setPlugin).toHaveBeenLastCalledWith('p1', 'fabric-iq', true)
    await waitFor(() => expect(onOptionsChanged).toHaveBeenCalledOnce())
    expect(screen.getByRole('button', { name: 'Plugins: Fabric IQ' })).toBeTruthy()

    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /Fabric IQ/ }))
    expect(api.chat.setPlugin).toHaveBeenLastCalledWith('p1', 'fabric-iq', false)
    expect(
      screen.getByRole('menuitemcheckbox', { name: /Fabric IQ/ }).getAttribute('aria-checked')
    ).toBe('false')
    await waitFor(() =>
      expect(
        screen.getByRole('menuitemcheckbox', { name: /Fabric IQ/ }).getAttribute('aria-checked')
      ).toBe('true')
    )
    expect(onOptionsChanged).toHaveBeenCalledOnce()
  })
})

/**
 * Perf guard (P1): streamed `delta` events must be coalesced. The SDK emits one
 * IPC event per token; applying each individually re-parsed the growing markdown
 * bubble ~60×/s. ChatPanel now buffers deltas and flushes on a fixed time budget,
 * so many deltas within one interval collapse into a single `onChange`. Structural
 * events still drain the buffer immediately (covered by other suites).
 */
describe('ChatPanel streamed delta coalescing (P1)', () => {
  /** A live assistant turn (`turnId` set, pending) plus its user prompt. */
  const seed = (): UIChatMessage[] => [
    { id: 'u1', role: 'user', text: 'hi', tools: [], pending: false },
    {
      id: 'a1',
      role: 'assistant',
      text: '',
      tools: [],
      segments: [],
      pending: true,
      turnId: 't1',
      startedAt: Date.now()
    }
  ]

  function StreamHarness({
    track
  }: {
    track: (updater: (prev: UIChatMessage[]) => UIChatMessage[]) => void
  }): JSX.Element {
    const project = useMemo(() => makeProject('p1'), [])
    const [messages, setMessages] = useState<UIChatMessage[]>(seed)
    return (
      <ChatPanel
        project={project}
        messages={messages}
        onChange={(updater) => {
          track(updater)
          setMessages((prev) => updater(prev))
        }}
        draft=""
        onDraftChange={() => {}}
      />
    )
  }

  it('buffers many deltas into a single flush, then renders the joined text', async () => {
    vi.useFakeTimers()
    try {
      // Capture the live chat-event subscriber so the test can emit like the native side.
      let handler: ((env: ChatEventEnvelope) => void) | null = null
      ;(
        window as unknown as {
          api: { onChatEvent: (cb: (env: ChatEventEnvelope) => void) => () => void }
        }
      ).api.onChatEvent = (cb) => {
        handler = cb
        return () => {
          handler = null
        }
      }
      const emit = (text: string): void =>
        handler?.({ projectId: 'p1', turnId: 't1', event: { type: 'delta', text } })

      const track = vi.fn()
      await act(async () => {
        render(<StreamHarness track={track} />)
      })

      // Ignore any mount-time onChange; only count flushes caused by the deltas below.
      track.mockClear()

      // Emit four tokens without advancing the clock. They must be buffered, not
      // applied one-by-one — so no flush has run and nothing is rendered yet.
      await act(async () => {
        emit('Hello')
        emit(', ')
        emit('brave ')
        emit('world')
      })
      expect(track).toHaveBeenCalledTimes(0)
      expect(screen.queryByText(/Hello, brave world/)).toBeNull()

      // Cross the flush interval: the whole buffer lands in exactly one update.
      await act(async () => {
        vi.advanceTimersByTime(200)
      })
      expect(track).toHaveBeenCalledTimes(1)
      expect(screen.getByText(/Hello, brave world/)).not.toBeNull()
    } finally {
      vi.clearAllTimers()
      vi.useRealTimers()
    }
  })
})

/**
 * Design mode ("visual chat"): changes queued in the preview show as chips in
 * the composer and go out as ONE turn. The transcript shows the note plus a
 * Design card; the structured prompt is hidden but re-sent on reruns.
 */
describe('ChatPanel Fabric data', () => {
  afterEach(() => {
    setPendingData('p1', [])
    setPendingModels('p1', [])
  })

  function DataHarness(): JSX.Element {
    const [messages, setMessages] = useState<UIChatMessage[]>([])
    return <ChatPanel project={makeProject('p1')} messages={messages} onChange={(update) => setMessages(update)} draft="" />
  }

  /** The chat API, plus what Add Fabric data reads: two workspaces with nothing in them. */
  function installDataApi(): ReturnType<typeof installApi> {
    const api = installApi()
    const all = api as unknown as Record<string, unknown> & { projects: Record<string, unknown> }
    Object.assign(all, {
      deploy: { list: vi.fn(async () => []) },
      fabric: {
        listWorkspaces: vi.fn(async () => ({
          ok: true,
          workspaces: [
            { id: 'ws-fin', displayName: 'Finance', capacityKind: 'fabric', eligible: true },
            { id: 'ws-ops', displayName: 'Ops', capacityKind: 'fabric', eligible: true }
          ]
        })),
        listWorkspaceData: vi.fn(async () => ({ ok: true, items: [] })),
        projectSemanticModels: vi.fn(async () => [])
      }
    })
    all.projects.files = {
      ...(all.projects.files as object),
      read: vi.fn(async () => ({ error: 'not found' }))
    }
    return api
  }

  it('opens Add data and AI when asked from outside the chat, and sends nothing', async () => {
    const api = installDataApi()
    const onOutboundConsumed = vi.fn()
    render(
      <ChatPanel
        project={makeProject('p1')}
        messages={[]}
        onChange={vi.fn()}
        draft=""
        outbound={{ id: 'connect-1', display: '', prompt: '', connectData: true }}
        onOutboundConsumed={onOutboundConsumed}
      />
    )
    expect(await screen.findByRole('dialog', { name: 'Add data and AI' })).toBeTruthy()
    expect(onOutboundConsumed).toHaveBeenCalledOnce()
    expect(api.chat.send).not.toHaveBeenCalled()
    expect((screen.getByPlaceholderText(PLACEHOLDER) as HTMLTextAreaElement).value).toBe('')
  })

  it('shows picked data as chips and tells only Copilot how to connect it', async () => {
    const api = installApi()
    setPendingData('p1', [
      { workspaceId: 'ws-fin', workspaceName: 'Finance', item: { id: 'm1', name: 'Sales', type: 'SemanticModel' } },
      { workspaceId: 'ws-ops', workspaceName: 'Ops', item: { id: 'l1', name: 'orders', type: 'Lakehouse' } }
    ])
    render(<DataHarness />)

    const tray = screen.getByRole('list', { name: 'Data and AI to add' })
    expect(tray.textContent).toContain('SalesFinance')
    fireEvent.click(screen.getByRole('button', { name: 'Remove orders' }))
    expect(within(tray).queryByText('orders')).toBeNull()

    const composer = screen.getByPlaceholderText(/Say what to build with this data/) as HTMLTextAreaElement
    expect(composer.value).toBe('')
    fireEvent.change(composer, { target: { value: 'Chart sales by region' } })
    await act(async () => {
      fireEvent.keyDown(composer, { key: 'Enter' })
    })

    await waitFor(() => expect(api.chat.send).toHaveBeenCalledOnce())
    const [, , prompt] = api.chat.send.mock.calls[0] as unknown as [string, string, string]
    expect(prompt).toMatch(/^Chart sales by region\n\n\[Fabricator:/)
    expect(prompt).toContain('--type fabric-semanticmodel --workspace-id ws-fin --item-id m1')
    expect(prompt).not.toContain('orders')
    // The transcript shows the message and its data, not the instructions.
    const sent = await screen.findByRole('list', { name: 'Fabric data' })
    expect(sent.textContent).toContain('Sales')
    expect(screen.getByText('Chart sales by region')).toBeTruthy()
    expect(screen.queryByText(/rayfin connector add/)).toBeNull()
    expect(screen.queryByRole('list', { name: 'Data and AI to add' })).toBeNull()
  })

  it('sends data on its own with a request to connect it, and Retry sends how to connect it again', async () => {
    const api = installApi()
    api.chat.send.mockResolvedValueOnce({ ok: false, error: 'Copilot is busy', filesModified: [], ranDeploy: false })
    setPendingData('p1', [
      { workspaceId: 'ws-fin', workspaceName: 'Finance', item: { id: 'm1', name: 'Sales', type: 'SemanticModel' } }
    ])
    render(<DataHarness />)

    const composer = screen.getByPlaceholderText(/just press Enter to connect it/)
    await act(async () => {
      fireEvent.keyDown(composer, { key: 'Enter' })
    })
    await waitFor(() => expect(api.chat.send).toHaveBeenCalledOnce())
    const first = (api.chat.send.mock.calls[0] as unknown as [string, string, string])[2]
    expect(first).toMatch(/^Connect this data to the app, and tell me what I could build with it\.\n\n\[Fabricator:/)
    expect(first).toContain('--type fabric-semanticmodel --workspace-id ws-fin --item-id m1')
    // The message is its chips alone: no empty bubble, and the request stays Copilot's.
    const sent = await screen.findByRole('list', { name: 'Fabric data' })
    expect(sent.closest('.turn')?.querySelector('.user-bubble')).toBeNull()
    expect(screen.queryByText(/Connect this data to the app/)).toBeNull()

    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
    })
    await waitFor(() => expect(api.chat.send).toHaveBeenCalledTimes(2))
    expect((api.chat.send.mock.calls[1] as unknown as [string, string, string])[2]).toBe(first)
    expect(screen.getAllByRole('list', { name: 'Fabric data' })).toHaveLength(2)
  })

  it('reopens Add data and AI from a chip with what is picked, and Update changes the chips', async () => {
    installDataApi()
    setPendingData('p1', [
      { workspaceId: 'ws-fin', workspaceName: 'Finance', item: { id: 'm1', name: 'Sales', type: 'SemanticModel' } },
      { workspaceId: 'ws-ops', workspaceName: 'Ops', item: { id: 'l1', name: 'orders', type: 'Lakehouse' } }
    ])
    render(<DataHarness />)

    const tray = screen.getByRole('list', { name: 'Data and AI to add' })
    fireEvent.click(within(tray).getByText('Sales').closest('button')!)
    const dialog = await screen.findByRole('dialog', { name: 'Add data and AI' })
    expect(within(dialog).getByText('2 picked: Sales and orders')).toBeTruthy()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Update' }))
    expect(screen.queryByRole('dialog', { name: 'Add data and AI' })).toBeNull()
    expect(screen.queryByRole('list', { name: 'Data and AI to add' })).toBeNull()
    expect(screen.getByPlaceholderText(PLACEHOLDER)).toBeTruthy()
  })

  const MODEL: ModelSource = {
    resource: {
      id: '/subscriptions/11111111-2222-3333-4444-555555555555/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/contoso-ai',
      name: 'contoso-ai',
      kind: 'AIServices',
      location: 'eastus2',
      subscriptionId: '11111111-2222-3333-4444-555555555555',
      resourceGroup: 'rg',
      endpoint: 'https://contoso-ai.openai.azure.com/',
      keysAllowed: true,
      yours: true
    },
    deployment: {
      name: 'gpt-5.4-mini',
      model: 'gpt-5.4-mini',
      format: 'OpenAI',
      capabilities: ['chatCompletion']
    },
    auth: 'key'
  }

  it('stores a model’s key as a secret before its message goes out, and tells Copilot how to call it', async () => {
    const api = installApi()
    const useKey = vi.fn(async () => ({
      ok: true,
      secret: 'FOUNDRY_CONTOSO_AI_KEY',
      local: true,
      published: false,
      needsLogin: false
    }))
    ;(api as unknown as Record<string, unknown>).foundry = { useKey }
    setPendingModels('p1', [MODEL])
    render(<DataHarness />)

    const tray = screen.getByRole('list', { name: 'Data and AI to add' })
    expect(tray.textContent).toContain('gpt-5.4-mini')
    expect(tray.textContent).toContain('Key')
    const composer = screen.getByPlaceholderText(/what the app should do with this model/)
    fireEvent.change(composer, { target: { value: 'Summarize each expense note' } })
    await act(async () => {
      fireEvent.keyDown(composer, { key: 'Enter' })
    })

    await waitFor(() => expect(api.chat.send).toHaveBeenCalledOnce())
    expect(useKey).toHaveBeenCalledWith('p1', MODEL.resource.id)
    const [, , prompt] = api.chat.send.mock.calls[0] as unknown as [string, string, string]
    expect(prompt).toMatch(
      /^Summarize each expense note\n\n\[Fabricator: the user added this Microsoft Foundry model/
    )
    expect(prompt).toContain(
      'POST https://contoso-ai.openai.azure.com/openai/v1/chat/completions with "model": "gpt-5.4-mini"'
    )
    expect(prompt).toContain('ctx.Secrets.FOUNDRY_CONTOSO_AI_KEY')
    const sent = await screen.findByRole('list', { name: 'Data and AI' })
    expect(sent.textContent).toContain('gpt-5.4-mini')
    expect(screen.queryByRole('list', { name: 'Data and AI to add' })).toBeNull()
  })

  it('keeps the message and its model when the key can’t be stored', async () => {
    const api = installApi()
    ;(api as unknown as Record<string, unknown>).foundry = {
      useKey: vi.fn(async () => ({
        ok: false,
        local: false,
        published: false,
        needsLogin: false,
        error: 'Keys are off.'
      }))
    }
    setPendingModels('p1', [MODEL])
    render(<DataHarness />)

    const composer = screen.getByPlaceholderText(/what the app should do with this model/)
    fireEvent.change(composer, { target: { value: 'Summarize' } })
    await act(async () => {
      fireEvent.keyDown(composer, { key: 'Enter' })
    })
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      'Couldn’t store the API key for contoso-ai: Keys are off.'
    )
    expect(api.chat.send).not.toHaveBeenCalled()
    expect((composer as HTMLTextAreaElement).value).toBe('Summarize')
    expect(screen.getByRole('list', { name: 'Data and AI to add' }).textContent).toContain(
      'gpt-5.4-mini'
    )
  })
})

describe('ChatPanel @ references outside the project', () => {
  /** Two levels of folders beside the project, one of them with a space in its name. */
  function installFolders(): ReturnType<typeof vi.fn> {
    installApi()
    const listDir = vi.fn(async (_id: string, dir: string) => {
      const folders: Record<
        string,
        { dir: string; entries: Array<{ name: string; dir: boolean }> }
      > = {
        '../': {
          dir: 'C:\\code',
          entries: [
            { name: '.git', dir: true },
            { name: 'shared', dir: true },
            { name: 'Team notes', dir: true },
            { name: 'todo.md', dir: false }
          ]
        },
        '../shared/': { dir: 'C:\\code\\shared', entries: [{ name: 'brand.css', dir: false }] },
        '../Team notes/': {
          dir: 'C:\\code\\Team notes',
          entries: [{ name: 'plan.md', dir: false }]
        }
      }
      return folders[dir] ?? { dir, entries: [], error: 'There’s no folder here.' }
    })
    ;(window.api.projects.files as unknown as Record<string, unknown>).listDir = listDir
    return listDir
  }

  const names = async (): Promise<string[]> => {
    const menu = await screen.findByRole('listbox', { name: 'Files and folders' })
    return within(menu)
      .getAllByRole('option')
      .map((o) => o.querySelector('.mention-name')?.textContent ?? '')
  }
  const pick = (name: string): void => {
    const option = screen
      .getAllByRole('option')
      .find((o) => o.querySelector('.mention-name')?.textContent === name)
    fireEvent.mouseDown(option!)
  }

  it('browses into folders, and references a file or the folder itself', async () => {
    const listDir = installFolders()
    render(<ChatPanel project={makeProject('p1')} messages={[]} onChange={vi.fn()} draft="" />)
    const composer = screen.getByPlaceholderText(PLACEHOLDER) as HTMLTextAreaElement

    fireEvent.change(composer, { target: { value: 'match @../' } })
    await waitFor(async () =>
      expect(await names()).toEqual(['This folder', 'shared', 'Team notes', 'todo.md'])
    )
    expect(listDir).toHaveBeenLastCalledWith('p1', '../')
    expect(screen.getByText('C:\\code')).toBeTruthy()

    pick('shared')
    expect(composer.value).toBe('match @../shared/')
    await waitFor(async () => expect(await names()).toEqual(['This folder', 'brand.css']))
    pick('brand.css')
    expect(composer.value).toBe('match @../shared/brand.css ')
    expect(screen.queryByRole('listbox')).toBeNull()

    fireEvent.change(composer, { target: { value: 'match @../' } })
    await waitFor(async () => expect(await names()).toContain('This folder'))
    pick('This folder')
    expect(composer.value).toBe('match @../ ')
  })

  it('quotes a path with spaces, and says when a folder can’t be listed', async () => {
    installFolders()
    render(<ChatPanel project={makeProject('p1')} messages={[]} onChange={vi.fn()} draft="" />)
    const composer = screen.getByPlaceholderText(PLACEHOLDER) as HTMLTextAreaElement

    fireEvent.change(composer, { target: { value: '@../Te' } })
    await waitFor(async () => expect(await names()).toEqual(['Team notes']))
    pick('Team notes')
    expect(composer.value).toBe('@"../Team notes/')
    await waitFor(async () => expect(await names()).toEqual(['This folder', 'plan.md']))
    pick('plan.md')
    expect(composer.value).toBe('@"../Team notes/plan.md" ')

    fireEvent.change(composer, { target: { value: '@../missing/' } })
    expect(await screen.findByText('There’s no folder here.')).toBeTruthy()
  })

  it('points to ../ when nothing in the project matches', async () => {
    installApi()
    render(<ChatPanel project={makeProject('p1')} messages={[]} onChange={vi.fn()} draft="" />)
    fireEvent.change(screen.getByPlaceholderText(PLACEHOLDER), { target: { value: '@zzz' } })
    expect(
      await screen.findByText(
        'To reference something outside the project, type ../ or a full path.'
      )
    ).toBeTruthy()
  })

  it('keeps the option the arrow keys reach in view, and leaves the list be on hover', async () => {
    installApi()
    const entries = Array.from({ length: 30 }, (_, i) => ({
      name: `note-${String(i).padStart(2, '0')}.md`,
      dir: false
    }))
    ;(window.api.projects.files as unknown as Record<string, unknown>).listDir = vi.fn(
      async () => ({ dir: 'C:\\code', entries })
    )
    const shown: string[] = []
    const proto = Element.prototype as unknown as { scrollIntoView?: unknown }
    const had = proto.scrollIntoView
    proto.scrollIntoView = function (this: Element) {
      shown.push(this.querySelector('.mention-name')?.textContent ?? '')
    }
    try {
      render(<ChatPanel project={makeProject('p1')} messages={[]} onChange={vi.fn()} draft="" />)
      const composer = screen.getByPlaceholderText(PLACEHOLDER)
      fireEvent.change(composer, { target: { value: '@../' } })
      await waitFor(async () => expect(await names()).toHaveLength(31))

      fireEvent.keyDown(composer, { key: 'ArrowDown' })
      fireEvent.keyDown(composer, { key: 'ArrowDown' })
      expect(shown).toEqual(['note-00.md', 'note-01.md'])
      fireEvent.mouseEnter(screen.getAllByRole('option')[20])
      expect(shown, 'hovering doesn’t scroll').toHaveLength(2)
      fireEvent.keyDown(composer, { key: 'ArrowUp' })
      expect(shown[shown.length - 1]).toBe('note-18.md')
    } finally {
      proto.scrollIntoView = had
    }
  })
})

describe('ChatPanel files and folders from this computer', () => {
  /** The composer, with the window's drops and the system's file dialog faked. */
  function installComputer(picked: string[] = []) {
    const api = installApi() as unknown as {
      chat: Record<string, ReturnType<typeof vi.fn>>
      screenshot: Record<string, ReturnType<typeof vi.fn>>
      onFileDrop?: unknown
    }
    let listener: ((event: FileDropEvent) => void) | undefined
    api.onFileDrop = vi.fn((cb: (event: FileDropEvent) => void) => {
      listener = cb
      return () => {
        listener = undefined
      }
    })
    api.chat.pickPaths = vi.fn(async () => picked)
    api.chat.inspectPaths = vi.fn(async (paths: string[]) =>
      paths.map((path) => ({ path, dir: !/\.\w+$/.test(path) }))
    )
    api.screenshot.read = vi.fn(async () => 'data:image/png;base64,QUJD')
    const drag = (event: FileDropEvent): void => act(() => listener?.(event))
    return { api, drag }
  }

  /** What's under the pointer: the composer left of x = 100, the page elsewhere. */
  function pointAtComposer(): void {
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: (x: number) => (x < 100 ? screen.getByPlaceholderText(PLACEHOLDER) : document.body)
    })
  }
  afterEach(() => {
    delete (document as unknown as { elementFromPoint?: unknown }).elementFromPoint
    setPendingFiles('p1', [])
  })

  it('adds the files and folders dropped on the composer as chips, and attaches images', async () => {
    const { api, drag } = installComputer()
    const onAddAttachment = vi.fn()
    render(
      <ChatPanel
        project={makeProject('p1')}
        messages={[]}
        onChange={vi.fn()}
        draft="Use"
        onAddAttachment={onAddAttachment}
      />
    )
    pointAtComposer()
    const composer = screen.getByPlaceholderText(PLACEHOLDER) as HTMLTextAreaElement
    const paths = [
      'C:\\Users\\me\\Design docs',
      'C:\\Users\\me\\brief.md',
      'C:\\Users\\me\\mockup.png'
    ]

    drag({ type: 'enter', paths, point: { x: 10, y: 10 } })
    expect(screen.getByText('Drop to attach')).toBeTruthy()
    drag({ type: 'over', paths: [], point: { x: 500, y: 10 } })
    expect(screen.queryByText('Drop to attach')).toBeNull()
    drag({ type: 'drop', paths, point: { x: 500, y: 10 } })
    expect(api.chat.inspectPaths, 'dropped elsewhere').not.toHaveBeenCalled()

    drag({ type: 'drop', paths, point: { x: 10, y: 10 } })
    const tray = await screen.findByRole('list', { name: 'Files and folders to send' })
    expect(
      within(tray)
        .getAllByRole('listitem')
        .map((chip) => chip.title)
    ).toEqual(['C:\\Users\\me\\Design docs', 'C:\\Users\\me\\brief.md'])
    expect(composer.value, 'no @ references in the message').toBe('Use')
    await waitFor(() =>
      expect(onAddAttachment).toHaveBeenCalledWith({
        path: 'C:/tmp/shot.png',
        thumb: 'data:image/png;base64,QUJD#thumb'
      })
    )
    expect(api.screenshot.read).toHaveBeenCalledWith('C:\\Users\\me\\mockup.png')
    expect(screen.queryByText('Drop to attach')).toBeNull()
  })

  it('sends files and folders picked in one system dialog as chips, and gives Copilot a reference to each', async () => {
    const { api } = installComputer(['C:\\Users\\me\\Team notes', 'C:/projects/p1/src/data'])
    function Harness(): JSX.Element {
      const [messages, setMessages] = useState<UIChatMessage[]>([])
      return (
        <ChatPanel
          project={makeProject('p1')}
          messages={messages}
          onChange={(update) => setMessages(update)}
          draft="Read these first"
        />
      )
    }
    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: 'Add images, files, data or AI' }))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Files and folders…' }))
    const tray = await screen.findByRole('list', { name: 'Files and folders to send' })
    expect(api.chat.pickPaths).toHaveBeenCalledWith()
    expect(tray.textContent).toBe('Team notesdata')
    const composer = screen.getByPlaceholderText(/Say what to do with these/) as HTMLTextAreaElement
    expect(composer.value).toBe('Read these first')

    await act(async () => {
      fireEvent.keyDown(composer, { key: 'Enter' })
    })
    await waitFor(() => expect(api.chat.send).toHaveBeenCalledOnce())
    const [, , prompt] = api.chat.send.mock.calls[0] as unknown as [string, string, string]
    expect(prompt).toBe('Read these first\n\n@"C:\\Users\\me\\Team notes\\" @./src/data/')
    // The transcript shows the message and its chips, not the references.
    const sent = await screen.findByRole('list', { name: 'Files and folders' })
    expect(sent.textContent).toBe('Team notesdata')
    expect(screen.getByText('Read these first')).toBeTruthy()
    expect(screen.queryByText(/@/)).toBeNull()
    expect(screen.queryByRole('list', { name: 'Files and folders to send' })).toBeNull()
  })

  it('takes files and pictures along that are added while a message waits to be sent', async () => {
    const { api } = installComputer(['C:\\Users\\me\\brief.md'])
    api.chat.send.mockResolvedValueOnce({ ok: false, error: 'Offline', filesModified: [], ranDeploy: false })
    const preparing = deferred<void>()
    const chat = (attachments: PendingShot[]): JSX.Element => (
      <LiveChat draft="Add a chart" attachments={attachments} onTurnStart={() => preparing.promise} />
    )
    const { rerender } = render(chat([]))
    await press({ key: 'Enter' })
    fireEvent.click(screen.getByRole('button', { name: 'Add images, files, data or AI' }))
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Files and folders…' }))
    })
    rerender(chat([{ path: 'C:/tmp/a.png', thumb: 'data:a' }]))
    const box = document.querySelector('.composer-input') as HTMLTextAreaElement
    await act(async () => {
      fireEvent.change(box, { target: { value: 'Like these' } })
    })
    await act(async () => {
      fireEvent.keyDown(box, { key: 'Enter' })
    })
    await act(async () => preparing.resolve())
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    })
    const prompt = 'Add a chart\n\nLike these\n\n@C:\\Users\\me\\brief.md'
    expect(api.chat.send.mock.calls.map((call) => call.slice(2, 4))).toEqual([
      [prompt, ['C:/tmp/a.png']],
      [prompt, []]
    ])
    const message = document.querySelector('.turn--user') as HTMLElement
    expect(within(message).getByRole('list', { name: 'Files and folders' }).textContent).toBe('brief.md')
    expect(message.querySelector('.msg-shots img')?.getAttribute('src')).toBe('data:a')
  })

  it('says when files can’t be added', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { api } = installComputer(['C:\\Users\\me\\brief.md'])
    api.chat.inspectPaths.mockRejectedValueOnce(new Error('ipc closed'))
    render(<LiveChat />)
    fireEvent.click(screen.getByRole('button', { name: 'Add images, files, data or AI' }))
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Files and folders…' }))
    })
    expect(screen.getByRole('alert').textContent).toBe('Couldn’t add those files. Try again.')
    logged.mockRestore()
  })
})

describe('ChatPanel Touch Up', () => {
  const SAVE_SHOT = { path: 'C:/tmp/save.png', thumb: 'data:image/png;base64,SAVE' }
  const PICK: PickedElement = {
    id: 'a',
    n: 1,
    target: {
      label: 'Button · Save',
      role: 'button',
      tag: 'button',
      selector: 'main > button',
      route: '/',
      box: { w: 80, h: 32 }
    },
    shot: SAVE_SHOT
  }
  const TURN: PickTurn = {
    projectId: 'p1',
    ids: ['a'],
    display: 'make it the primary action',
    prompt:
      'make it the primary action\n\n## Picked in the live preview (1)\n- Picture: attached image 1',
    storedPrompt: 'make it the primary action\n\n## Picked in the live preview (1)',
    shots: [SAVE_SHOT],
    picks: [{ n: 1, label: 'Button · Save', shot: 0 }]
  }

  function PickHarness({
    initial = [],
    picks = [PICK],
    pickOn,
    buildPickTurn,
    onPicksSent,
    onPickRemove = () => {},
    onPickExit,
    onPickShot
  }: {
    initial?: UIChatMessage[]
    picks?: PickedElement[]
    pickOn?: boolean
    buildPickTurn?: (note: string) => Promise<PickTurn | null>
    onPicksSent?: (turn: PickTurn) => void
    onPickRemove?: (id: string) => void
    onPickExit?: () => void
    onPickShot?: (id: string, shot: { path: string; thumb: string }) => void
  }): JSX.Element {
    const [messages, setMessages] = useState<UIChatMessage[]>(initial)
    return (
      <ChatPanel
        project={makeProject('p1')}
        messages={messages}
        onChange={(update) => setMessages(update)}
        draft=""
        picks={picks}
        pickOn={pickOn}
        buildPickTurn={buildPickTurn}
        onPicksSent={onPicksSent}
        onPickRemove={onPickRemove}
        onPickExit={onPickExit}
        onPickShot={onPickShot}
      />
    )
  }

  it('sends a clip that lands while the picks are being prepared', async () => {
    const api = installApi()
    const build = deferred<PickTurn | null>()
    const clip = (name: string): PendingShot => ({
      path: `C:/tmp/${name}.png`,
      thumb: `data:${name}`
    })
    function Clips(): JSX.Element {
      const [shots, setShots] = useState<PendingShot[]>([clip('a')])
      return (
        <>
          <button type="button" onClick={() => setShots((s) => [...s, clip(`c${s.length}`)])}>
            Clip lands
          </button>
          <ChatPanel
            project={makeProject('p1')}
            messages={[]}
            onChange={() => {}}
            draft=""
            picks={[PICK]}
            buildPickTurn={() => build.promise}
            onPickRemove={() => {}}
            attachments={shots}
            onRemoveAttachment={() => {}}
            onAttachmentsConsumed={(paths) =>
              setShots((s) => (paths ? s.filter((x) => !paths.includes(x.path)) : []))
            }
          />
        </>
      )
    }
    render(<Clips />)
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    fireEvent.click(screen.getByRole('button', { name: 'Clip lands' }))
    await act(async () => build.resolve(TURN))
    await waitFor(() => expect(api.chat.send).toHaveBeenCalledOnce())
    const [, , , paths] = api.chat.send.mock.calls[0] as unknown as [
      string,
      string,
      string,
      string[]
    ]
    expect(paths).toEqual([SAVE_SHOT.path, 'C:/tmp/a.png', 'C:/tmp/c1.png'])
    expect(screen.queryByRole('button', { name: 'Screenshot to send' })).toBeNull()
  })

  it('opens a pick’s picture to draw on, and the drawing becomes its picture', async () => {
    installApi()
    const shot = vi.fn()
    render(<PickHarness onPickShot={shot} />)
    fireEvent.click(screen.getByRole('button', { name: 'Draw on the picture of Button · Save' }))
    expect(screen.getByRole('dialog', { name: 'Button · Save' })).toBeTruthy()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Keep the drawing' }))
    })
    await waitFor(() =>
      expect(shot).toHaveBeenCalledWith('a', {
        path: 'C:/tmp/drawn.png',
        thumb: 'data:image/png;base64,DRAWN#view'
      })
    )
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows picks as chips, and sends them with the message as chips in the transcript', async () => {
    const api = installApi()
    const build = vi.fn(async () => TURN)
    const sent = vi.fn()
    const removed = vi.fn()
    render(<PickHarness buildPickTurn={build} onPicksSent={sent} onPickRemove={removed} />)

    const tray = screen.getByRole('list', { name: 'Picked elements to send' })
    expect(tray.textContent).toBe('1Button · Save')
    expect(tray.querySelector('img')?.getAttribute('src')).toBe(SAVE_SHOT.thumb)
    fireEvent.click(screen.getByRole('button', { name: 'Remove Button · Save' }))
    expect(removed).toHaveBeenCalledWith('a')

    const composer = screen.getByPlaceholderText(
      'Say how to change Button · Save, or press Enter to polish it'
    ) as HTMLTextAreaElement
    fireEvent.change(composer, { target: { value: 'make it the primary action' } })
    await act(async () => {
      fireEvent.keyDown(composer, { key: 'Enter' })
    })

    await waitFor(() => expect(api.chat.send).toHaveBeenCalledOnce())
    expect(build).toHaveBeenCalledWith('make it the primary action')
    expect(sent).toHaveBeenCalledWith(TURN)
    const [, , prompt, paths] = api.chat.send.mock.calls[0] as unknown as [string, string, string, string[]]
    expect(prompt).toBe(TURN.prompt)
    expect(paths).toEqual([SAVE_SHOT.path])
    expect(composer.value).toBe('')

    // The transcript shows the words and what was picked, not the prompt; the
    // picture shows in its chip, not again as a loose screenshot.
    const chips = await screen.findByRole('list', { name: 'Picked elements' })
    expect(chips.textContent).toBe('1Button · Save')
    expect(chips.querySelector('img')?.getAttribute('src')).toBe(SAVE_SHOT.thumb)
    expect(screen.getByText('make it the primary action')).toBeTruthy()
    expect(document.querySelectorAll('.msg-shots img')).toHaveLength(0)
  })

  it('sends picks without words, so Copilot touches them up', async () => {
    const api = installApi()
    const build = vi.fn(async () => ({ ...TURN, display: 'Touch this up' }))
    render(<PickHarness buildPickTurn={build} />)
    const send = screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement
    expect(send.disabled).toBe(false)
    expect(send.title).toBe('Send, with the picked element (Enter)')
    await act(async () => {
      fireEvent.click(send)
    })
    await waitFor(() => expect(api.chat.send).toHaveBeenCalledOnce())
    expect(build).toHaveBeenCalledWith('')
    expect(screen.getByText('Touch this up')).toBeTruthy()
  })

  it('does nothing when the picks could not be prepared', async () => {
    const api = installApi()
    const sent = vi.fn()
    render(<PickHarness buildPickTurn={async () => null} onPicksSent={sent} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    })
    expect(api.chat.send).not.toHaveBeenCalled()
    expect(sent).not.toHaveBeenCalled()
  })

  it('sends the picks with words typed while Copilot works', async () => {
    const api = installApi()
    const build = vi.fn(async () => TURN)
    const sent = vi.fn()
    const working: UIChatMessage[] = [
      { id: 'u1', role: 'user', text: 'Build a CRM', tools: [], pending: false },
      {
        id: 'a1',
        role: 'assistant',
        text: '',
        tools: [],
        segments: [],
        pending: true,
        turnId: 't1'
      }
    ]
    render(<PickHarness initial={working} buildPickTurn={build} onPicksSent={sent} />)
    const composer = screen.getByPlaceholderText(/^Say how to change Button · Save/)
    await act(async () => {
      fireEvent.change(composer, { target: { value: 'make it the primary action' } })
      fireEvent.keyDown(composer, { key: 'Enter' })
    })
    await waitFor(() => expect(api.chat.steer).toHaveBeenCalledOnce())
    expect(api.chat.steer).toHaveBeenCalledWith('p1', TURN.prompt, [SAVE_SHOT.path])
    expect(sent).toHaveBeenCalledWith(TURN)
    expect(api.chat.send).not.toHaveBeenCalled()
  })

  it('adds picks to a message that waits to be sent, each with its own picture', async () => {
    const api = installApi()
    const preparing = deferred<void>()
    const chat = (picks: PickedElement[], attachments: PendingShot[]): JSX.Element => (
      <LiveChat
        draft="Match this"
        attachments={attachments}
        picks={picks}
        buildPickTurn={async () => TURN}
        onPickRemove={() => {}}
        onTurnStart={() => preparing.promise}
      />
    )
    const { rerender } = render(chat([], [{ path: 'C:/tmp/a.png', thumb: 'data:a' }]))
    await press({ key: 'Enter' })
    rerender(chat([PICK], []))
    const box = screen.getByPlaceholderText(/^Say how to change Button · Save/)
    await act(async () => {
      fireEvent.change(box, { target: { value: 'make it the primary action' } })
      fireEvent.keyDown(box, { key: 'Enter' })
    })
    await act(async () => preparing.resolve())
    const [, , prompt, paths] = api.chat.send.mock.calls[0] as unknown as [string, string, string, string[]]
    expect(paths).toEqual(['C:/tmp/a.png', SAVE_SHOT.path])
    expect(prompt).toBe(`Match this\n\n${TURN.prompt.replace('attached image 1', 'attached image 2')}`)
    const chips = screen.getByRole('list', { name: 'Picked elements' })
    expect(chips.querySelector('img')?.getAttribute('src')).toBe(SAVE_SHOT.thumb)
    expect(document.querySelector('.msg-shots img')?.getAttribute('src')).toBe('data:a')
  })

  it('brings the keyboard to the composer when something new is picked, and Escape there finishes picking', async () => {
    installApi()
    const releaseFocus = vi.fn(() => Promise.resolve(undefined))
    ;(window as unknown as { api: { preview: unknown } }).api.preview = { releaseFocus }
    const exit = vi.fn()
    const { rerender } = render(<PickHarness picks={[]} pickOn onPickExit={exit} />)
    const composer = screen.getByPlaceholderText(PLACEHOLDER)
    composer.blur()

    rerender(<PickHarness picks={[PICK]} pickOn onPickExit={exit} />)
    await waitFor(() => expect(document.activeElement).toBe(composer))
    expect(releaseFocus).toHaveBeenCalledOnce()

    fireEvent.keyDown(composer, { key: 'Escape' })
    expect(exit).toHaveBeenCalledOnce()
  })

  it('highlights the composer while picks wait, acknowledging each new one', () => {
    installApi()
    const { rerender } = render(<PickHarness picks={[]} />)
    const box = screen.getByPlaceholderText(PLACEHOLDER).closest('.composer-box')!
    expect(box.classList.contains('composer-box--picks')).toBe(false)
    expect(box.querySelector('.composer-ripple')).toBeNull()

    rerender(<PickHarness picks={[PICK]} />)
    expect(box.classList.contains('composer-box--picks')).toBe(true)
    const first = box.querySelector('.composer-ripple')
    expect(first).not.toBeNull()

    rerender(<PickHarness picks={[PICK, { ...PICK, id: 'b', n: 2 }]} />)
    const second = box.querySelector('.composer-ripple')
    expect(second).not.toBeNull()
    expect(second).not.toBe(first)

    rerender(<PickHarness picks={[]} />)
    expect(box.classList.contains('composer-box--picks')).toBe(false)
    expect(box.querySelector('.composer-ripple')).toBeNull()
  })

  it('re-sends the stored prompt on Try again, keeping the chips', async () => {
    const api = installApi()
    const initial: UIChatMessage[] = [
      {
        id: 'u1',
        role: 'user',
        text: 'make it the primary action',
        tools: [],
        pending: false,
        attachments: 1,
        attachmentThumbs: [SAVE_SHOT.thumb],
        picks: TURN.picks,
        prompt: TURN.storedPrompt
      },
      {
        id: 'a1',
        role: 'assistant',
        text: 'Done — Save is the primary action now.',
        tools: [],
        pending: false
      }
    ]
    render(<PickHarness initial={initial} picks={[]} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Try again/ }))
    })
    await waitFor(() => expect(api.chat.send).toHaveBeenCalledOnce())
    const [, , prompt, paths] = api.chat.send.mock.calls[0] as unknown as [string, string, string, string[]]
    expect(prompt).toBe(tryAgainPrompt(TURN.storedPrompt))
    expect(paths).toEqual([])
    // Both messages show the pick; the rerun has no picture to show.
    const sent = screen.getAllByRole('list', { name: 'Picked elements' })
    expect(sent).toHaveLength(2)
    expect(sent[1].textContent).toBe('1Button · Save')
    expect(sent[1].querySelector('img')).toBeNull()
  })
})

describe('ChatPanel pictures', () => {
  it('opens a staged screenshot large to draw on, and the drawing takes its place', async () => {
    installApi()
    const replaced = vi.fn()
    render(
      <ChatPanel
        project={makeProject('p1')}
        messages={[]}
        onChange={() => {}}
        draft=""
        attachments={[{ path: 'C:/tmp/shot.png', thumb: 'data:shot' }]}
        onRemoveAttachment={() => {}}
        onReplaceAttachment={replaced}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Screenshot to send' }))
    expect(screen.getByRole('dialog', { name: 'Screenshot' })).toBeTruthy()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Keep the drawing' }))
    })
    await waitFor(() =>
      expect(replaced).toHaveBeenCalledWith('C:/tmp/shot.png', {
        path: 'C:/tmp/drawn.png',
        thumb: 'data:image/png;base64,DRAWN#view'
      })
    )
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('says when a drawing can’t be kept', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(stageImage).mockRejectedValueOnce(new Error('disk full'))
    render(
      <LiveChat attachments={[{ path: 'C:/tmp/shot.png', thumb: 'data:shot' }]} onReplaceAttachment={vi.fn()} />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Screenshot to send' }))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Keep the drawing' }))
    })
    expect(screen.getByRole('alert').textContent).toBe('Couldn’t keep the drawing. Try again.')
    logged.mockRestore()
  })

  it('shows a sent picture large, a step from the message’s others', () => {
    installApi()
    const sent: UIChatMessage[] = [
      {
        id: 'u1',
        role: 'user',
        text: 'Like this',
        tools: [],
        pending: false,
        attachments: 2,
        attachmentThumbs: ['data:one', 'data:two']
      }
    ]
    render(<ChatPanel project={makeProject('p1')} messages={sent} onChange={() => {}} draft="" />)
    fireEvent.click(screen.getAllByRole('button', { name: 'Screenshot attachment' })[0])
    const picture = (name: string): string | null | undefined =>
      screen.getByRole('dialog', { name }).querySelector('img')?.getAttribute('src')
    expect(picture('Picture 1 of 2')).toBe('data:one')
    fireEvent.keyDown(window, { key: 'ArrowRight' })
    expect(picture('Picture 2 of 2')).toBe('data:two')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

/**
 * Advisor hand-offs: the message shows a card listing the issues Copilot is
 * fixing (not the raw prompt), says it's fixing while its turn runs, and then
 * follows each issue through the Advisor.
 */
describe('ChatPanel Advisor fixes', () => {
  const MAX: ChatAdvisorFix = {
    id: 'quick:data-model/text-without-max',
    ruleId: 'data-model/text-without-max',
    title: 'Text field has no maximum length',
    severity: 'high',
    category: 'data-model',
    source: 'quick',
    file: 'rayfin/data/Todo.ts',
    line: 7,
    places: 2
  }
  const LABEL: ChatAdvisorFix = {
    id: 'ai:accessibility/control-label',
    ruleId: 'accessibility/control-label',
    title: 'Form control has no label',
    severity: 'medium',
    category: 'accessibility',
    source: 'ai',
    file: 'src/App.tsx',
    line: 12
  }
  const SUMMARY: ChatAdvisorSummary = { fixes: [MAX, LABEL] }
  const PROMPT = 'The Advisor found 2 issues in this app. Please fix all of them, most severe first.'

  function AdvisorHarness({
    initial = [],
    outbound = null,
    links = null,
    onAdvisorRerun,
    onTurnStart
  }: {
    initial?: UIChatMessage[]
    outbound?: OutboundPrompt | null
    links?: AdvisorFixLinks | null
    onAdvisorRerun?: (summary: ChatAdvisorSummary) => void
    onTurnStart?: () => Promise<void>
  }): JSX.Element {
    const [messages, setMessages] = useState<UIChatMessage[]>(initial)
    return (
      <AdvisorFixContext.Provider value={links}>
        <ChatPanel
          project={makeProject('p1')}
          messages={messages}
          onChange={(update) => setMessages(update)}
          draft=""
          outbound={outbound}
          onAdvisorRerun={onAdvisorRerun}
          onTurnStart={onTurnStart}
        />
      </AdvisorFixContext.Provider>
    )
  }

  function sent(advisor: ChatAdvisorSummary = SUMMARY, extra: Partial<UIChatMessage> = {}): UIChatMessage[] {
    return [
      { id: 'u1', role: 'user', text: 'Fix 2 Advisor issues', tools: [], pending: false, advisor, prompt: PROMPT },
      { id: 'a1', role: 'assistant', text: 'Fixed both.', tools: [], pending: false, ...extra }
    ]
  }

  it('shows what Copilot is fixing as a card instead of the raw prompt', async () => {
    const api = installApi()
    const turn = deferred<{ ok: boolean; filesModified: string[]; ranDeploy: boolean }>()
    api.chat.send.mockImplementationOnce(() => turn.promise)
    render(
      <AdvisorHarness
        outbound={{ id: 'fix-1', display: 'Fix 2 Advisor issues', prompt: PROMPT, advisor: SUMMARY }}
      />
    )
    await waitFor(() => expect(api.chat.send).toHaveBeenCalledOnce())
    expect((api.chat.send.mock.calls[0] as unknown[])[2]).toBe(PROMPT)

    const card = screen.getByRole('group', { name: 'Advisor issues to fix (2)' })
    expect(within(card).getByText('Fix 2 Advisor issues')).toBeTruthy()
    expect(within(card).getByText('Fixing…')).toBeTruthy()
    const rows = card.querySelectorAll('.adv-fix-row')
    expect(rows).toHaveLength(2)
    expect(rows[0].textContent).toContain('Text field has no maximum length×2')
    // The place is the file's name and line; its full path is the tooltip.
    expect(rows[0].textContent).toContain('Data model·Todo.ts:7')
    expect(within(rows[0] as HTMLElement).getByTitle('rayfin/data/Todo.ts:7')).toBeTruthy()
    expect(within(rows[0] as HTMLElement).getByRole('img', { name: 'High severity' })).toBeTruthy()
    expect(rows[1].textContent).toContain('Accessibility·App.tsx:12')
    // The card replaces the bubble; the full prompt sits behind a disclosure.
    expect(document.querySelector('.user-bubble')).toBeNull()
    expect(card.querySelector('details pre')?.textContent).toBe(PROMPT)

    await act(async () => turn.resolve({ ok: true, filesModified: [], ranDeploy: false }))
    expect(within(card).queryByText('Fixing…')).toBeNull()
  })

  it('shows what you add to a hand-off before it’s sent under its card', async () => {
    const api = installApi()
    const preparing = deferred<void>()
    render(
      <AdvisorHarness
        outbound={{ id: 'fix-1', display: 'Fix 2 Advisor issues', prompt: PROMPT, advisor: SUMMARY }}
        onTurnStart={() => preparing.promise}
      />
    )
    for (const added of ['Keep the colours', 'And the fonts']) {
      await type(added)
      await press({ key: 'Enter' })
    }
    const both = 'Keep the colours\n\nAnd the fonts'
    expect(document.querySelector('.adv-fix + .user-bubble')?.textContent).toBe(both)
    await act(async () => preparing.resolve())
    expect((api.chat.send.mock.calls[0] as unknown[])[2]).toBe(`${PROMPT}\n\n${both}`)
  })

  it('follows each issue through the Advisor and opens it there from its row', async () => {
    installApi()
    const show = vi.fn()
    const outcomes: Record<string, FixOutcome> = { [MAX.id]: 'fixed', [LABEL.id]: 'still' }
    const links: AdvisorFixLinks = { outcome: (id) => outcomes[id], show }
    const { rerender } = render(<AdvisorHarness initial={sent()} links={links} />)
    const card = screen.getByRole('group', { name: 'Advisor issues to fix (2)' })
    expect(within(card).getByText('1 of 2 fixed')).toBeTruthy()
    // A fixed issue's severity dot turns into a check; the others say where they stand.
    const [maxRow, labelRow] = Array.from(card.querySelectorAll<HTMLElement>('.adv-fix-row'))
    expect(within(maxRow).getByRole('img', { name: 'Fixed' })).toBeTruthy()
    expect(within(maxRow).queryByRole('img', { name: 'High severity' })).toBeNull()
    expect(within(labelRow).getByText('Still detected')).toBeTruthy()
    expect(within(labelRow).getByRole('img', { name: 'Medium severity' })).toBeTruthy()

    fireEvent.click(within(card).getByRole('button', { name: /Form control has no label/ }))
    expect(show).toHaveBeenCalledWith(LABEL.id)

    outcomes[LABEL.id] = 'fixed'
    rerender(<AdvisorHarness initial={sent()} links={{ ...links }} />)
    expect(within(card).getByText('All 2 fixed')).toBeTruthy()
    expect(within(card).getAllByRole('img', { name: 'Fixed' })).toHaveLength(2)
    expect(within(card).queryByText('Still detected')).toBeNull()
  })

  it('folds a long list behind “Show more”', async () => {
    installApi()
    const many: ChatAdvisorSummary = {
      fixes: Array.from({ length: 8 }, (_, i) => ({ ...LABEL, id: `ai:rule-${i}`, title: `Issue ${i + 1}` }))
    }
    render(<AdvisorHarness initial={sent(many)} />)
    const card = screen.getByRole('group', { name: 'Advisor issues to fix (8)' })
    expect(card.querySelectorAll('.adv-fix-row')).toHaveLength(5)
    // Without the Advisor wired up, rows are plain text, not buttons.
    expect(card.querySelector('button.adv-fix-row')).toBeNull()
    fireEvent.click(within(card).getByRole('button', { name: 'Show 3 more' }))
    expect(card.querySelectorAll('.adv-fix-row')).toHaveLength(8)
    expect(within(card).getByRole('button', { name: 'Show fewer' })).toBeTruthy()
  })

  it('re-sends the full prompt on Try again, keeps the card, and hands the issues off again', async () => {
    const api = installApi()
    const rerun = vi.fn()
    render(<AdvisorHarness initial={sent()} onAdvisorRerun={rerun} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Try again/ }))
    })
    await waitFor(() => expect(api.chat.send).toHaveBeenCalledOnce())
    expect((api.chat.send.mock.calls[0] as unknown[])[2]).toBe(tryAgainPrompt(PROMPT))
    expect(rerun).toHaveBeenCalledWith(SUMMARY)
    expect(screen.getAllByRole('group', { name: 'Advisor issues to fix (2)' })).toHaveLength(2)
  })

  it('keeps a hand-off’s full prompt so Retry re-sends what Copilot received', async () => {
    const api = installApi()
    api.chat.send.mockImplementationOnce(() =>
      Promise.resolve({ ok: false, error: 'The model is unavailable.', filesModified: [], ranDeploy: false })
    )
    const upgrade = 'Please upgrade this app’s Rayfin packages to the latest version.'
    render(<AdvisorHarness outbound={{ id: 'up-1', display: 'Update Rayfin to 1.36.2', prompt: upgrade }} />)
    const retry = await screen.findByRole('button', { name: /Retry/ })
    expect(screen.getByText('Update Rayfin to 1.36.2')).toBeTruthy()
    await act(async () => {
      fireEvent.click(retry)
    })
    await waitFor(() => expect(api.chat.send).toHaveBeenCalledTimes(2))
    expect((api.chat.send.mock.calls[1] as unknown[])[2]).toBe(upgrade)
  })
})