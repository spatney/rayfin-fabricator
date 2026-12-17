import { describe, expect, it } from 'vitest'
import { parseRayfinConfig } from '../model/architecture'
import { emptyDataModel, parseEntityClasses, type DataModel } from '../model/parseSchema'
import { buildAppFacts, README_CHARS, rootOf, signatureOf, type AppSources } from './facts'

describe('Ask facts', () => {
  it('names each list query as the Rayfin SDK does', () => {
    expect(rootOf('Order')).toBe('orders')
    expect(rootOf('Category')).toBe('categories')
    expect(rootOf('Person')).toBe('people')
    expect(rootOf('Status')).toBe('statuses')
    expect(rootOf('AmaVisit')).toBe('amaVisits')
    expect(rootOf('QuestionVote')).toBe('questionVotes')
  })

  it("reads a function's parameters from its handler", () => {
    const source = `
      import { UserDataFunctions } from "@microsoft/fabric-user-data-functions";
      const udf = new UserDataFunctions();
      // udf.func("commented", (x: string) => x, []);
      udf.func("greet", (firstName: string,
        lastName: string): string => \`Hello \${firstName}\`, []);
      udf.func('monthReport', async (ctx: RayfinContext<AppSchema>, month: string): Promise<Report> => {
        return build(ctx, month)
      }, []);
    `
    expect(signatureOf(source, 'greet')).toBe('(firstName: string, lastName: string): string')
    expect(signatureOf(source, 'monthReport')).toBe(
      '(ctx: RayfinContext<AppSchema>, month: string): Promise<Report>'
    )
    expect(signatureOf(source, 'commented')).toBeUndefined()
    expect(signatureOf(source, 'missing')).toBeUndefined()
  })

  function sources(overrides: Partial<AppSources> = {}): AppSources {
    const model: DataModel = {
      ...emptyDataModel(),
      hasSchema: true,
      entities: parseEntityClasses(
        `@entity('Deal')
         @role('authenticated', ['read'], { policy: (claims) => true })
         export class Opportunity {
           @uuid() id!: string;
           @decimal() amount!: number;
           @set({ enum: ['open', 'won', 'lost'] }) stage!: string;
           @one(() => Account) account?: Account;
           @many(() => Note) notes!: Note[];
           @text({ optional: true }) memo?: string;
         }`,
        'rayfin/data/Deal.ts'
      )
    }
    return {
      config: parseRayfinConfig(`
services:
  auth:
    enabled: true
    fabric:
      enabled: true
      externalEntraExchange: true
  data:
    enabled: true
  functions:
    enabled: true
connectors:
  - name: sales
    type: fabric-semanticmodel
    operations:
      - name: executeQuery
  - name: warehouse
    type: fabric-warehouse
    operations:
      - name: read
`),
      model,
      functions: [
        {
          path: 'rayfin/functions/src/index.ts',
          text: "udf.func('forecast', (quarter: string): number => 1, [])"
        }
      ],
      connectorFiles: {
        warehouse: [
          {
            path: 'rayfin/connectors/warehouse/Invoice.ts',
            text: "@entity()\nexport class Invoice extends Source({ schema: 'dbo', table: 'Invoices' }) {\n  @int() total!: number;\n}"
          }
        ]
      },
      readme: `# Pipeline\n${'x'.repeat(5000)}`,
      ...overrides
    }
  }

  it('keeps what an app is made of, as its data API and functions name it', () => {
    const facts = buildAppFacts(sources())
    expect(facts.entities).toEqual([
      {
        name: 'Deal',
        root: 'deals',
        access: expect.any(String),
        fields: [
          { name: 'id', type: 'uuid' },
          { name: 'amount', type: 'decimal' },
          { name: 'stage', type: 'enum', values: ['open', 'won', 'lost'] },
          { name: 'account', type: 'relation', to: 'Account', optional: true },
          { name: 'notes', type: 'relation', to: 'Note', many: true },
          { name: 'memo', type: 'text', optional: true }
        ]
      }
    ])
    expect(facts.functions).toEqual([{ name: 'forecast', signature: '(quarter: string): number' }])
    expect(facts.connectors).toEqual([
      { name: 'sales', type: 'fabric-semanticmodel', operations: ['executeQuery'] },
      {
        name: 'warehouse',
        type: 'fabric-warehouse',
        operations: ['read'],
        entities: [{ name: 'Invoice', root: 'invoices', fields: [{ name: 'total', type: 'int' }] }]
      }
    ])
    expect(facts.services).toEqual(['data', 'functions', 'auth'])
    expect(facts.entraExchange).toBe(true)
    expect(facts.readme).toHaveLength(README_CHARS)
  })

  it('leaves out what rayfin.yml turns off, and works without it', () => {
    const off = buildAppFacts(
      sources({
        config: parseRayfinConfig(
          'services:\n  data:\n    enabled: false\n  functions:\n    enabled: false\n'
        )
      })
    )
    expect(off.entities).toEqual([])
    expect(off.functions).toEqual([])
    expect(off.entraExchange).toBe(false)
    const bare = buildAppFacts(sources({ config: null, readme: null }))
    expect(bare.entities).toHaveLength(1)
    expect(bare.connectors).toEqual([])
    expect(bare.readme).toBeUndefined()
  })
})
