import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FileNode } from '@shared/ipc'
import { isWebsiteSource, readWebsite, websiteUse } from './websiteUse'

const has = {
  functions: ['getWeather', 'searchCities', 'nightly'],
  connectors: ['weathertrends', 'sales'],
  tables: ['Expense', 'Report']
}

describe('websiteUse', () => {
  it('finds what the website’s code uses of the app, by the names the app gives it', () => {
    const use = websiteUse(
      [
        `const w = await client.functions.getWeather.invoke({ latitude })
const c = await client.functions?.['searchCities'].invoke({ name })
// client.functions.nightly.invoke()`,
        `const rows = await getRayfinClient()
  .data.Expense.select(['id']).execute()
await client.storage.Receipts.upload(path, file)`,
        `export const useTrends = () => useSemanticModelQuery({ connection: 'weathertrends', query })`
      ],
      has
    )
    expect(use).toEqual({
      functions: ['getWeather', 'searchCities'],
      connectors: ['weathertrends'],
      tables: ['Expense'],
      storage: true
    })
  })

  it('knows what an app drawn by morphein says in its spec', () => {
    const spec = `export default {
  type: 'app', title: 'Trips',
  sources: { Trip: { from: 'Report', by: ['city'] }, Expense: { receipt: 'photo' } },
  pages: [{ path: '/', title: 'Weather', body: [
    { type: 'stats', items: [{ label: 'Spent', value: '{sum(Expense, amount, paid)}' }] },
    { type: 'button', label: 'Look', action: { call: 'getWeather' } },
  ] }],
} satisfies AppSpec`
    expect(websiteUse([`import type { AppSpec } from 'morphein'\n${spec}`], has)).toEqual({
      functions: ['getWeather'],
      connectors: [],
      tables: ['Expense', 'Report'],
      storage: true
    })
    // The same words in other code say nothing.
    expect(websiteUse([spec], has)).toEqual({
      functions: [],
      connectors: [],
      tables: [],
      storage: false
    })
  })

  it('looks past a long comment without taking long', () => {
    const note = `/* ${'All about the data. '.repeat(10_000)} */`
    const use = websiteUse(
      [`client.data ${note} .Expense.select([])\nreturn response.data ${note}`],
      has
    )
    expect(use.tables).toEqual(['Expense'])
  })

  it('doesn’t take a name in passing for a use', () => {
    const use = websiteUse(
      [
        // The list of every connector, which each app has.
        `export type AppConnectorsSchema = { 'weathertrends': Schema }
export const configs = { 'weathertrends': config, sales: other }`,
        `const tabs = ['sales', 'Report']
localStorage.getItem('theme')
response.data.items.map((r) => r.id)
const functions = { getWeatherIcon }`
      ],
      has
    )
    expect(use).toEqual({ functions: [], connectors: [], tables: [], storage: false })
  })
})

describe('readWebsite', () => {
  afterEach(() => {
    delete (window as unknown as { api?: unknown }).api
  })

  it('reads the website’s own code: not its tests, its types or another package', async () => {
    const read = vi.fn(async (_id: string, path: string) => ({ path, size: 1, content: path }))
    ;(window as unknown as { api: unknown }).api = { projects: { files: { read } } }
    const file = (path: string): FileNode => ({ name: path.split('/').pop()!, path, type: 'file' })
    const dir = (path: string, children: FileNode[], ignored?: boolean): FileNode => ({
      name: path.split('/').pop()!,
      path,
      type: 'dir',
      children,
      ignored
    })
    const web = 'packages/frontend'
    const tree = [
      dir('packages', [
        dir('packages/functions', [
          dir('packages/functions/src', [file('packages/functions/src/app.ts')])
        ]),
        dir(web, [
          file(`${web}/vite.config.ts`),
          dir(`${web}/node_modules`, [file(`${web}/node_modules/x.ts`)], true),
          dir(`${web}/src`, [
            file(`${web}/src/App.tsx`),
            file(`${web}/src/App.spec.tsx`),
            file(`${web}/src/env.d.ts`),
            dir(`${web}/src/lib`, [
              file(`${web}/src/lib/client.ts`),
              file(`${web}/src/lib/logo.svg`)
            ])
          ])
        ])
      ])
    ]
    expect(await readWebsite('p1', tree, web)).toEqual([
      `${web}/src/App.tsx`,
      `${web}/src/lib/client.ts`
    ])
    // A website that is the project itself.
    expect(isWebsiteSource('src/pages/Home.jsx', '')).toBe(true)
    expect(isWebsiteSource('rayfin/functions/src/app.ts', '')).toBe(false)
  })
})
