import { describe, expect, it } from 'vitest'
import type {
  SupportingItemsView,
  SupportingListedItem,
  SupportingNotebook,
  SupportingSource
} from '@shared/ipc'
import { buildArchitecture, type AppArchitecture } from './architecture'
import { flowThrough, layoutFlow, lineageOf, withSupportingItems, type Lineage } from './lineage'

/**
 * The lineage behind an app's sources: which supporting item feeds which, where
 * the data starts, and how the diagram lays it out. Built from what
 * `supportingItems.list` returns for real apps.
 */

const WS = '11111111-1111-4111-8111-111111111111'
const MODEL = '22222222-2222-4222-8222-222222222222'
const LAKE = '33333333-3333-4333-8333-333333333333'

function app(connectors: { name: string; type: string; itemId: string }[]): AppArchitecture {
  const built = buildArchitecture({
    projectName: 'weather',
    rayfinYml: `name: Weather
services: { staticHosting: { enabled: true, assetAccess: protected } }
connectors:
${connectors.map((c) => `  - { name: ${c.name}, type: ${c.type}, config: { workspaceId: ${WS}, itemId: ${c.itemId} }, auth: { type: delegated } }`).join('\n')}
`,
    fabric: null,
    dataModel: null,
    functionSources: []
  })
  if ('error' in built) throw new Error(built.error)
  return built
}

const view = (...items: SupportingListedItem[]): SupportingItemsView => ({
  available: true,
  on: true,
  workspace: { id: WS, name: 'Weather App' },
  items
})
const item = (
  name: string,
  type: string,
  more: Partial<SupportingListedItem> = {}
): SupportingListedItem => ({
  key: name,
  folder: `${name}.${type}`,
  name,
  type,
  status: 'applied',
  itemId: more.status === 'notCreated' ? undefined : `id-${name}`,
  ...more
})
const lakehouse = (name: string, more: Partial<SupportingListedItem> = {}): SupportingListedItem =>
  item(name, 'Lakehouse', more)
const model = (
  name: string,
  sources: Partial<SupportingSource>[],
  storage = 'directLake',
  more: Partial<SupportingListedItem> = {}
): SupportingListedItem =>
  item(name, 'SemanticModel', {
    summary: {
      tables: 1,
      columns: 1,
      measures: 1,
      relationships: 0,
      storage,
      sources: sources.map((s) => ({ kind: 'Other', function: '', args: [], local: false, ...s }))
    },
    ...more
  })
const notebook = (
  name: string,
  code: Partial<SupportingNotebook>,
  more: Partial<SupportingListedItem> = {}
): SupportingListedItem =>
  item(name, 'Notebook', {
    notebook: { lakehouse: 'Data', cells: 1, sqlCells: 0, ...code },
    ...more
  })

const onLake = (name: string): Partial<SupportingSource> => ({
  kind: 'Fabric Lakehouse',
  item: name
})
/** `NOAA > Load weather writes`: each line of the flow, in words. */
const lines = (flow: Lineage): string[] => {
  const name = (id: string): string => flow.nodes.find((n) => n.id === id)!.name
  return flow.feeds.map(
    (f) =>
      `${name(f.from)} > ${name(f.to)} ${f.how}${f.tables.length ? `: ${f.tables.join(', ')}` : ''}`
  )
}
const names = (flow: Lineage, ids: Iterable<string>): string[] =>
  [...ids].flatMap((id) => flow.nodes.find((n) => n.id === id)?.name ?? [])
const idOf = (flow: Lineage, name: string): string => flow.nodes.find((n) => n.name === name)!.id

describe('lineageOf', () => {
  it('follows an app’s data from the model it reads back to where it starts', () => {
    const arch = withSupportingItems(
      app([{ name: 'weathertrends', type: 'fabric-semanticmodel', itemId: MODEL.toUpperCase() }]),
      view(
        model('Weather Trends', [onLake('WeatherData')], 'directLake', { itemId: MODEL }),
        lakehouse('WeatherData', {
          written: [
            { name: 'city', notebook: 'Load weather', writtenAt: '2026-12-01T10:00:00Z' },
            { name: 'weather_daily', notebook: 'Load weather', writtenAt: '2026-12-02T10:00:00Z' }
          ]
        }),
        // Its code writes the tables in a loop, so only its runs say which.
        notebook('Load weather', {
          lakehouse: 'weatherdata',
          sources: [
            { kind: 'web', detail: 'www.ncei.noaa.gov' },
            { kind: 'secret', detail: 'token (kv-weather)' }
          ]
        })
      )
    )
    const flow = arch.lineage!
    expect(lines(flow)).toEqual([
      'WeatherData > Weather Trends directLake',
      'Load weather > WeatherData writes: city, weather_daily',
      'NOAA > Load weather code'
    ])
    expect(flow.nodes.find((n) => n.name === 'Load weather')?.ranAt).toBe('2026-12-02T10:00:00Z')
    // The app's own source is the model: one card, named and marked as the item it is.
    expect(arch.sources).toMatchObject([
      {
        id: idOf(flow, 'Weather Trends'),
        title: 'Weather Trends',
        supporting: { folder: 'Weather Trends.SemanticModel' }
      }
    ])
    expect(flow.nodes.filter((n) => n.used).map((n) => n.name)).toEqual(['Weather Trends'])
    expect(JSON.stringify(flow.nodes.filter((n) => n.kind === 'origin'))).not.toContain(
      'kv-weather'
    )
  })

  it('tells what a notebook writes from what it only reads, and what nothing flows through yet', () => {
    const flow = lineageOf(
      app([]),
      view(
        lakehouse('Data', {
          tables: [
            {
              name: 'regions',
              source: 'supporting-items/Data.Lakehouse/data/regions.csv',
              bytes: 1,
              changed: false
            }
          ]
        }),
        notebook('Clean', { reads: ['raw'], writes: ['clean'] }),
        notebook('Check', { reads: ['clean'] }),
        notebook('New', {}, { status: 'notCreated' }),
        notebook('Elsewhere', { lakehouse: 'Gone' }),
        // It can't be applied as it is, and never was.
        notebook('Audit', { reads: ['clean'] }, { status: 'unreadable', itemId: undefined })
      )
    )!
    expect(lines(flow)).toEqual([
      '1 data file > Data files: regions',
      'Clean > Data readsAndWrites: clean',
      'Data > Check reads: clean',
      'New > Data writes',
      'Data > Audit reads: clean'
    ])
    // Whichever end isn't in Fabric yet.
    expect(flow.feeds.map((f) => f.planned)).toEqual([false, false, false, true, true])
  })

  it('follows tables into another of the app’s lakehouses, and starts at one that isn’t the app’s', () => {
    const LANDING = '44444444-4444-4444-8444-444444444444'
    const flow = lineageOf(
      app([]),
      view(
        lakehouse('Bronze', { itemId: LAKE }),
        lakehouse('Data'),
        notebook('Refine', {
          reads: ['regions', 'bronze.orders'],
          writes: ['clean', 'Elsewhere.copy'],
          sources: [
            { kind: 'lakehouse', detail: 'Landing (Contoso Data)' },
            { kind: 'lakehouse', detail: `${LANDING} (${WS})` },
            { kind: 'lakehouse', detail: 'Elsewhere', written: true }
          ]
        }),
        // It runs on Data, but its code says where it writes, and that isn't there.
        notebook('Export', { writes: ['Bronze.copy'] }),
        notebook('Share', { sources: [{ kind: 'lakehouse', detail: LANDING, written: true }] })
      )
    )!
    expect(lines(flow)).toEqual([
      'Bronze > Refine reads: orders',
      'Refine > Data readsAndWrites: clean',
      'Landing > Refine code',
      'A lakehouse in OneLake > Refine code',
      'Export > Bronze writes: copy'
    ])
    expect(flow.nodes.filter((n) => n.origin).map((n) => n.origin!.addresses)).toEqual([
      ['Contoso Data'],
      []
    ])
  })

  it('allows for tables a notebook names only as it runs, until a run says which they are', () => {
    const flow = (...left: string[]): Lineage =>
      lineageOf(
        app([]),
        view(
          lakehouse('Bronze'),
          lakehouse('Data', {
            written: left.map((name) => ({ name, notebook: 'Load', writtenAt: '2026-12-01' }))
          }),
          notebook('Load', { reads: ['raw'], writes: ['Bronze.copy', 'clean'], writesMore: true }),
          notebook('Report', { reads: ['daily'] })
        )
      )!
    const downFrom = (f: Lineage): string[] => names(f, flowThrough(f, idOf(f, 'Load')).down)
    // Where they go isn't known either, so that's the lakehouse it runs on, and what reads there may read them.
    expect(lines(flow())).toEqual([
      'Load > Bronze writes: copy',
      'Load > Data readsAndWrites: clean',
      'Data > Report reads: daily'
    ])
    expect(downFrom(flow())).toContain('Report')
    const ran = flow('hourly')
    expect(lines(ran)).toContain('Load > Data readsAndWrites: clean, hourly')
    expect(downFrom(ran)).not.toContain('Report')
    expect(ran.nodes.find((n) => n.name === 'Load')?.left).toEqual(['hourly'])
    expect(downFrom(flow('hourly', 'daily'))).toContain('Report')
  })

  it('draws no data going to a lakehouse from a notebook that only deletes there', () => {
    const flow = lineageOf(
      app([]),
      view(
        lakehouse('Data'),
        notebook('Reset', { deletes: ['old'] }),
        notebook('Wipe', { deletesMore: true }),
        notebook('Archive', { reads: ['orders'], deletes: ['old'] }),
        notebook('Load', {})
      )
    )!
    expect(lines(flow)).toEqual(['Data > Archive reads: orders', 'Load > Data writes'])
  })

  it('draws nothing when it can’t tell which items are in Fabric', () => {
    expect(lineageOf(app([]), { ...view(lakehouse('Data')), error: 'not JSON' })).toBeUndefined()
  })

  it('puts the lakehouse behind the SQL endpoint the app reads it through', () => {
    const arch = withSupportingItems(
      app([{ name: 'sales-lake', type: 'fabric-sqlanalytics', itemId: LAKE }]),
      view(lakehouse('Data', { itemId: LAKE }), model('Overview', [onLake('Data')]))
    )
    expect(lines(arch.lineage!)).toEqual(['Data > Data endpoint', 'Data > Overview directLake'])
    expect(arch.lineage!.nodes.map((n) => [n.kind, n.used])).toEqual([
      ['lakehouse', false],
      ['endpoint', true],
      ['model', false]
    ])
  })

  it('names the systems data starts in, and leaves out what isn’t one', () => {
    const start = (source: Partial<SupportingSource>): unknown => {
      const flow = lineageOf(app([]), view(model('M', [source], 'import')))!
      const origin = flow.nodes.find((n) => n.kind === 'origin')
      return (
        origin && [
          origin.name,
          origin.origin!.kind,
          ...origin.origin!.addresses,
          ...origin.origin!.parts
        ]
      )
    }
    expect(
      start({ kind: 'SQL Server', function: 'Sql.Database', args: ['SQL.contoso.com', 'Budgets'] })
    ).toEqual(['SQL Server', 'database', 'sql.contoso.com', 'Budgets'])
    // Its second value is the warehouse that runs the queries, not where the data is.
    expect(
      start({
        kind: 'Snowflake',
        function: 'Snowflake.Databases',
        args: ['x.snowflakecomputing.com', 'COMPUTE_WH']
      })
    ).toEqual(['Snowflake', 'database', 'x.snowflakecomputing.com'])
    expect(start({ kind: 'SQL Server', args: ['x.database.windows.net'] })).toEqual([
      'Azure SQL',
      'database',
      'x.database.windows.net'
    ])
    expect(start({ kind: 'Web', args: ['https://api.worldbank.org/v2/x'] })).toEqual([
      'World Bank',
      'web',
      'api.worldbank.org'
    ])
    expect(start({ kind: 'SharePoint', args: ['https://contoso.sharepoint.com/sites/x'] })).toEqual(
      ['SharePoint', 'web', 'contoso.sharepoint.com']
    )
    expect(start({ kind: 'Excel', args: ['C:\\data\\budget.xlsx'], local: true })).toEqual([
      'budget.xlsx',
      'computer',
      'C:\\data\\budget.xlsx'
    ])
    expect(
      start({
        kind: 'Fabric Warehouse',
        function: 'Sql.Database',
        args: ['x.datawarehouse.fabric.microsoft.com', 'Gold']
      })
    ).toEqual(['Fabric Warehouse', 'fabric', 'x.datawarehouse.fabric.microsoft.com', 'Gold'])
    // A OneLake address means nothing to people.
    expect(
      start({ kind: 'Fabric Lakehouse', args: ['https://onelake.dfs.fabric.microsoft.com/a/b'] })
    ).toEqual(['Fabric Lakehouse', 'fabric'])
    expect(start({ kind: 'Other', function: 'Salesforce.Data' })).toEqual([
      'Salesforce',
      'database'
    ])
    expect(start({ kind: 'Entered data', function: '#table' })).toBeUndefined()

    const code = (sources: SupportingNotebook['sources']): string[] =>
      lineageOf(app([]), view(notebook('N', { sources })))!
        .nodes.filter((n) => n.kind === 'origin')
        .map((n) => `${n.name} ${n.origin!.addresses.join(', ')}`)
    expect(
      code([
        { kind: 'database', detail: 'sql01.contoso.com (sqlserver)' },
        { kind: 'storage', detail: 's3://Raw' },
        { kind: 'storage', detail: 'contoso.blob.core.windows.net' },
        { kind: 'web', detail: 'api.open-meteo.com' },
        { kind: 'web', detail: 'archive-api.open-meteo.com' },
        { kind: 'connection', detail: 'Contoso ERP' }
      ])
    ).toEqual([
      'SQL Server sql01.contoso.com',
      'Amazon S3 s3://Raw',
      'Azure Storage contoso.blob.core.windows.net',
      'Open-Meteo api.open-meteo.com, archive-api.open-meteo.com'
    ])
    // A connection only stands for a system when nothing says which one it is.
    expect(
      code([
        { kind: 'connection', detail: 'Contoso ERP' },
        { kind: 'token', detail: 'storage' }
      ])
    ).toEqual(['Fabric connection Contoso ERP'])
  })

  it('leaves an app without supporting items as it is', () => {
    const arch = app([{ name: 'spend', type: 'fabric-semanticmodel', itemId: MODEL }])
    expect(withSupportingItems(arch, null)).toBe(arch)
    expect(withSupportingItems(arch, view())).toBe(arch)
  })
})

/** Bronze, silver and gold in one lakehouse, beside a notebook that has nothing to do with them. */
const steps = (): Lineage =>
  lineageOf(
    app([]),
    view(
      lakehouse('Data'),
      model('Trends', [onLake('Data')]),
      notebook('Add up', { reads: ['clean'], writes: ['monthly'] }),
      notebook('Clean', { reads: ['RAW'], writes: ['clean'] }),
      notebook('Rates', {
        writes: ['rates'],
        sources: [{ kind: 'web', detail: 'api.frankfurter.dev' }]
      }),
      notebook('Load', { writes: ['raw'], sources: [{ kind: 'web', detail: 'www.ncei.noaa.gov' }] })
    )
  )!

describe('flowThrough', () => {
  it('follows the tables through a lakehouse, the nearest first', () => {
    const flow = steps()
    const { up, down } = flowThrough(flow, idOf(flow, 'Clean'))
    expect(names(flow, up)).toEqual(['Clean', 'Data', 'Load', 'NOAA'])
    expect(names(flow, down)).toEqual(['Clean', 'Data', 'Trends', 'Add up'])
    // The model doesn't say which tables it reads: all of them may matter.
    expect(names(flow, flowThrough(flow, idOf(flow, 'Trends')).up).sort()).toEqual([
      'Add up',
      'Clean',
      'Data',
      'Frankfurter',
      'Load',
      'NOAA',
      'Rates',
      'Trends'
    ])
  })

  it('follows a line both ways from its ends', () => {
    const flow = steps()
    const line = flow.feeds.find((f) => f.from === idOf(flow, 'Rates'))!
    const { up, down } = flowThrough(flow, line.id)
    expect(names(flow, up)).toEqual(['Rates', 'Frankfurter'])
    expect(names(flow, down)).toEqual(['Data', 'Trends'])
    expect(up.has(line.id)).toBe(true)
  })
})

describe('layoutFlow', () => {
  const cells = (flow: Lineage, order?: string[]): string[][][] =>
    layoutFlow(flow, order).rows.map((row) =>
      row.map(({ cells }) => cells.map((c) => c.node?.name ?? 'lane'))
    )

  it('puts a pipeline on one row, its notebooks in the order they’d run and their sources beside them', () => {
    const flow = steps()
    expect(cells(flow)).toEqual([
      [['Trends'], ['Data'], ['Load', 'Rates', 'Clean', 'Add up'], ['NOAA', 'Frankfurter']]
    ])
    expect(layoutFlow(flow).rows[0].map((column) => column.align)).toEqual([
      'center',
      'center',
      'center',
      'start'
    ])
  })

  it('keeps unconnected items apart, the app’s own first, and skips stages nothing is in', () => {
    const flow = lineageOf(
      app([]),
      view(
        model('Alone', [], 'import'),
        model('Vendors', [{ kind: 'Snowflake', args: ['x.snowflakecomputing.com'] }])
      )
    )!
    expect(cells(flow, [idOf(flow, 'Vendors')])).toEqual([
      [['Vendors'], ['Snowflake']],
      [['Alone'], []]
    ])
    expect(layoutFlow(flow).stages).toEqual([0, 3])
  })

  it('gives a line that skips columns a lane in each, rather than crossing their cards', () => {
    const flow = lineageOf(
      app([]),
      view(
        lakehouse('Data', {
          tables: [{ name: 'regions', source: 'data/regions.csv', bytes: 1, changed: false }]
        }),
        model(
          'Targets',
          [onLake('Data'), { kind: 'Snowflake', args: ['x.snowflakecomputing.com'] }],
          'mixed'
        ),
        notebook('Load', { writes: ['orders'] })
      )
    )!
    expect(cells(flow)).toEqual([
      [['Targets'], ['Data', 'lane'], ['Load', 'lane', 'lane'], ['1 data file', 'Snowflake']]
    ])
    const { lines } = layoutFlow(flow)
    const lanes = (from: string): number =>
      lines.find((l) => l.feed.from === idOf(flow, from))!.lanes.length
    expect([lanes('Snowflake'), lanes('1 data file'), lanes('Load')]).toEqual([2, 1, 0])
    // Every line starts at its end closer to the app, whichever way its data goes.
    expect(lines.every((l) => l.near !== idOf(flow, 'Snowflake'))).toBe(true)
  })
})
