import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type {
  TrainingBackfillProgress,
  TrainingExportProgress,
  TrainingExportResult,
  TrainingSummary
} from '@shared/ipc'
import { invalidateCopilotModels } from '../../copilotModels'
import TrainingDataModal from './TrainingDataModal'
import { clearTrainingExport } from './trainingExport'

const SUMMARY: TrainingSummary = {
  turns: 9,
  contextTurns: 1,
  bytes: 3 * 1024 * 1024,
  folder: 'C:/data/training-data',
  models: [
    {
      model: 'claude-opus-5.5',
      turns: 6,
      finished: 5,
      good: 2,
      bad: 1,
      tokens: 900_000,
      local: false
    },
    {
      model: 'ollama/gemma4:latest',
      turns: 3,
      finished: 1,
      good: 0,
      bad: 0,
      tokens: 50_000,
      local: true
    }
  ]
}

function installApi() {
  let progress: ((p: TrainingBackfillProgress) => void) | undefined
  let exportProgress: ((p: TrainingExportProgress) => void) | undefined
  const api = {
    summary: vi.fn(async () => SUMMARY),
    onProgress: vi.fn((cb: (p: TrainingBackfillProgress) => void) => {
      progress = cb
      return () => {}
    }),
    backfill: vi.fn(async () => {
      progress?.({ scanned: 10, total: 40, turns: 3 })
      return { chats: 2, turns: 5, known: 4, cancelled: false }
    }),
    cancelBackfill: vi.fn(async () => {}),
    export: vi.fn(async (): Promise<TrainingExportResult> => ({
      folder: 'D:/out/fabricator-training-1',
      train: 4,
      eval: 1,
      tokens: 250_000,
      skipped: [{ reason: 'images', count: 2 }],
      studentToolsChecked: true
    })),
    onExportProgress: vi.fn((cb: (p: TrainingExportProgress) => void) => {
      exportProgress = cb
      return () => {}
    }),
    deleteAll: vi.fn(async () => {}),
    openFolder: vi.fn(async () => {})
  }
  ;(window as unknown as { api: unknown }).api = {
    training: api,
    projects: { pickFolder: vi.fn(async () => 'D:/out') },
    chat: {
      listModels: vi.fn(async () => [
        { id: 'claude-opus-5.5', name: 'Claude Opus 5.5', supportedReasoningEfforts: [] },
        {
          id: 'ollama/gemma4:latest',
          name: 'gemma4:latest (Ollama)',
          supportedReasoningEfforts: [],
          byok: { provider: 'ollama' }
        }
      ])
    }
  }
  return { ...api, sendExportProgress: (p: TrainingExportProgress) => exportProgress?.(p) }
}

async function open(): Promise<void> {
  await act(async () => {
    render(<TrainingDataModal onClose={() => {}} />)
  })
}

beforeEach(() => invalidateCopilotModels())

afterEach(() => {
  cleanup()
  clearTrainingExport()
  localStorage.removeItem('fabricator.trainingExport')
  delete (window as unknown as { api?: unknown }).api
})

/** The teacher toggle for the model shown as `name`. */
function teacherToggle(name: string): HTMLInputElement {
  const row = screen
    .getAllByText(name)
    .map((el) => el.closest('label'))
    .find(Boolean)
  return row?.querySelector('input') as HTMLInputElement
}

describe('TrainingDataModal', () => {
  it('exports the stronger models’ turns for the student you pick', async () => {
    const api = installApi()
    await open()
    expect(
      screen.getAllByText('6 turns · 5 finished · 2 rated good · 1 rated bad').length
    ).toBeGreaterThan(0)
    // Your own server's model isn't a teacher at first.
    expect(teacherToggle('gemma4:latest (Ollama)').checked).toBe(false)

    fireEvent.change(screen.getByRole('combobox', { name: 'Student' }), {
      target: { value: 'ollama/gemma4:latest' }
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Export…' }))
    })
    expect(api.export).toHaveBeenCalledWith({
      folder: 'D:/out',
      teachers: ['claude-opus-5.5'],
      student: { id: 'ollama/gemma4:latest', name: 'gemma4:latest (Ollama)' },
      onlyGood: false,
      reasoning: true,
      history: 'brief',
      mask: true,
      skipWorkIq: true,
      skipImages: true,
      evalPercent: 10,
      maxTokens: 128_000
    })
    const result = screen.getByText(/Exported 5 examples/)
    expect(result.textContent).toContain('1 of them is in eval.jsonl.')
    expect(within(result).getByText('Had images').nextSibling?.textContent).toBe('2')
  })

  it('remembers your choices for the next export, with new models as teachers', async () => {
    const api = installApi()
    await open()
    fireEvent.click(teacherToggle('Claude Opus 5.5'))
    fireEvent.click(teacherToggle('gemma4:latest (Ollama)'))
    fireEvent.change(screen.getByRole('combobox', { name: 'Student' }), {
      target: { value: 'ollama/gemma4:latest' }
    })
    fireEvent.change(screen.getByRole('combobox', { name: 'Examples' }), {
      target: { value: 'good' }
    })
    cleanup()

    // Since then, another model's turns were recorded.
    api.summary.mockResolvedValue({
      ...SUMMARY,
      models: [
        ...SUMMARY.models,
        { model: 'gpt-6-astra', turns: 2, finished: 2, good: 0, bad: 0, tokens: 1, local: false }
      ]
    })
    await open()
    expect(teacherToggle('Claude Opus 5.5').checked).toBe(false)
    expect(teacherToggle('gemma4:latest (Ollama)').checked).toBe(true)
    expect(teacherToggle('gpt-6-astra').checked).toBe(true)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Export…' }))
    })
    expect(api.export).toHaveBeenCalledWith(
      expect.objectContaining({
        teachers: ['ollama/gemma4:latest', 'gpt-6-astra'],
        student: { id: 'ollama/gemma4:latest', name: 'gemma4:latest (Ollama)' },
        onlyGood: true
      })
    )
  })

  it('shows how an export is going, even after the dialog closes and opens again', async () => {
    const api = installApi()
    let finish: (result: TrainingExportResult) => void = () => {}
    api.export.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
    await open()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Export…' }))
    })
    // Until the export counts its turns, every turn that can become an example.
    expect(screen.getByText('0 of 9 turns')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Exporting…' })).toHaveProperty('disabled', true)

    // Closed while it runs, then opened again: the export goes on, and so does its progress.
    cleanup()
    act(() => api.sendExportProgress({ done: 4, total: 8 }))
    await open()
    expect(screen.getByText('Writing the examples…')).toBeTruthy()
    expect(screen.getByText('4 of 8 turns')).toBeTruthy()
    expect(
      screen.getByRole('progressbar', { name: 'Export progress' }).getAttribute('aria-valuenow')
    ).toBe('4')
    expect(screen.getByRole('button', { name: 'Exporting…' })).toHaveProperty('disabled', true)

    await act(async () =>
      finish({
        folder: 'D:/out/fabricator-training-2',
        train: 3,
        eval: 0,
        tokens: 90_000,
        skipped: [],
        studentToolsChecked: false
      })
    )
    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(screen.getByText(/Exported 3 examples/)).toBeTruthy()
    expect(api.export).toHaveBeenCalledOnce()
  })

  it('says why an export failed beside its button', async () => {
    const api = installApi()
    api.export.mockRejectedValueOnce(new Error('Fabricator couldn’t find D:/out.'))
    await open()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Export…' }))
    })
    expect(screen.getByRole('alert').textContent).toBe('Fabricator couldn’t find D:/out.')
    expect(screen.getByRole('button', { name: 'Export…' })).toHaveProperty('disabled', false)
  })

  it('adds earlier chats and says what it added', async () => {
    const api = installApi()
    await open()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Add earlier chats' }))
    })
    expect(api.backfill).toHaveBeenCalledOnce()
    expect(screen.getByText('Added 5 turns.')).toBeTruthy()
    expect(api.summary).toHaveBeenCalledTimes(2)
  })

  it('deletes the recordings only once you confirm', async () => {
    const api = installApi()
    await open()
    fireEvent.click(screen.getByRole('button', { name: 'Delete all…' }))
    expect(screen.getByText('Delete all recordings?')).toBeTruthy()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
    })
    expect(api.deleteAll).toHaveBeenCalledOnce()
  })
})
