import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { AskApp, AskAttachment, AskEventEnvelope, AskFile, AskIndexStatus } from '@shared/ipc'
import { AUTO_SELECTION } from '../../modelSelection'
import AskView from './AskView'
import { askConversation } from './conversation'

vi.mock('../models/ModelPicker', () => ({ ModelPicker: () => <div data-testid="model-picker" /> }))
vi.mock('../../ask/indexer', () => ({ indexStale: vi.fn(() => Promise.resolve()) }))

let emit: (envelope: AskEventEnvelope) => void = () => {}

const sales: AskApp = {
  projectId: 'p-sales',
  name: 'Sales Tracker',
  state: 'published',
  summary: 'Tracks deals by region.',
  questions: ['Which region closed the most deals?'],
  entities: 3,
  functions: 1,
  connectors: 0,
  hostingUrl: 'https://sales.example.fabricapps.net',
  indexedAt: '2026-12-13T10:00:00Z'
}
const leads: AskApp = {
  projectId: 'p-leads',
  name: 'Lead Tracker',
  state: 'needsSetup',
  setupReason: 'exchangeOff',
  entities: 2,
  functions: 0,
  connectors: 1,
  indexedAt: '2026-12-13T10:00:00Z'
}
const index: AskIndexStatus = { apps: [sales, leads], summarizing: 0 }

// The answer stays open until the test ends, when it settles: the conversation is Fabricator's one.
let settle: (() => void) | null = null
const ask = vi.fn(
  () =>
    new Promise((resolve) => {
      settle = () => resolve({ text: '', sources: [], elapsedMs: 0 })
    })
)
const approve = vi.fn(() => Promise.resolve(true))

function setup(props: Partial<Parameters<typeof AskView>[0]> = {}) {
  const handlers = {
    onOpenProject: vi.fn(),
    onFix: vi.fn(),
    onClose: vi.fn(),
    onModelChange: vi.fn()
  }
  render(
    <AskView
      projects={[]}
      model={{ ...AUTO_SELECTION, model: 'claude-x' }}
      {...handlers}
      {...props}
    />
  )
  return handlers
}

beforeEach(() => {
  vi.clearAllMocks()
  ;(window as unknown as { api: unknown }).api = {
    ask: {
      listIndex: vi.fn(() => Promise.resolve(index)),
      putIndex: vi.fn(),
      ask,
      cancel: vi.fn(() => Promise.resolve(true)),
      approve,
      loadHistory: vi.fn(() => Promise.resolve(null)),
      saveHistory: vi.fn(() => Promise.resolve()),
      clearHistory: vi.fn(() => Promise.resolve()),
      onIndex: vi.fn(() => () => {}),
      onEvent: (cb: (envelope: AskEventEnvelope) => void) => {
        emit = cb
        return () => {}
      }
    },
    openExternal: vi.fn(),
    diagnostics: { record: vi.fn(() => Promise.resolve()) }
  }
})

afterEach(async () => {
  settle?.()
  settle = null
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)))
  askConversation().startNew()
  cleanup()
  delete (window as unknown as { api?: unknown }).api
})

async function askExample(): Promise<void> {
  fireEvent.click(await screen.findByRole('button', { name: sales.questions![0] }))
  fireEvent.click(screen.getByRole('button', { name: 'Ask' }))
}

describe('Ask your apps', () => {
  it('lets you edit an example before sending it with the chosen model', async () => {
    setup()
    expect(await screen.findByText('Knows 2 apps')).toBeTruthy()
    fireEvent.click(await screen.findByText('Which region closed the most deals?'))
    const input = screen.getByRole('textbox', { name: 'Your question' })
    expect(document.activeElement).toBe(input)
    expect(screen.getByDisplayValue('Which region closed the most deals?')).toBe(input)
    expect(ask).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: 'Which region closed the most deals in Q4?' } })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(ask).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() =>
      expect(ask).toHaveBeenCalledWith(
        expect.objectContaining({
          question: 'Which region closed the most deals in Q4?',
          model: 'claude-x'
        })
      )
    )
    const askId = (ask.mock.calls[0] as unknown as [{ askId: string }])[0].askId

    act(() => {
      emit({
        askId,
        event: {
          type: 'source',
          source: { projectId: 'p-sales', name: 'Sales Tracker', source: 'published' }
        }
      })
      emit({
        askId,
        event: {
          type: 'source',
          source: {
            projectId: 'p-sales',
            name: 'Sales Tracker',
            source: 'local',
            fallback: true,
            connector: 'forecastModel'
          }
        }
      })
      emit({
        askId,
        event: {
          type: 'approval',
          approval: {
            id: 'a1',
            projectId: 'p-sales',
            appName: 'Sales Tracker',
            kind: 'function',
            target: 'forecast',
            input: { quarter: 'Q4' },
            reason: 'To project the quarter.',
            source: 'published'
          }
        }
      })
      emit({ askId, event: { type: 'delta', text: 'West closed **12** deals.' } })
    })
    expect(screen.getByText('Run forecast in Sales Tracker?')).toBeTruthy()
    expect(screen.getByText('To project the quarter.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Run/ }))
    expect(approve).toHaveBeenCalledWith('a1', true)
    expect(screen.getAllByText('Sales Tracker')).toHaveLength(2)
    expect(screen.getByText('Published app')).toBeTruthy()
    expect(
      screen.getByText('forecastModel in Fabric'),
      'a connector’s data is Fabric’s'
    ).toBeTruthy()
    expect(screen.queryByText('Local data, not the published app')).toBeNull()
  })

  it('asks before it changes an app’s data, showing the mutation and where it runs', async () => {
    setup()
    await askExample()
    await waitFor(() => expect(ask).toHaveBeenCalled())
    const askId = (ask.mock.calls[0] as unknown as [{ askId: string }])[0].askId
    const mutation = 'mutation { createTask(item: { title: "Pick up my car" }) { id } }'
    act(() => {
      emit({
        askId,
        event: {
          type: 'approval',
          approval: {
            id: 'c1',
            projectId: 'p-leads',
            appName: 'Lead Tracker',
            kind: 'change',
            target: 'createTask',
            input: null,
            document: mutation,
            reason: 'Adds the task “Pick up my car”.',
            source: 'local',
            fallback: true
          }
        }
      })
    })
    expect(screen.getByText('Change data in Lead Tracker?')).toBeTruthy()
    expect(screen.getByText(mutation)).toBeTruthy()
    expect(screen.getByText(/not its published app/)).toBeTruthy()
    expect(screen.queryByText('Variables')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }))
    expect(approve).toHaveBeenCalledWith('c1', false)
    act(() => emit({ askId, event: { type: 'approval-settled', id: 'c1', outcome: 'declined' } }))
    expect(screen.getByText('Nothing changed: you declined it.')).toBeTruthy()
  })

  it('shows songs, pictures and charts in the answer, and what it didn’t place under it', async () => {
    setup()
    await askExample()
    await waitFor(() => expect(ask).toHaveBeenCalled())
    const askId = (ask.mock.calls[0] as unknown as [{ askId: string }])[0].askId
    const song: AskAttachment = {
      id: 'm1',
      kind: 'audio',
      title: 'Neon Nights',
      caption: 'Rayfin Beats',
      from: 'web',
      url: 'http://askmedia.localhost/song',
      webUrl: 'https://files.example.com/music/neon-nights.mp3',
      askFirst: true,
      cover: { url: 'http://askmedia.localhost/cover' }
    }
    const chart: AskAttachment = {
      id: 'm2',
      kind: 'chart',
      title: 'Deals by region',
      from: 'data',
      chart: { kind: 'bar', x: ['West', 'East'], series: [{ name: 'deals', values: [12, 7] }] }
    }
    const logo: AskAttachment = {
      id: 'm3',
      kind: 'image',
      title: 'Logo',
      from: 'project',
      app: 'Sales Tracker',
      url: 'http://askmedia.localhost/logo'
    }
    const text = 'West led.\n\n![Neon Nights](attachment:m1)\n\n![Deals by region](attachment:m2)'
    act(() => {
      for (const attachment of [song, chart, logo])
        emit({ askId, event: { type: 'attachment', attachment } })
      emit({ askId, event: { type: 'delta', text } })
    })
    expect(screen.getByText('Neon Nights')).toBeTruthy()
    expect(document.querySelector('audio')?.getAttribute('preload'), 'loads once played').toBe(
      'none'
    )
    expect(screen.getByText('From files.example.com')).toBeTruthy()
    expect(screen.getByLabelText('Chart: Deals by region')).toBeTruthy()
    expect(screen.queryByAltText('Logo'), 'not placed: shown once the answer is done').toBeNull()
    act(() =>
      emit({
        askId,
        event: {
          type: 'done',
          answer: { text, sources: [], attachments: [song, chart, logo], elapsedMs: 9 }
        }
      })
    )
    expect(screen.getByAltText('Logo').getAttribute('src')).toBe('http://askmedia.localhost/logo')
    fireEvent.click(screen.getByRole('button', { name: 'Show data' }))
    expect(screen.getByRole('cell', { name: 'West' })).toBeTruthy()
  })

  it('lists the apps, and fixes one whose published app needs the setting', async () => {
    const handlers = setup()
    fireEvent.click(await screen.findByRole('button', { name: /2 apps/ }))
    expect(screen.getByText('Tracks deals by region.')).toBeTruthy()
    expect(screen.getByText('Published')).toBeTruthy()
    expect(screen.getByText('Not described yet.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Fix/ }))
    expect(handlers.onFix).toHaveBeenCalledWith('p-leads')
  })

  it('returns keyboard focus to the apps button on dismiss without leaving the conversation', async () => {
    const handlers = setup()
    const appsButton = await screen.findByRole('button', { name: '2 apps' })
    fireEvent.click(appsButton)
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('complementary', { name: 'Apps Ask knows' })).toBeNull()
    expect(document.activeElement).toBe(appsButton)
    expect(handlers.onClose).not.toHaveBeenCalled()
  })

  it('attaches files to a question, and asks before it puts one into an app', async () => {
    const file = (id: string, name: string): AskFile => ({
      id,
      name,
      kind: 'pdf',
      mime: 'application/pdf',
      size: 2048,
      addedAt: '2026-03-01T10:00:00Z',
      parts: 2,
      partKind: 'pages',
      url: `http://askmedia.localhost/${id}`
    })
    const draft = file('aaaaaaaaaaaaaaaa', 'draft.pdf')
    const receipt = file('bbbbbbbbbbbbbbbb', 'receipt.pdf')
    const files = window.api.ask as unknown as Record<string, ReturnType<typeof vi.fn>>
    files.pickFiles = vi
      .fn()
      .mockResolvedValueOnce(['C:\\docs\\draft.pdf'])
      .mockResolvedValueOnce(['C:\\docs\\receipt.pdf'])
    files.addFiles = vi
      .fn()
      .mockResolvedValueOnce({ files: [draft], problems: [] })
      .mockResolvedValueOnce({ files: [receipt], problems: [] })
    files.removeFiles = vi.fn().mockResolvedValue(undefined)
    files.prepareFile = vi.fn()
    setup()
    await screen.findByText('Knows 2 apps')

    fireEvent.click(screen.getByRole('button', { name: 'Attach files' }))
    expect(await screen.findByText('draft.pdf')).toBeTruthy()
    expect(screen.getByText('2 KB · 2 pages')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Remove draft.pdf' }))
    expect(files.removeFiles).toHaveBeenCalledWith(['aaaaaaaaaaaaaaaa'])
    expect(screen.queryByText('draft.pdf')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Attach files' }))
    await screen.findByText('receipt.pdf')
    fireEvent.change(screen.getByLabelText('Your question'), {
      target: { value: 'File this receipt' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Ask' }))
    await waitFor(() =>
      expect(ask).toHaveBeenCalledWith(
        expect.objectContaining({ question: 'File this receipt', files: ['bbbbbbbbbbbbbbbb'] })
      )
    )
    expect(files.prepareFile, 'a file that needs nothing read isn’t').not.toHaveBeenCalled()
    expect(
      screen.getByRole('button', { name: 'Open receipt.pdf' }),
      'shown with its question'
    ).toBeTruthy()
    expect(
      screen.queryByRole('button', { name: 'Remove receipt.pdf' }),
      'the box is empty'
    ).toBeNull()

    const askId = (ask.mock.calls[0] as unknown as [{ askId: string }])[0].askId
    act(() =>
      emit({
        askId,
        event: {
          type: 'approval',
          approval: {
            id: 'u1',
            projectId: 'p-sales',
            appName: 'Sales Tracker',
            kind: 'upload',
            target: 'attachment/receipts/receipt.pdf',
            input: { deal_id: 'd-1' },
            file: receipt,
            reason: 'Adds the receipt to the deal.',
            source: 'published'
          }
        }
      })
    )
    expect(screen.getByText('Upload receipt.pdf to Sales Tracker?')).toBeTruthy()
    expect(screen.getByText('attachment/receipts/receipt.pdf')).toBeTruthy()
    expect(screen.getByText(/"deal_id": "d-1"/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Upload' }))
    expect(approve).toHaveBeenCalledWith('u1', true)
    act(() => emit({ askId, event: { type: 'approval-settled', id: 'u1', outcome: 'expired' } }))
    expect(screen.getByText('Nothing uploaded: nobody approved it in time.')).toBeTruthy()
  })
})
