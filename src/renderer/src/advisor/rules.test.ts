import { afterEach, describe, expect, it } from 'vitest'
import {
  AI_RULES,
  CATEGORIES,
  QUICK_RULES,
  RULES,
  inRayfinRange,
  ruleApplies,
  ruleById
} from '@shared/advisor/catalog'
import { setLanguage } from '../i18n'
import { appRayfin, localSdkOf, matchesWorkspace } from './context'
import { QUICK_IMPLS } from './rules'
import { npmRangeSpan, objectLiteralProperties } from './source'
import { GOOD_PROJECT, GOOD_PROJECT_V2, check, checkV2, versionInfo } from './testFixtures'

const TODO = GOOD_PROJECT['rayfin/data/Todo.ts']
const YML = GOOD_PROJECT['rayfin/rayfin.yml']

describe('rule catalog', () => {
  it('has an implementation for every quick rule and no stray implementations', () => {
    const quick = QUICK_RULES.map((r) => r.id).sort()
    expect([...QUICK_IMPLS.keys()].sort()).toEqual(quick)
  })

  it('is well formed', () => {
    const categories = new Set(CATEGORIES.map((c) => c.id))
    const ids = new Set<string>()
    for (const rule of RULES) {
      expect(ids.has(rule.id), rule.id).toBe(false)
      ids.add(rule.id)
      expect(categories.has(rule.category), rule.id).toBe(true)
      expect(rule.id.startsWith(`${rule.category}/`), rule.id).toBe(true)
      expect(rule.docs.length, rule.id).toBeGreaterThan(0)
      for (const d of rule.docs) expect(d.url, rule.id).toMatch(/^https:\/\//)
    }
    expect(AI_RULES.every((r) => Boolean(r.check?.trim()))).toBe(true)
    expect(QUICK_RULES.every((r) => !r.check)).toBe(true)
  })
})

describe('quick checks on a healthy project', () => {
  it('report no findings', async () => {
    const out = await check()
    expect(out.findings).toEqual([])
    expect(out.results.filter((r) => r.status === 'skipped')).toEqual([])
    expect(out.status('data-model/text-without-max')).toBe('pass')
    expect(out.status('platform/functions-mssql')).toBe('na')
  })
})

describe('npm ranges', () => {
  it('reads the releases a range allows', () => {
    const span = (range: string) => npmRangeSpan(range)
    expect(span('>=1.36.0 <1.37.0')).toEqual({ lo: [1, 36, 0], hi: [1, 37, 0] })
    expect(span('~1.36.0')).toEqual({ lo: [1, 36, 0], hi: [1, 37, 0] })
    expect(span('^1.36.2')).toEqual({ lo: [1, 36, 2], hi: [2, 0, 0] })
    expect(span('^0.2.3')).toEqual({ lo: [0, 2, 3], hi: [0, 3, 0] })
    expect(span('1.36.x')).toEqual({ lo: [1, 36, 0], hi: [1, 37, 0] })
    expect(span('1.36.2')).toEqual({ lo: [1, 36, 2], hi: [1, 36, 3] })
    expect(span('>= 1.35 <=1.36')).toEqual({ lo: [1, 35, 0], hi: [1, 37, 0] })
    expect(span('1.35.0 - 1.36')).toEqual({ lo: [1, 35, 0], hi: [1, 37, 0] })
    expect(span('~1.35.0 || ^2.0.0-alpha')).toEqual({ lo: [1, 35, 0], hi: [3, 0, 0] })
    expect(span('*')).toEqual({ lo: [0, 0, 0], hi: null })
    expect(span('latest')).toBeNull()
  })

  it('names the lines of releases the local backend runs and their pins', () => {
    expect(localSdkOf('>=1.36.0 <1.37.0')).toMatchObject({
      label: '1.36.x',
      lines: [{ label: '1.36.x', pin: '~1.36.0' }]
    })
    expect(localSdkOf('>=2.0.0-0 <2.1.0 || >=1.36.0-0 <1.37.0')).toMatchObject({
      label: '1.36.x and 2.0.x',
      lines: [
        { span: { lo: [1, 36, 0], hi: [1, 37, 0] }, pin: '~1.36.0' },
        { span: { lo: [2, 0, 0], hi: [2, 1, 0] }, pin: '~2.0.0' }
      ]
    })
    expect(localSdkOf('>=1.36.2 <1.38.0')).toMatchObject({
      label: '>=1.36.2 <1.38.0',
      lines: [{ pin: '~1.36.2' }]
    })
    expect(localSdkOf(undefined)).toBeNull()
    expect(localSdkOf('>=1.36.0 || latest')).toBeNull()
  })
})

/**
 * GOOD_PROJECT laid out like the Rayfin CLI's Universal App: the frontend and
 * the data model each in the npm package rayfin.yml names.
 */
function workspaceApp(overrides: Record<string, string> = {}): Record<string, string | null> {
  const files: Record<string, string | null> = {}
  for (const [path, text] of Object.entries(GOOD_PROJECT)) {
    const to =
      path === 'rayfin/data/schema.ts'
        ? 'packages/data/src/index.ts'
        : path.startsWith('rayfin/data/')
          ? `packages/data/src/${path.slice('rayfin/data/'.length)}`
          : path.startsWith('src/') || path === 'vite.config.ts'
            ? `packages/frontend/${path}`
            : path
    if (to !== path) files[path] = null
    files[to] = text
  }
  files['rayfin/rayfin.yml'] = GOOD_PROJECT['rayfin/rayfin.yml']
    .replace('  data:\n', '  data:\n    path: packages/data\n')
    .replace('  staticHosting:\n', '  staticHosting:\n    path: packages/frontend\n')
  files['packages/data/package.json'] = JSON.stringify({ name: '@rayfin-app/data' })
  return { ...files, ...overrides }
}

describe('quick checks on a workspace app (the Rayfin CLI Universal App layout)', () => {
  it('read the packages rayfin.yml names, and a healthy one reports no findings', async () => {
    const out = await check(workspaceApp())
    expect(out.findings).toEqual([])
    expect(out.ctx.layout.frontendSrc).toBe('packages/frontend/src')
    expect(out.ctx.dataPackage).toBe('@rayfin-app/data')
    expect(out.ctx.model.entities.map((e) => e.file)).toEqual(['packages/data/src/Todo.ts'])
    expect(out.ctx.frontend.map((f) => f.path)).toContain('packages/frontend/src/App.tsx')
    expect(out.status('data-model/text-without-max')).toBe('pass')
  })

  it('check the frontend, data model and env files in those packages', async () => {
    const out = await check(
      workspaceApp({
        'packages/data/src/Todo.ts': TODO.replace('@text({ max: 200 }) title', '@text() title'),
        'packages/data/src/Note.ts': [
          "import { entity, authenticated, uuid } from '@microsoft/rayfin-core';",
          '@entity()',
          "@authenticated('*', { policy: (claims, item) => claims.sub.eq(item.user_id) })",
          'export class Note {',
          '  @uuid() id!: string;',
          '}',
          ''
        ].join('\n'),
        'packages/frontend/src/auth.ts': 'client.auth.onAuthStateChange(() => {})\n',
        'packages/frontend/src/form.ts': "import { Todo } from '@rayfin-app/data'\nexport const T = Todo\n",
        'packages/frontend/.env': 'VITE_API_SECRET=k3yValue9a8b7c6d5e4f\n'
      })
    )
    expect(out.ids).toEqual(
      expect.arrayContaining([
        'data-model/text-without-max',
        'data-model/entity-not-registered',
        'access/on-auth-state-change',
        'config/swc-with-runtime-entities',
        'secrets/secret-in-public-env',
        'secrets/env-file-not-ignored'
      ])
    )
    expect(out.finding('data-model/entity-not-registered')!.detail).toContain('in index.ts')
    // The data model is reached by relative path too.
    const relative = await check(
      workspaceApp({ 'packages/frontend/src/form.ts': "import { Todo } from '../../data/src/Todo.js'\nexport const T = Todo\n" })
    )
    expect(relative.ids).toContain('config/swc-with-runtime-entities')
    // A type-only import of the data package is fine.
    const typeOnly = await check(
      workspaceApp({ 'packages/frontend/src/form.ts': "import type { Todo } from '@rayfin-app/data'\n" })
    )
    expect(typeOnly.ids).not.toContain('config/swc-with-runtime-entities')
  })
})

describe('access and policy rules', () => {
  it('flags entities without a permission decorator, grouped with locations', async () => {
    const note = [
      "import { entity, uuid, text } from '@microsoft/rayfin-core';",
      '@entity()',
      'export class Note {',
      '  @uuid() id!: string;',
      '  @text({ max: 100 }) body!: string;',
      '}',
      ''
    ].join('\n')
    const out = await check({
      'rayfin/data/Todo.ts': TODO.replace(/@authenticated\('\*', \{\n.*\n\}\)\n/, ''),
      'rayfin/data/Note.ts': note,
      'rayfin/data/schema.ts':
        "import { Todo } from './Todo.js';\nimport { Note } from './Note.js';\n\nexport type AppSchema = {\n  Todo: Todo;\n  Note: Note;\n};\n\nexport const schema = [Todo, Note];\n"
    })
    const f = out.finding('access/entity-missing-permission')
    expect(f).toBeDefined()
    expect(f!.severity).toBe('high')
    expect(f!.detail).toContain('2 entities')
    expect(f!.locations).toHaveLength(1)
    expect(f!.id).toBe('quick:access/entity-missing-permission')
    expect(f!.excerpt).toContain('export class')
  })

  it('flags owner fields whose write grants have no policy, but not shared reads', async () => {
    const open = TODO.replace(
      "@authenticated('*', {\n  policy: (claims, item) => claims.sub.eq(item.user_id),\n})",
      "@authenticated('*')"
    )
    expect((await check({ 'rayfin/data/Todo.ts': open })).ids).toContain('policy/owner-field-without-policy')
    const sharedRead = TODO.replace(
      "@authenticated('*', {",
      "@authenticated('read')\n@authenticated(['create', 'update', 'delete'], {"
    )
    expect((await check({ 'rayfin/data/Todo.ts': sharedRead })).ids).not.toContain(
      'policy/owner-field-without-policy'
    )
  })

  it('separates public writes from public reads', async () => {
    const write = await check({ 'rayfin/data/Todo.ts': TODO.replace('@entity()', "@entity()\n@anonymous('*')") })
    expect(write.ids).toContain('policy/anonymous-write')
    expect(write.ids).not.toContain('policy/anonymous-grant')
    const read = await check({ 'rayfin/data/Todo.ts': TODO.replace('@entity()', "@entity()\n@anonymous('read')") })
    expect(read.ids).toContain('policy/anonymous-grant')
    expect(read.ids).not.toContain('policy/anonymous-write')
  })

  it('says anonymous reads work locally but that publishing to most tenants fails', async () => {
    const files = { 'rayfin/data/Todo.ts': TODO.replace('@entity()', "@entity()\n@anonymous('read')") }
    expect((await check(files)).finding('policy/anonymous-grant')!.detail).toBe(
      '`Todo` allows anonymous reads. They work in the local preview, but publishing fails unless your tenant admin has turned on anonymous data access for Fabric apps.'
    )
    // An app the local backend doesn't run has no local preview.
    expect((await check(files, { localSdkRange: null })).finding('policy/anonymous-grant')!.detail).toBe(
      '`Todo` allows anonymous reads, which Fabric refuses unless your tenant admin has turned on anonymous data access for Fabric apps.'
    )
  })

  it('flags unsupported claims and the verbose role form', async () => {
    const out = await check({
      'rayfin/data/Todo.ts': TODO.replace(
        "@authenticated('*', {\n  policy: (claims, item) => claims.sub.eq(item.user_id),",
        "@role('authenticated', '*', {\n  policy: (claims, item) => claims.tenant.eq(item.user_id),"
      )
    })
    expect(out.ids).toEqual(expect.arrayContaining(['policy/unsupported-claim', 'policy/prefer-shorthand']))
    expect(out.finding('policy/prefer-shorthand')!.severity).toBe('note')
    expect(out.finding('policy/unsupported-claim')!.detail).toContain('claims.tenant')
  })

  it('flags onAuthStateChange but ignores it in comments', async () => {
    const flagged = await check({ 'src/auth.ts': 'client.auth.onAuthStateChange(() => {})\n' })
    expect(flagged.ids).toContain('access/on-auth-state-change')
    const commented = await check({ 'src/auth.ts': '// use onAuthStateChange? no — onSessionChange\n' })
    expect(commented.ids).not.toContain('access/on-auth-state-change')
  })

  it('flags Fabric SSO without its provider, and lazy-only provider imports', async () => {
    const pkg = JSON.parse(GOOD_PROJECT['package.json'])
    delete pkg.dependencies['@microsoft/rayfin-auth-provider-fabric']
    const missing = await check({
      'package.json': JSON.stringify(pkg, null, 2),
      'src/services/rayfinClient.ts': "import { RayfinClient } from '@microsoft/rayfin-client';\n"
    })
    expect(missing.ids).toContain('access/fabric-provider-missing')

    const lazy = await check({
      'src/services/rayfinClient.ts':
        "export async function signIn() {\n  const { ensureSignedInWithFabric } = await import('@microsoft/rayfin-auth-provider-fabric')\n}\n"
    })
    expect(lazy.ids).toContain('access/fabric-provider-dynamic-import')
  })

  it('reads dependencies declared in npm workspaces, like the Rayfin CLI Universal App', async () => {
    const pkg = JSON.parse(GOOD_PROJECT['package.json'])
    const provider = '@microsoft/rayfin-auth-provider-fabric'
    const frontend = { name: '@app/frontend', dependencies: { [provider]: pkg.dependencies[provider] } }
    delete pkg.dependencies[provider]
    const monorepo = (workspaces: unknown, at = 'packages/frontend/package.json') =>
      check({
        'package.json': JSON.stringify({ ...pkg, workspaces }, null, 2),
        [at]: JSON.stringify(frontend, null, 2)
      })
    expect((await monorepo(['packages/*'])).ids).not.toContain('access/fabric-provider-missing')
    expect((await monorepo({ packages: ['packages/frontend'] })).ids).not.toContain('access/fabric-provider-missing')
    // A manifest outside the declared workspaces doesn't count.
    expect((await monorepo(['apps/*'])).ids).toContain('access/fabric-provider-missing')
    expect((await monorepo(['packages/*'], 'packages/frontend/vendor/package.json')).ids).toContain(
      'access/fabric-provider-missing'
    )
  })

  it('matches npm workspace globs by folder', () => {
    expect(matchesWorkspace('packages/frontend', 'packages/*')).toBe(true)
    expect(matchesWorkspace('packages/frontend', './packages/frontend/')).toBe(true)
    expect(matchesWorkspace('packages/a/b', 'packages/**')).toBe(true)
    expect(matchesWorkspace('packages/a/b', 'packages/*')).toBe(false)
    expect(matchesWorkspace('packages', 'packages/*')).toBe(false)
    expect(matchesWorkspace('apps/web', 'app*/web')).toBe(true)
    expect(matchesWorkspace('packages.x/web', 'packages/*')).toBe(false)
    expect(matchesWorkspace('elsewhere', '../elsewhere')).toBe(false)
  })

  it('flags a wired-up mock auth service with fixture credentials', async () => {
    const mock = "export class MockAuthService {\n  private static MOCK_PASSWORD = 'LocalDev!Pass123'\n}\n"
    const out = await check({
      'src/services/MockAuthService.ts': mock,
      'src/services/bootstrap.ts': "import { MockAuthService } from './MockAuthService'\nexport const auth = new MockAuthService()\n"
    })
    const f = out.finding('access/mock-auth-credentials')
    expect(f).toBeDefined()
    expect(f!.excerpt).not.toContain('LocalDev!Pass123')
    const unused = await check({ 'src/services/MockAuthService.ts': mock })
    expect(unused.ids).not.toContain('access/mock-auth-credentials')
  })
})

describe('secrets rules', () => {
  it('flags secret-looking public variables without showing their values', async () => {
    const out = await check(
      { '.env.local': 'VITE_RAYFIN_PUBLISHABLE_KEY=pk-123\nVITE_OPENAI_API_KEY=sk-live-abcdefghijklmnop\nVITE_DB_PASSWORD=hunter22\n' },
      { ignored: ['.env.local'] }
    )
    const f = out.finding('secrets/secret-in-public-env')!
    expect(f.severity).toBe('high')
    expect(f.locations).toHaveLength(1)
    expect(f.excerpt).not.toContain('hunter22')
    expect(f.excerpt).not.toContain('sk-live-abcdefghijklmnop')
    expect(out.ids).not.toContain('secrets/env-file-not-ignored')
  })

  it('flags env files git does not ignore, skipping templates', async () => {
    const out = await check({ 'rayfin/.env': 'RAYFIN_PUBLIC_API_URL=https://x\n', '.env.example': 'X=\n' })
    const f = out.finding('secrets/env-file-not-ignored')!
    expect(f.file).toBe('rayfin/.env')
    expect(f.locations).toHaveLength(0)
    expect((await check({ 'rayfin/.env': 'A=1\n' }, { isGitRepo: false })).status('secrets/env-file-not-ignored')).toBe('na')
  })

  it('flags hard-coded credentials but not obvious placeholders', async () => {
    const out = await check({
      'src/services/ai.ts': "const key = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123456789'\n",
      'scripts/deploy.ps1': 'rayfin login --client-secret s3cr3tValue!\n'
    })
    const f = out.finding('secrets/hardcoded-credential')!
    expect(f.locations).toHaveLength(1)
    expect(f.excerpt).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789')
    const fake = await check({ 'src/services/ai.ts': "const key = 'sk-proj-EXAMPLEabcdefghijklmnopqrstuvwxyz0123'\n" })
    expect(fake.ids).not.toContain('secrets/hardcoded-credential')
  })

  it('flags wildcard and insecure redirect URIs, keeping localhost http', async () => {
    const out = await check({
      'rayfin/rayfin.yml': YML.replace(
        '      - http://localhost:5173',
        '      - http://localhost:5173\n      - https://*.example.com\n      - http://myapp.example.com'
      )
    })
    const f = out.finding('secrets/redirect-uri-scope')!
    expect(f.detail).toContain('2 places')
  })

  it('flags a non-publishable key in the publishable slot and tracked deployment metadata', async () => {
    const out = await check(
      {
        '.env.local': 'VITE_RAYFIN_PUBLISHABLE_KEY=sk-oops-1234567890\n',
        'rayfin/.deployments.json': '{}'
      },
      { ignored: ['.env.local'] }
    )
    expect(out.ids).toEqual(
      expect.arrayContaining(['secrets/publishable-key-mismatch', 'secrets/deployments-file-tracked'])
    )
  })

  it('keeps the local backend folder out of git', async () => {
    const STATE = [
      '.rayfin-local/db.sqlite',
      '.rayfin-local/keys/signing.json',
      '.rayfin-local/secrets.json',
      '.rayfin-local/state.json'
    ]
    const rule = 'secrets/local-backend-not-ignored'
    const intact = { '.rayfin-local/.gitignore': '*\n' }
    // rayfin-local's own `.gitignore` ignores the whole folder, as does a project-wide entry.
    expect(
      (
        await check(intact, { listed: STATE, ignored: [...STATE, '.rayfin-local/.gitignore'] })
      ).status(rule)
    ).toBe('pass')
    expect((await check({}, { listed: STATE, ignored: STATE })).status(rule)).toBe('pass')

    const missing = (await check({}, { listed: STATE })).finding(rule)!
    expect(missing.severity).toBe('high')
    expect(missing.file).toBeUndefined()
    expect(missing.detail).toBe(
      "`.rayfin-local/.gitignore` is missing, so git can commit your secrets' local values, the local backend's signing keys, the app's local database and the local app's IDs (`.rayfin-local/secrets.json`, `.rayfin-local/keys/`, `.rayfin-local/db.sqlite`, `.rayfin-local/state.json`)."
    )

    // A changed `.gitignore` is the place to fix.
    const changed = (
      await check(
        { '.rayfin-local/.gitignore': 'db.sqlite\nkeys/\nsecrets.json\n' },
        { listed: STATE, ignored: STATE.slice(0, 3) }
      )
    ).finding(rule)!
    expect(changed.severity).toBe('low')
    expect(changed.file).toBe('.rayfin-local/.gitignore')
    expect(changed.excerpt).toContain('secrets.json')
    expect(changed.detail).toBe(
      "`.rayfin-local/.gitignore` no longer ignores everything in the folder, so git can commit the local app's IDs (`.rayfin-local/state.json`)."
    )

    // Files git already tracks stay in commits, whatever `.gitignore` says.
    const tracked = (
      await check(intact, {
        listed: STATE,
        ignored: ['.rayfin-local/.gitignore', ...STATE.slice(1)]
      })
    ).finding(rule)!
    expect(tracked.detail).toBe(
      "Git tracks files in `.rayfin-local/` even though `.rayfin-local/.gitignore` ignores the folder, so commits include the app's local database (`.rayfin-local/db.sqlite`)."
    )

    expect((await check({}, { listed: STATE, isGitRepo: false })).status(rule)).toBe('na')
    expect((await check()).status(rule)).toBe('na')
  })
})

describe('data model rules', () => {
  it('flags text fields without max, including @email and max: -1', async () => {
    const out = await check({
      'rayfin/data/Todo.ts': TODO.replace('@text({ max: 200 }) title', '@text() title').replace(
        '@boolean() done!: boolean;',
        '@boolean() done!: boolean;\n  @email({ max: -1 }) contact!: string;'
      )
    })
    const f = out.finding('data-model/text-without-max')!
    expect(f.detail).toContain('Todo.title')
    expect(f.detail).toContain('Todo.contact')
    expect(f.line).toBe(9)
  })

  it('accepts max given as a constant', async () => {
    const out = await check({ 'rayfin/data/Todo.ts': TODO.replace('max: 200', 'max: TITLE_MAX') })
    expect(out.ids).not.toContain('data-model/text-without-max')
  })

  it('checks relationship declarations and imports', async () => {
    const list = [
      "import { entity, authenticated, uuid, text, many } from '@microsoft/rayfin-core';",
      "import type { Todo } from './Todo';",
      '@entity()',
      "@authenticated('read')",
      'export class List {',
      '  @uuid() id!: string;',
      '  @text({ max: 80 }) name!: string;',
      '  @many(() => Todo) todos?: Todo[];',
      '}',
      ''
    ].join('\n')
    const todo = TODO.replace(
      "import { entity, authenticated, uuid, text, boolean } from '@microsoft/rayfin-core';",
      "import { entity, authenticated, uuid, text, boolean, one } from '@microsoft/rayfin-core';\nimport { List } from './List.js';"
    ).replace('@boolean() done!: boolean;', '@boolean() done!: boolean;\n  @text({ max: 36 }) list_id!: string;\n  @one(List) list?: List;')
    const out = await check({
      'rayfin/data/List.ts': list,
      'rayfin/data/Todo.ts': todo,
      'rayfin/data/schema.ts':
        "import { Todo } from './Todo.js';\nimport { List } from './List.js';\n\nexport type AppSchema = {\n  Todo: Todo;\n  List: List;\n};\n\nexport const schema = [Todo, List];\n"
    })
    expect(out.ids).toEqual(
      expect.arrayContaining(['data-model/fk-typed-text', 'data-model/relation-not-lazy', 'data-model/relation-import-type'])
    )
    const imports = out.finding('data-model/relation-import-type')!
    expect(imports.severity).toBe('high')
    expect(imports.detail).toContain('2 places')
  })

  it('flags half-registered and unregistered entities', async () => {
    const extra = TODO.replace(/class Todo/, 'class Tag').replace("'*'", "'read'")
    const out = await check({
      'rayfin/data/Tag.ts': extra,
      'rayfin/data/schema.ts': "import { Todo } from './Todo.js';\n\nexport type AppSchema = {\n  Todo: Todo;\n  Label: Todo;\n};\n\nexport const schema = [Todo];\n"
    })
    const f = out.finding('data-model/entity-not-registered')!
    expect(f.detail).toContain('Tag')
    expect(f.detail).toContain('Label')
  })

  it('flags undecorated and double-decorated fields, decimal options, nullability, and many-to-many', async () => {
    const tag = [
      "import { entity, authenticated, uuid, text, many } from '@microsoft/rayfin-core';",
      "import { Todo } from './Todo.js';",
      '@entity()',
      "@authenticated('read')",
      'export class Tag {',
      '  @uuid() id!: string;',
      '  @text({ max: 40 }) label!: string;',
      '  @many(() => Todo) todos?: Todo[];',
      '}',
      ''
    ].join('\n')
    const todo = TODO.replace(
      "import { entity, authenticated, uuid, text, boolean } from '@microsoft/rayfin-core';",
      "import { entity, authenticated, uuid, text, boolean, decimal, many } from '@microsoft/rayfin-core';\nimport { Tag } from './Tag.js';"
    ).replace(
      '@boolean() done!: boolean;',
      [
        '@boolean() done!: boolean;',
        '  notes!: string;',
        '  @decimal({ precision: 30, scale: 2 }) cost!: number;',
        '  @text({ max: 50, optional: true }) color!: string;',
        '  @many(() => Tag) tags?: Tag[];'
      ].join('\n')
    )
    const out = await check({
      'rayfin/data/Tag.ts': tag,
      'rayfin/data/Todo.ts': todo,
      'rayfin/data/schema.ts':
        "import { Todo } from './Todo.js';\nimport { Tag } from './Tag.js';\n\nexport type AppSchema = {\n  Todo: Todo;\n  Tag: Tag;\n};\n\nexport const schema = [Todo, Tag];\n"
    })
    expect(out.ids).toEqual(
      expect.arrayContaining([
        'data-model/field-missing-decorator',
        'data-model/decimal-precision',
        'data-model/nullable-mismatch',
        'data-model/many-to-many'
      ])
    )
  })
})

describe('query rules', () => {
  it('flags query API misuse in frontend code', async () => {
    const service = [
      "import { client } from './rayfinClient';",
      'export async function stats() {',
      '  const n = await client.data.Todo.count();',
      "  const one = await client.data.Todo.findByPk('1');",
      "  const page = await client.data.Todo.select(['id']).first(20).executePaginated();",
      '  console.log(page.totalCount);',
      "  await client.data.Todo.select(['id']).where({ 'list.id': { eq: '1' } }).execute();",
      "  await client.data.Todo.select(['list.owner.email']).execute();",
      "  await client.data.Todo.groupBy(['done']).aggregate({ n: { count: 'score' } }).orderBy({ done: 'asc' }).execute();",
      "  await client.data.Todo.select(['id']).orderBy({ title: 'DESC' }).first(5000).executePaginated();",
      "  await fetch(`${import.meta.env.VITE_RAYFIN_API_URL}graphql`, { method: 'POST' });",
      '  return [n, one]',
      '}',
      ''
    ].join('\n')
    const out = await check({ 'src/services/stats.ts': service })
    expect(out.ids).toEqual(
      expect.arrayContaining([
        'queries/count-method',
        'queries/find-by-pk',
        'queries/total-count',
        'queries/where-dot-path',
        'queries/select-nested-path',
        'queries/aggregate-with-row-methods',
        'queries/sort-direction-case',
        'queries/raw-data-fetch',
        'performance/oversized-page'
      ])
    )
    expect(out.finding('queries/count-method')!.line).toBe(3)
  })

  it('does not flag array counts, one-level selects, or FK filters', async () => {
    const service = [
      "import { client } from './rayfinClient';",
      'export async function ok(items: string[]) {',
      '  const count = items.filter(Boolean).length;',
      "  await client.data.Todo.select(['id', 'list.name']).where({ list_id: { eq: '1' } }).first(10).executePaginated();",
      '  return count',
      '}',
      ''
    ].join('\n')
    const out = await check({ 'src/services/ok.ts': service })
    expect(out.findings).toEqual([])
  })
})

describe('config rules', () => {
  it('flags rayfin.yml problems', async () => {
    const out = await check({
      'rayfin/rayfin.yml': 'frontend:\n  framework: vite\nservices:\n  data:\n    enabled: true\n  staticHosting:\n    enabled: true\n    folder: build\n'
    })
    expect(out.ids).toEqual(
      expect.arrayContaining([
        'config/missing-service-blocks',
        'config/data-dialect',
        'config/static-hosting-folder',
        'config/deprecated-yml-keys'
      ])
    )
    expect(out.finding('config/data-dialect')!.line).toBe(4)
  })

  it('flags legacy decorators and a missing ESNext.Decorators lib', async () => {
    const out = await check({
      'tsconfig.json': JSON.stringify({ compilerOptions: { lib: ['ES2022'], experimentalDecorators: true } }, null, 2)
    })
    expect(out.ids).toEqual(expect.arrayContaining(['config/experimental-decorators', 'config/decorators-lib']))
    expect(out.finding('config/decorators-lib')!.file).toBe('tsconfig.json')
  })

  it('only flags SWC and the Vite target when entity classes reach the browser', async () => {
    expect((await check()).ids).not.toContain('config/swc-with-runtime-entities')
    const runtime = await check({
      'src/form.ts': "import { Todo } from '../rayfin/data/Todo';\nexport const T = Todo\n",
      'vite.config.ts': "import react from '@vitejs/plugin-react-swc'\nexport default { plugins: [react()] }\n"
    })
    expect(runtime.ids).toEqual(expect.arrayContaining(['config/swc-with-runtime-entities', 'config/vite-target']))
    const typeOnly = await check({ 'src/form.ts': "import type { Todo } from '../rayfin/data/Todo';\n" })
    expect(typeOnly.ids).not.toContain('config/swc-with-runtime-entities')
  })
})

describe('platform rules', () => {
  it('grades outdated versions by how far behind they are', async () => {
    // An app the local backend doesn't run: every newer release counts.
    const notLocal = { localSdkRange: null }
    const minor = await check({}, { ...notLocal, versions: versionInfo('1.33.2', '1.35.1') })
    expect(minor.finding('platform/cli-outdated')!.severity).toBe('medium')
    expect(minor.finding('platform/sdk-outdated')!.severity).toBe('medium')
    const major = await check({}, { ...notLocal, versions: versionInfo('1.35.1', '2.0.0') })
    expect(major.finding('platform/cli-outdated')!.severity).toBe('high')
    const patch = await check({}, { ...notLocal, versions: versionInfo('1.35.0', '1.35.1') })
    expect(patch.finding('platform/cli-outdated')!.severity).toBe('low')
    const offline = await check({}, { versions: null })
    expect(offline.status('platform/cli-outdated')).toBe('skipped')
  })

  it('only counts releases the local backend runs as updates for apps it runs', async () => {
    const beyond = await check({}, { versions: versionInfo('1.36.2', '1.37.0') })
    expect(beyond.status('platform/cli-outdated')).toBe('pass')
    expect(beyond.status('platform/sdk-outdated')).toBe('pass')
    const patch = await check({}, { versions: versionInfo('1.36.0', '1.36.2') })
    expect(patch.finding('platform/cli-outdated')!.severity).toBe('low')
    expect(patch.finding('platform/sdk-outdated')!.severity).toBe('low')
  })

  it('keeps Rayfin packages on the releases the local backend runs', async () => {
    const pkg = JSON.parse(GOOD_PROJECT['package.json'])
    const declare = (deps: Record<string, string>): string =>
      JSON.stringify({ ...pkg, dependencies: { ...pkg.dependencies, ...deps } }, null, 2)
    // New projects' `~1.36.0` pins pass (GOOD_PROJECT uses them).
    expect((await check()).status('platform/sdk-local-range')).toBe('pass')

    const manifest = declare({ '@microsoft/rayfin-core': '^1.36.0' })
    const caret = await check({ 'package.json': manifest })
    const loose = caret.finding('platform/sdk-local-range')!
    expect(loose.severity).toBe('low')
    expect(loose.detail).toBe(
      '`@microsoft/rayfin-core` is declared as `^1.36.0`, so the next install can move it past Rayfin 1.36.x, to a release Fabricator may not run on this computer. Pin it to `~1.36.0`.'
    )
    expect(loose.line).toBe(
      manifest.split('\n').findIndex((l) => l.includes('"@microsoft/rayfin-core"')) + 1
    )

    const outside = await check({
      'package.json': declare({
        '@microsoft/rayfin-client': '~1.35.0',
        '@microsoft/rayfin-core': 'latest'
      })
    })
    const both = outside.finding('platform/sdk-local-range')!
    expect(both.severity).toBe('medium')
    expect(both.detail).toBe(
      "These Rayfin packages aren't pinned to the Rayfin releases Fabricator runs on this computer (1.36.x, 2.0.x, 2.1.x and 2.2.x): rayfin-client ~1.35.0, rayfin-core latest. Pin them to `~1.36.0`, and reinstall."
    )

    // Installed outside the line, though declared right: reinstall.
    const stale = await check(
      {},
      { packages: [{ name: '@microsoft/rayfin-core', installed: '1.37.0', declared: '~1.36.0' }] }
    )
    const reinstall = stale.finding('platform/sdk-local-range')!
    expect(reinstall.severity).toBe('medium')
    expect(reinstall.detail).toContain('is installed at 1.37.0')
    expect(reinstall.detail).toContain('Run `npm install`')

    // The functions package's manifest counts too.
    const functions = await check({
      'rayfin/functions/package.json': JSON.stringify({
        dependencies: { '@microsoft/rayfin-functions': '^1.36.2' }
      })
    })
    expect(functions.finding('platform/sdk-local-range')!.file).toBe(
      'rayfin/functions/package.json'
    )

    // Not for an app the local backend doesn't run.
    expect(
      (await check({ 'package.json': manifest }, { localSdkRange: null })).status(
        'platform/sdk-local-range'
      )
    ).toBe('na')
  })

  it('accepts every line the local backend runs, and leaves newer releases to the user', async () => {
    const pkg = JSON.parse(GOOD_PROJECT['package.json'])
    const rayfinAt = (deps: Record<string, string> = {}, range: string) =>
      Object.fromEntries(
        Object.entries(deps).map(([name, spec]) => [
          name,
          name.startsWith('@microsoft/rayfin-') ? range : spec
        ])
      )
    const app = (range: string, installed: string) =>
      check(
        {
          'package.json': JSON.stringify({
            ...pkg,
            dependencies: rayfinAt(pkg.dependencies, range),
            devDependencies: rayfinAt(pkg.devDependencies, range)
          })
        },
        {
          packages: ['@microsoft/rayfin-cli', '@microsoft/rayfin-core'].map((name) => ({
            name,
            installed,
            declared: range
          }))
        }
      )
    expect((await app('~2.0.0', '2.0.0')).status('platform/sdk-local-range')).toBe('pass')
    expect((await app('2.0.0', '2.0.0')).status('platform/sdk-local-range')).toBe('pass')
    expect((await app('~2.1.0', '2.1.0')).status('platform/sdk-local-range')).toBe('pass')
    expect((await app('~2.2.0', '2.2.0')).status('platform/sdk-local-range')).toBe('pass')
    // A caret range on 2.0 can move past it, so it's pinned to 2.0.
    const caret = (await app('^2.0.0', '2.0.0')).finding('platform/sdk-local-range')!
    expect(caret.severity).toBe('low')
    expect(caret.detail).toContain('Pin them to `~2.0.0`')
    // One package's pin keeps the line the app is on, though the range also allows 2.1.
    const one = await check(
      {
        'package.json': JSON.stringify({
          ...pkg,
          dependencies: {
            ...rayfinAt(pkg.dependencies, '~2.0.0'),
            '@microsoft/rayfin-core': '^2.0.0'
          },
          devDependencies: rayfinAt(pkg.devDependencies, '~2.0.0')
        })
      },
      {
        packages: [
          { name: '@microsoft/rayfin-cli', installed: '2.0.0', declared: '~2.0.0' },
          { name: '@microsoft/rayfin-core', installed: '2.0.0', declared: '^2.0.0' }
        ]
      }
    )
    expect(one.finding('platform/sdk-local-range')!.detail).toBe(
      '`@microsoft/rayfin-core` is declared as `^2.0.0`, so the next install can move it past Rayfin 2.0.x, to a release Fabricator may not run on this computer. Pin it to `~2.0.0`.'
    )
    // A newer release than the local backend runs, chosen on purpose, runs with
    // the preview's warning: nothing to pin back.
    expect((await app('~2.3.0', '2.3.0')).status('platform/sdk-local-range')).toBe('pass')
    expect(
      (await app('~1.37.0-alpha', '1.37.0-alpha.2159')).status('platform/sdk-local-range')
    ).toBe('pass')
    // An older one can't run here properly.
    expect((await app('~1.35.0', '1.35.1')).finding('platform/sdk-local-range')!.severity).toBe(
      'medium'
    )
    expect((await app('~1.35.0', '1.35.1')).finding('platform/sdk-local-range')!.detail).toContain(
      'Pin them to `~1.36.0`'
    )
    // An app on a newer release, or one whose release nothing says, is pinned to the newest line.
    const newer = await check(
      {
        'package.json': JSON.stringify({
          ...pkg,
          dependencies: {
            ...rayfinAt(pkg.dependencies, '~2.3.0'),
            '@microsoft/rayfin-client': '>=1.36.0'
          },
          devDependencies: rayfinAt(pkg.devDependencies, '~2.3.0')
        })
      },
      {
        packages: [
          { name: '@microsoft/rayfin-cli', installed: '2.3.0', declared: '~2.3.0' },
          { name: '@microsoft/rayfin-core', installed: '2.3.0', declared: '~2.3.0' }
        ]
      }
    )
    expect(newer.finding('platform/sdk-local-range')!.detail).toContain('Pin it to `~2.2.0`')
    const unknown = await check(
      {
        'package.json': JSON.stringify({
          ...pkg,
          dependencies: rayfinAt(pkg.dependencies, '*'),
          devDependencies: rayfinAt(pkg.devDependencies, '*')
        })
      },
      { packages: [] }
    )
    expect(unknown.finding('platform/sdk-local-range')!.detail).toContain('Pin them to `~2.2.0`')
  })

  it('accepts `~` pins for connector packages but not caret ranges', async () => {
    const connector = (declared: string) =>
      check(
        {},
        {
          packages: [
            { name: '@microsoft/rayfin-cli', installed: '1.36.2', declared: '~1.36.0' },
            { name: '@microsoft/rayfin-connector-kusto', installed: '1.36.2', declared }
          ]
        }
      )
    expect((await connector('~1.36.0')).status('platform/connector-version')).toBe('pass')
    expect((await connector('1.36.2')).status('platform/connector-version')).toBe('pass')
    expect((await connector('^1.36.0')).finding('platform/connector-version')!.detail).toBe(
      "`@microsoft/rayfin-connector-kusto` is declared as `^1.36.0`, which can install a different release than the CLI's."
    )
    expect((await connector('~1.36')).status('platform/connector-version')).toBe('pass')
    expect((await connector('~1')).status('platform/connector-version')).toBe('fail')
  })

  it('notes connectors that run only on Fabric, for apps the local backend runs', async () => {
    const yml = `${YML}connectors:\n  - name: sales\n    type: fabric-semanticmodel\n  - name: orders\n    type: fabric-sqldatabase\n  - name: logs\n    type: kusto\n`
    const out = await check({ 'rayfin/rayfin.yml': yml })
    const f = out.finding('platform/connector-fabric-only')!
    expect(f.severity).toBe('note')
    expect(f.detail).toBe(
      "`logs` is a `kusto` connector, which runs only on Fabric, so the local preview can't call it. Until the app is published, those calls fail; after that, the preview uses the published app's backend."
    )
    expect(f.line).toBe(yml.split('\n').indexOf('  - name: logs') + 1)
    // An app the local backend doesn't run previews on Fabric, where the connector runs.
    const notLocal = await check({ 'rayfin/rayfin.yml': yml }, { localSdkRange: null })
    expect(notLocal.status('platform/connector-fabric-only')).toBe('na')
  })

  it('uses the local backend’s Fabric IQ support, including older backends that still return 501', async () => {
    const files = { 'rayfin/rayfin.yml': `${YML}connectors:\n  - name: assistant\n    type: fabriciqmcp\n` }
    const rule = 'platform/connector-fabric-only'
    expect((await check(files)).status(rule)).toBe('pass')
    for (const supported of [true, false]) {
      const localConnectors = [{ name: 'assistant', type: 'fabriciqmcp', supported }]
      const result = await check(files, { localConnectors })
      expect(Boolean(result.finding(rule))).toBe(!supported)
    }
  })

  it('flags SDK packages installed at different versions', async () => {
    const out = await check(
      {},
      {
        packages: [
          { name: '@microsoft/rayfin-cli', installed: '1.35.1', declared: '1.35.1' },
          { name: '@microsoft/rayfin-core', installed: '1.35.1', declared: '1.35.1' },
          { name: '@microsoft/rayfin-client', installed: '1.35.1', declared: '1.35.1' },
          { name: '@microsoft/rayfin-lib', installed: '1.34.0' }
        ]
      }
    )
    expect(out.finding('platform/sdk-lockstep')!.detail).toContain('rayfin-lib 1.34.0')
  })

  it('checks connector wiring rules', async () => {
    const out = await check(
      {
        'rayfin/rayfin.yml': `${YML}connectors:\n  - name: sales\n    type: fabric-semanticmodel\n    auth:\n      type: application\n`,
        'rayfin/connectors/sales/schema.ts': "import { Sales } from './Sales.js';\nexport type AppConnectorsSchema = { sales: Sales };\n",
        'rayfin/connectors/sales/Sales.ts': 'export class Sales {}\n',
        'rayfin/connectors/old/schema.ts': 'export {}\n',
        'src/connectors.ts': "import { ConnectorsRayfinClient } from '@microsoft/rayfin-client/experimental';\n"
      },
      {
        packages: [
          { name: '@microsoft/rayfin-cli', installed: '1.35.1', declared: '1.35.1' },
          { name: '@microsoft/rayfin-core', installed: '1.35.1', declared: '1.35.1' },
          { name: '@microsoft/rayfin-connector-fabric-semanticmodel', installed: '1.34.0', declared: '^1.34.0' }
        ]
      }
    )
    expect(out.ids).toEqual(
      expect.arrayContaining([
        'platform/connector-app-auth',
        'platform/connector-schema-value-import',
        'platform/connector-client-experimental-import',
        'platform/connector-orphaned-dir',
        'platform/connector-version'
      ])
    )
    expect(out.finding('platform/connector-orphaned-dir')!.detail).toContain('old')
  })

  it('reads the older map-shaped connectors block and flags its shape', async () => {
    const out = await check({
      'rayfin/rayfin.yml': `${YML}connectors:\n  sales:\n    connector: kusto\n    auth:\n      type: application\n`,
      'rayfin/connectors/sales/schema.ts': 'export {}\n'
    })
    expect(out.ids).toEqual(expect.arrayContaining(['config/connectors-list-shape', 'platform/connector-app-auth']))
    expect(out.ids).not.toContain('platform/connector-orphaned-dir')
    expect((await check()).status('config/connectors-list-shape')).toBe('na')
  })

  it('checks functions, their availability, and experimental storage', async () => {
    const out = await check({
      'rayfin/rayfin.yml': YML.replace('  staticHosting:', '  functions:\n    enabled: true\n  staticHosting:'),
      'rayfin/functions/package.json': JSON.stringify({ dependencies: { mssql: '^11.0.1' } }, null, 2),
      'rayfin/functions/src/function_app.ts':
        "import { RayfinContext } from '@microsoft/rayfin-functions';\nconst cfg = { options: { encrypt: 'strict' } }\n"
    })
    expect(out.ids).toEqual(
      expect.arrayContaining([
        'platform/functions-context-import',
        'platform/functions-mssql',
        'platform/functions-availability',
        'config/functions-auth'
      ])
    )
    expect(out.ids).not.toContain('platform/experimental-services')
    expect(out.finding('platform/functions-availability')!.severity).toBe('note')
    expect(out.finding('config/functions-auth')!.severity).toBe('high')

    const withAuth = await check({
      'rayfin/rayfin.yml': YML.replace(
        '  staticHosting:',
        '  functions:\n    enabled: true\n    auth:\n      type: application\n  storage:\n    enabled: true\n  staticHosting:'
      )
    })
    expect(withAuth.ids).not.toContain('config/functions-auth')
    expect(withAuth.finding('platform/experimental-services')!.detail).toContain('storage')

    // Storage is generally available since Rayfin 2.0.
    const onRayfin2 = await check(
      { 'rayfin/rayfin.yml': YML.replace('  staticHosting:', '  storage:\n    enabled: true\n  staticHosting:') },
      { packages: [{ name: '@microsoft/rayfin-core', installed: '2.0.0', declared: '~2.0.0' }] }
    )
    expect(onRayfin2.status('platform/experimental-services')).toBe('na')
  })

  it('flags deprecated Fabric callbacks and missing agent files', async () => {
    const out = await check({
      'src/pages/AuthCallback.tsx':
        "import { bridgeFabricCallback } from '@microsoft/rayfin-auth-provider-fabric';\nbridgeFabricCallback();\n",
      '.agents/skills/rayfin/SKILL.md': null
    })
    expect(out.ids).toEqual(expect.arrayContaining(['platform/deprecated-fabric-callback', 'platform/ai-files-missing']))
  })
})

describe('Rayfin versions', () => {
  it('reads the app release from its installed core, else its CLI, else what it declares', () => {
    expect(appRayfin([{ name: '@microsoft/rayfin-core', installed: '2.0.1' }])).toBe('2.0.1')
    expect(appRayfin([{ name: '@microsoft/rayfin-cli', installed: '2.1.0-alpha.2324' }])).toBe(
      '2.1.0-alpha.2324'
    )
    expect(appRayfin([{ name: '@microsoft/rayfin-core', declared: '~1.36.0' }])).toBe('1.36.0')
    expect(appRayfin([{ name: '@microsoft/rayfin-core', declared: 'latest' }])).toBeNull()
  })

  it('applies a rule only to the releases its range names, and unknown ones as the baseline', () => {
    expect(
      inRayfinRange('>=2.0.0-0', '2.1.0-alpha.1') && !inRayfinRange('>=2.0.0-0', '1.36.2')
    ).toBe(true)
    expect(inRayfinRange('<2.0.0', '1.36.2') && !inRayfinRange('<2.0.0', '2.0.0-beta.1')).toBe(true)
    const v2 = ruleById('queries/unselected-fields')!
    const data = new Set(['data'] as const)
    expect(ruleApplies(v2, data, '2.0.0')).toBe(true)
    expect(ruleApplies(v2, data, '1.36.2')).toBe(false)
    expect(ruleApplies(v2, data, null)).toBe(true)
    expect(ruleApplies(v2, new Set(), '2.1.0')).toBe(false)
    expect(
      ruleApplies(ruleById('platform/experimental-services')!, new Set(['storage'] as const), null)
    ).toBe(false)
  })

  it('reads an object literal’s top-level keys', () => {
    expect(
      objectLiteralProperties(
        "{ ...config, auth: browserSession({ storage: true }), 'x-y': 1, services }"
      )
    ).toEqual([
      { key: '...', value: 'config' },
      { key: 'auth', value: 'browserSession({ storage: true })' },
      { key: 'x-y', value: '1' },
      { key: 'services', value: '' }
    ])
    expect(objectLiteralProperties('config')).toBeNull()
  })
})

describe('Rayfin 2.x rules', () => {
  const V2_YML = GOOD_PROJECT_V2['rayfin/rayfin.yml']
  const CLIENT = GOOD_PROJECT_V2['src/services/rayfinClient.ts']
  const withService = (block: string) =>
    V2_YML.replace('  staticHosting:', `${block}  staticHosting:`)

  it('report nothing on a healthy Rayfin 2.2 or 2.1 app, and stay out of a 1.36 one', async () => {
    for (const release of ['2.2.0', '2.1.0']) {
      const out = await checkV2({}, { release })
      expect(out.findings).toEqual([])
      expect(out.results.filter((r) => r.status === 'skipped')).toEqual([])
      expect(out.ctx.rayfin).toBe(release)
    }
    const v136 = await check()
    for (const id of [
      'platform/removed-client-api',
      'queries/to-many-select-marker',
      'config/typescript-version'
    ]) {
      expect(v136.status(id), id).toBe('na')
    }
  })

  it('flag a client built with what 2.0 removed', async () => {
    const out = await checkV2({
      'src/services/rayfinClient.ts': [
        "import RayfinClient, { ConnectorsRayfinClient } from '@microsoft/rayfin-client';",
        "export const a = new RayfinClient({ baseUrl: '', publishableKey: '' });",
        "export const b = new ConnectorsRayfinClient({ baseUrl: '' }, {});",
        ''
      ].join('\n'),
      'src/services/other.ts': [
        "import { RayfinClient } from '@microsoft/rayfin-client';",
        "import { browserSession } from '@microsoft/rayfin-auth';",
        "export const c = RayfinClient.create({ baseUrl: '', useProxy: true, auth: browserSession({ persistSession: true }) });",
        ''
      ].join('\n')
    })
    const removed = out.finding('platform/removed-client-api')!
    // The default import and `ConnectorsRayfinClient` (line 1), `new RayfinClient` (2), and `useProxy`.
    expect(removed.detail).toMatch(/^Found in 4 places/)
    expect(removed.locations).toHaveLength(3)
    const constructed = await checkV2({
      'src/services/rayfinClient.ts':
        "import { RayfinClient } from '@microsoft/rayfin-client';\nexport const a = new RayfinClient({ baseUrl: '' });\n"
    })
    expect(constructed.finding('platform/removed-client-api')!.detail).toContain(
      'creates the client with `new RayfinClient()`, which Rayfin 2.0 removed'
    )
    const options = await checkV2({
      'src/services/rayfinClient.ts': CLIENT.replace(
        "  baseUrl: '',",
        "  baseUrl: '',\n  useProxy: true,"
      )
    })
    expect(options.finding('platform/removed-client-api')!.detail).toContain(
      'passes `useProxy` to `RayfinClient.create()`'
    )
    expect(options.finding('platform/removed-client-api')!.detail).not.toContain('persistSession')
  })

  it('flag schema types and packages the 2.x client no longer brings', async () => {
    const out = await checkV2({
      'src/services/types.ts':
        "import type { EntitySchema, FunctionsSchema } from '@microsoft/rayfin-client';\nexport type A = [EntitySchema, FunctionsSchema];\n",
      'src/services/files.ts':
        "import { storageService } from '@microsoft/rayfin-storage';\nexport { storageService };\n"
    })
    const types = out.finding('platform/schema-type-import')!
    expect(types.detail).toContain('`@microsoft/rayfin-data` and `@microsoft/rayfin-functions`')
    expect(out.finding('platform/adapter-package-undeclared')!.detail).toContain(
      '`@microsoft/rayfin-storage`'
    )
  })

  it('flag a service the app uses but never registers', async () => {
    const unregistered = await checkV2({
      'src/services/rayfinClient.ts': CLIENT.replace(
        '  services: { data: dataService<AppSchema>() },\n',
        ''
      )
    })
    expect(unregistered.finding('platform/service-not-registered')!.detail).toContain(
      '`client.data`'
    )
    // A `services` object built elsewhere can't be read: nothing is flagged.
    const built = await checkV2({
      'src/services/rayfinClient.ts': CLIENT.replace(
        'services: { data: dataService<AppSchema>() }',
        'services: makeServices()'
      )
    })
    expect(built.status('platform/service-not-registered')).toBe('pass')
  })

  it('flag the removed Storage prefix option and Kusto connectors', async () => {
    const kusto = (config: string) =>
      `connectors:\n  - name: logs\n    type: kusto\n${config}    auth:\n      type: delegated\n`
    const out = await checkV2({
      'rayfin/rayfin.yml': withService('  storage:\n    enabled: true\n').concat(
        kusto('    config: { workspaceId: w1, itemId: i1 }\n')
      ),
      'src/services/files.ts':
        "import { client } from './rayfinClient';\nexport const files = () => client.storage['docs'].list({ prefix: 'reports/' });\n"
    })
    expect(out.finding('platform/storage-prefix-option')!.detail).toContain('`prefix`')
    expect(out.finding('platform/kusto-connector')!.detail).toContain('`type: eventhouse`')
    expect(out.ids).not.toContain('platform/connector-app-auth')
    // Since 2.2, `kusto` is also Azure Data Explorer's connector, which names no Fabric item.
    const explorer = {
      'rayfin/rayfin.yml': V2_YML + kusto('    operations:\n      - name: listKustoResultsAsync\n')
    }
    expect((await checkV2(explorer)).status('platform/kusto-connector')).toBe('pass')
    expect((await checkV2(explorer, { release: '2.1.0' })).ids).toContain('platform/kusto-connector')
  })

  it('check each connector type’s allowed auth by release', async () => {
    const connectors = (type: string, auth: string) =>
      `connectors:\n  - name: c1\n    type: ${type}\n    auth:\n      type: ${auth}\n`
    const eventhouse = await checkV2({
      'rayfin/rayfin.yml': V2_YML + connectors('eventhouse', 'delegated')
    })
    expect(eventhouse.finding('platform/connector-app-auth')!.detail).toContain(
      '`auth.type: delegated`'
    )
    const allowed = await checkV2({
      'rayfin/rayfin.yml': V2_YML + connectors('eventhouse', 'application')
    })
    expect(allowed.ids).not.toContain('platform/connector-app-auth')
    for (const type of ['fabriciqmcp', 'fabric-dataagent']) {
      const files = { 'rayfin/rayfin.yml': V2_YML + connectors(type, 'application') }
      expect((await checkV2(files)).ids, type).toContain('platform/connector-app-auth')
    }
    // Microsoft 365 connectors could run as the app before 2.2.
    const m365 = { 'rayfin/rayfin.yml': V2_YML + connectors('sharepointonline', 'application') }
    expect((await checkV2(m365)).ids).toContain('platform/connector-app-auth')
    expect((await checkV2(m365, { release: '2.1.0' })).ids).not.toContain(
      'platform/connector-app-auth'
    )
    const kusto136 = await check({
      'rayfin/rayfin.yml': GOOD_PROJECT['rayfin/rayfin.yml'] + connectors('kusto', 'application')
    })
    expect(kusto136.ids).toContain('platform/connector-app-auth')
  })

  it('flag removed entry points and deep dist imports', async () => {
    const out = await checkV2({
      'rayfin/data/Doc.ts':
        "import { blob } from '@microsoft/rayfin-core/experimental';\nexport const x = blob;\n",
      'src/services/deep.ts':
        "import { ApiClient } from '@microsoft/rayfin-lib/dist/ApiClient.js';\nexport { ApiClient };\n"
    })
    const removed = out.finding('platform/removed-experimental-import')!
    expect(removed.locations).toHaveLength(1)
    const core = await checkV2({
      'rayfin/data/Doc.ts':
        "import { blob } from '@microsoft/rayfin-core/experimental';\nexport const x = blob;\n"
    })
    expect(core.finding('platform/removed-experimental-import')!.detail).toContain(
      'imports from `@microsoft/rayfin-core/experimental`, which Rayfin 2.0 removed; import from `@microsoft/rayfin-core` instead'
    )
  })

  it('check the schema’s TypeScript and module scope', async () => {
    const old = await checkV2(
      {},
      {
        packages: [
          { name: '@microsoft/rayfin-core', installed: '2.1.0', declared: '~2.1.0' },
          { name: 'typescript', installed: '5.6.3', declared: '~5.6.0', dev: true }
        ]
      }
    )
    expect(old.finding('config/typescript-version')!.detail).toContain(
      'TypeScript 5.6.3, outside `^5.7.2 || ^6.0.2`'
    )
    const commonJs = await checkV2({
      'package.json': GOOD_PROJECT_V2['package.json'].replace('"type": "module",', '')
    })
    expect(commonJs.finding('config/schema-module-scope')!.file).toBe('package.json')
    const boundary = await checkV2({
      'package.json': GOOD_PROJECT_V2['package.json'].replace('"type": "module",', ''),
      'rayfin/package.json': '{ "type": "module" }\n'
    })
    expect(boundary.ids).not.toContain('config/schema-module-scope')
  })

  it('flag a to-many selection without its [] marker', async () => {
    const notebook = [
      "import { entity, authenticated, uuid, text, many } from '@microsoft/rayfin-core';",
      "import { Todo } from './Todo.js';",
      '',
      '@entity()',
      "@authenticated('read')",
      'export class Notebook {',
      '  @uuid() id!: string;',
      '  @text({ max: 50 }) name!: string;',
      '  @many(() => Todo) todos?: Todo[];',
      '}',
      ''
    ].join('\n')
    const files = {
      'rayfin/data/Notebook.ts': notebook,
      'rayfin/data/schema.ts':
        "import { Todo } from './Todo.js';\nimport { Notebook } from './Notebook.js';\n\nexport type AppSchema = {\n  Todo: Todo;\n  Notebook: Notebook;\n};\n\nexport const schema = [Todo, Notebook];\n"
    }
    const out = await checkV2({
      ...files,
      'src/services/notebooks.ts':
        "import { client } from './rayfinClient';\nexport const list = () => client.data.Notebook.select(['id', 'todos.title']).first(20).executePaginated();\n"
    })
    expect(out.finding('queries/to-many-select-marker')!.detail).toContain(
      "write `'todos[].title'`"
    )
    const marked = await checkV2({
      ...files,
      'src/services/notebooks.ts':
        "import { client } from './rayfinClient';\nexport const list = () => client.data.Notebook.select(['id', 'todos[].title']).first(20).executePaginated();\n"
    })
    expect(marked.ids).not.toContain('queries/to-many-select-marker')
  })

  it('check functions: the worker, duplicate names, and what runs only on Fabric', async () => {
    const yml = withService('  functions:\n    enabled: true\n    auth:\n      type: application\n')
    const app = [
      "import { udf } from '@microsoft/fabric-user-data-functions';",
      "udf.func('listUsers', async () => [])",
      "udf.func('ListUsers', async () => [])",
      "udf.func('listUsers', async () => [])",
      'export const q = async (ctx) => ctx.sql.query(`select 1`)',
      ''
    ].join('\n')
    const worker = (installed: string, cli = '2.1.0') => ({
      packages: [
        { name: '@microsoft/rayfin-core', installed: cli, declared: `~${cli}` },
        { name: '@microsoft/rayfin-cli', installed: cli, declared: `~${cli}` },
        { name: '@microsoft/fabric-user-data-functions', installed, declared: installed }
      ]
    })
    const out = await checkV2(
      { 'rayfin/rayfin.yml': yml, 'rayfin/functions/src/function_app.ts': app },
      worker('1.36.2')
    )
    expect(out.finding('platform/functions-worker-version')!.detail).toContain(
      'the Rayfin 2.1.0 CLI writes'
    )
    const dupes = out.finding('platform/functions-duplicate-name')!
    expect(dupes.severity).toBe('high')
    expect(dupes.locations).toHaveLength(1)
    expect(out.finding('platform/functions-sql-local')!.severity).toBe('note')
    const current = await checkV2(
      { 'rayfin/rayfin.yml': yml, 'rayfin/functions/src/function_app.ts': app },
      worker('2.0.0')
    )
    expect(current.ids).not.toContain('platform/functions-worker-version')
    // Rayfin 2.2's CLI writes metadata that only 2.2 workers read.
    const files = { 'rayfin/rayfin.yml': yml, 'rayfin/functions/src/function_app.ts': app }
    const behind = await checkV2(files, worker('2.1.0', '2.2.0'))
    expect(behind.finding('platform/functions-worker-version')!.detail).toContain('is at 2.1.0')
    expect((await checkV2(files, worker('2.2.0', '2.2.0'))).ids).not.toContain(
      'platform/functions-worker-version'
    )
    // An auth claims provider's context reads secrets with `getSecret()`; a function's doesn't.
    const provider = [
      "import { udf } from '@microsoft/fabric-user-data-functions';",
      "udf.authClaims(async (ctx) => ({ plan: await lookup(ctx.getSecret('ENTITLEMENTS_KEY')) }))",
      "udf.func('getKey', async (ctx) => ctx.getSecret('API_KEY'))",
      ''
    ].join('\n')
    const claims = await checkV2(
      { 'rayfin/rayfin.yml': yml, 'rayfin/functions/src/function_app.ts': provider },
      worker('2.1.0')
    )
    const legacy = claims.finding('platform/functions-legacy-context-api')!
    expect(legacy.line).toBe(3)
    expect(legacy.locations).toHaveLength(0)
  })

  it('accept dynamic claims in policies, and note they don’t run on this computer', async () => {
    const yml = V2_YML.replace(
      '    allowedRedirectUris:',
      '    dynamicClaims:\n      enabled: true\n    allowedRedirectUris:'
    )
    const todo = GOOD_PROJECT_V2['rayfin/data/Todo.ts'].replace(
      'claims.sub.eq(item.user_id)',
      'claims.accountId.eq(item.user_id)'
    )
    const out = await checkV2({ 'rayfin/rayfin.yml': yml, 'rayfin/data/Todo.ts': todo })
    expect(out.ids).not.toContain('policy/unsupported-claim')
    expect(out.finding('platform/dynamic-claims-local')!.severity).toBe('note')
    const undeclared = await checkV2({ 'rayfin/data/Todo.ts': todo })
    expect(undeclared.ids).toContain('policy/unsupported-claim')
    const flags = await checkV2({ 'rayfin/.env.local': 'RAYFIN_FEATURE_FLAGS=dynamicclaims\n' })
    expect(flags.finding('config/stale-feature-flags')!.detail).toContain('`dynamicclaims`')
    // The Universal App's own tests read flags, as `scripts/scaffold.test.mjs` does.
    const templateTest = await checkV2({
      'scripts/scaffold.test.mjs':
        "readFeatureFlags({ RAYFIN_FEATURE_FLAGS: ' Schema-SQLite , storage,,  ' }, dir)\n"
    })
    expect(templateTest.ids).not.toContain('config/stale-feature-flags')
  })

  it('accept PostgreSQL from 2.1 and SWC with Stage 3 decorators', async () => {
    const postgres = V2_YML.replace('dialect: mssql', 'dialect: postgresql')
    expect((await checkV2({ 'rayfin/rayfin.yml': postgres })).ids).not.toContain(
      'config/data-dialect'
    )
    const on20 = await checkV2(
      { 'rayfin/rayfin.yml': postgres },
      { packages: [{ name: '@microsoft/rayfin-core', installed: '2.0.0', declared: '~2.0.0' }] }
    )
    expect(on20.ids).toContain('config/data-dialect')
    const entities =
      "import { Todo } from '../../rayfin/data/Todo';\nexport const fields = Object.keys(new Todo());\n"
    expect((await checkV2({ 'src/services/form.ts': entities })).ids).not.toContain(
      'config/swc-with-runtime-entities'
    )
    const plain = await checkV2({
      'src/services/form.ts': entities,
      'vite.config.ts': GOOD_PROJECT['vite.config.ts']
    })
    expect(plain.ids).toContain('config/swc-with-runtime-entities')
    // The Universal App sets no Vite target: SWC compiles the classes.
    const noTarget = await checkV2({
      'src/services/form.ts': entities,
      'vite.config.ts': GOOD_PROJECT_V2['vite.config.ts'].replace("  build: { target: 'es2022' }\n", '')
    })
    expect(noTarget.findings).toEqual([])
  })

  it('accept the entity classes `rayfin connector generate` imports when the build compiles them', async () => {
    const files = {
      'rayfin/rayfin.yml': `${V2_YML}connectors:\n  - name: sales\n    type: fabric-sqldatabase\n`,
      'rayfin/connectors/sales/schema.ts':
        "import { Orders } from './Orders.js';\nexport { Orders } from './Orders.js';\nexport const connectorConfig = { entities: { Orders } };\n",
      'rayfin/connectors/sales/Orders.ts': 'export class Orders {}\n'
    }
    const rule = 'platform/connector-schema-value-import'
    expect((await checkV2(files)).status(rule)).toBe('pass')
    const plain = { ...files, 'vite.config.ts': GOOD_PROJECT['vite.config.ts'] }
    expect((await checkV2(plain)).status(rule)).toBe('fail')
    // Without SWC, esbuild compiles them for the target the config sets.
    const react = GOOD_PROJECT['vite.config.ts'].replace('plugin-react-swc', 'plugin-react')
    expect((await checkV2({ ...files, 'vite.config.ts': react })).status(rule)).toBe('pass')
  })

  it('flag static claims and scopes that Fabric can’t put into tokens', async () => {
    const auth = (block: string) => ({
      'rayfin/rayfin.yml': V2_YML.replace('    allowedRedirectUris:', `${block}    allowedRedirectUris:`)
    })
    // What `rayfin init` writes, and a value filled in when the app is published.
    const fine = await checkV2(
      auth(
        '    customClaims:\n      app_version: 1.0.0\n      tenant: default\n      region: ${REGION}\n    scopes:\n      - read:data\n'
      )
    )
    expect(fine.findings).toEqual([])

    const claims =
      '    customClaims:\n      city: Zürich\n      plan: ""\n      seats: 5\n      Role: admin\n    scopes:\n      - läs:data\n'
    const out = (await checkV2(auth(claims))).finding('access/static-claims')!
    expect(out.detail).toBe(
      'Found in 5 places: services.auth.customClaims.city, services.auth.customClaims.plan, services.auth.customClaims.seats, services.auth.customClaims.Role, services.auth.scopes[0].'
    )
    // Before 2.2, `rayfin up` takes a number.
    const older = (await checkV2(auth(claims), { release: '2.1.0' })).finding('access/static-claims')!
    expect(older.detail).toMatch(/^Found in 4 places/)
    expect(older.detail).not.toContain('seats')
    const role = await checkV2(auth('    customClaims:\n      role: admin\n'))
    expect(role.finding('access/static-claims')!.detail).toBe(
      "`services.auth.customClaims.role` in rayfin.yml replaces the standard `role` claim in every user's token."
    )
  })

  it('flag allowed Entra applications that aren’t listed by client ID', async () => {
    const id = '5f0c2a8e-1d3b-4c6f-9a7e-2b8d4e6f1a3c'
    const allowed = (ids: string) => ({
      'rayfin/rayfin.yml': V2_YML.replace(
        '    allowedRedirectUris:',
        `      allowedExternalClientIds: ${ids}\n    allowedRedirectUris:`
      )
    })
    const rule = 'access/external-client-ids'
    for (const ids of [`[${id}]`, '[]', '', '[ "${PORTAL_CLIENT_ID}" ]']) {
      expect((await checkV2(allowed(ids))).status(rule), ids).toBe('pass')
    }
    const named = await checkV2(allowed(`[${id}, api://my-portal]`))
    expect(named.finding(rule)!.detail).toContain(
      "lists `api://my-portal`, which isn't an Entra client ID"
    )
    const twice = await checkV2(allowed(`[${id}, ${id.toUpperCase()}]`))
    expect(twice.finding(rule)!.detail).toContain('more than once')
    expect((await checkV2(allowed(id))).finding(rule)!.detail).toContain("isn't a list")
    // Before 2.2, Rayfin has no such setting.
    expect((await checkV2(allowed(id), { release: '2.1.0' })).status(rule)).toBe('na')
  })

  it('flag connector policies Rayfin refuses, doesn’t apply, or nobody passes', async () => {
    const connector = (type: string, policy: string, yml = V2_YML) => ({
      'rayfin/rayfin.yml': `${yml}connectors:\n  - name: sales\n    type: ${type}\n    policy: ${policy}\n`
    })
    const rule = 'policy/connector-policy'
    const model = 'fabric-semanticmodel'
    for (const policy of [
      `claims.email.eq('ada@contoso.com')`,
      JSON.stringify(`claims.sub.neq('a').or( claims . role.eq("admin").and(claims.email.eq('it\\'s')) )`),
      `claims.sub.eq('\${OWNER_ID}')`,
      '${SALES_POLICY}'
    ]) {
      expect((await checkV2(connector(model, policy))).status(rule), policy).toBe('pass')
    }
    const sql = await checkV2(connector('fabric-warehouse', `claims.sub.eq('a')`))
    expect(sql.finding(rule)!.detail).toBe(
      "The `fabric-warehouse` connector `sales` has a `policy`, which SQL connectors don't take."
    )
    for (const policy of [
      'claims.role.eq(admin)',
      `claims.role.in('admin')`,
      `"(claims) => claims.role.eq('admin')"`,
      `claims.role.eq('admin').and(claims.sub.eq('a')`,
      '{ role: admin }',
      ''
    ]) {
      const out = await checkV2(connector(model, policy))
      expect(out.finding(rule)?.detail, policy).toContain("can't read the `policy`")
    }

    // A claim has to come from Rayfin, or from the app's claims provider.
    const region = `claims.region.eq('West')`
    expect((await checkV2(connector(model, region))).finding(rule)!.detail).toBe(
      "The `policy` of the connector `sales` compares `claims.region`, which no user's token has."
    )
    const dynamic = V2_YML.replace(
      '    allowedRedirectUris:',
      '    dynamicClaims:\n      enabled: true\n    allowedRedirectUris:'
    )
    expect((await checkV2(connector(model, region, dynamic))).status(rule)).toBe('pass')
    const reserved = await checkV2(connector(model, `claims.name.eq('Ada')`, dynamic))
    expect(reserved.finding(rule)!.detail).toContain('`claims.name`')

    const older = await checkV2(connector(model, region), { release: '2.1.0' })
    expect(older.finding(rule)!.detail).toContain('this app is on Rayfin 2.1.0')
  })

  it('flag functions registered in a way the Rayfin CLI can’t read', async () => {
    const functions = (lines: string[]) => ({
      'rayfin/rayfin.yml': withService(
        '  functions:\n    enabled: true\n    auth:\n      type: application\n'
      ),
      'rayfin/functions/src/function_app.ts': [
        "import { UserDataFunctions } from '@microsoft/fabric-user-data-functions';",
        'const udf = new UserDataFunctions();',
        ...lines,
        ''
      ].join('\n')
    })
    const rule = 'platform/functions-inline-handler'
    const inline = await checkV2(
      functions([
        "udf.func('a', async ({ id }: { id: string }, ctx: RayfinContext<AppSchema>): Promise<{ ok: boolean }> => ({ ok: true }), [])",
        'udf.func("b", /* no input */ async function b() { return 1 }, [])',
        "udf.func('c', text => text, [])",
        "udf.func('d', <T,>(value: T) => value, [])",
        'udf.authClaims(async (ctx) => ({ plan: "pro" }))'
      ])
    )
    expect(inline.status(rule)).toBe('pass')
    const files = functions([
      "udf.func('addNote', addNote, [])",
      "udf.func('log', withLog(async () => 1), [])",
      'udf.func(NAME, async () => 1, [])',
      'udf.func(`list`, async () => 1, [])',
      'udf.authClaims(claimsOf)'
    ])
    // Older CLIs skip them, so they're never published.
    for (const release of ['2.2.0', '2.1.0']) {
      const out = (await checkV2(files, { release })).finding(rule)!
      expect(out.line).toBe(3)
      expect(out.detail).toMatch(/^Found in 5 places/)
    }
    const handler = await checkV2(functions(["udf.func('addNote', addNote, [])"]))
    expect(handler.finding(rule)!.detail).toBe(
      "`rayfin/functions/src/function_app.ts` calls `udf.func('addNote')` with a handler that isn't written in place."
    )
  })
})

describe('Rayfin 1.36 rules', () => {
  it('flags reserved entity names and unsupported relationship options', async () => {
    const event = [
      "import { entity, authenticated, uuid, text, one } from '@microsoft/rayfin-core';",
      "import { Todo } from './Todo.js';",
      '',
      '@entity()',
      "@authenticated('read')",
      'export class Date {',
      '  @uuid() id!: string;',
      '  @text({ max: 50 }) label!: string;',
      "  @one(() => Todo, { optional: true, foreignKey: 'todo' }) todo?: Todo;",
      '}',
      ''
    ].join('\n')
    const out = await check({
      'rayfin/data/Date.ts': event,
      'rayfin/data/schema.ts':
        "import { Todo } from './Todo.js';\nimport { Date } from './Date.js';\n\nexport type AppSchema = {\n  Todo: Todo;\n  Date: Date;\n};\n\nexport const schema = [Todo, Date];\n"
    })
    expect(out.finding('data-model/reserved-entity-name')!.detail).toContain('`Date`')
    const relation = out.finding('data-model/relation-options')!
    expect(relation.detail).toContain('passes `foreignKey` to `@one`')

    const renamed = await check({
      'rayfin/data/Date.ts': event.replace('@entity()', "@entity('EventDate')").replace(", foreignKey: 'todo'", '')
    })
    expect(renamed.ids).not.toContain('data-model/reserved-entity-name')
    expect(renamed.ids).not.toContain('data-model/relation-options')
  })

  it('flags removed experimental imports, removed audiences, and the old context API', async () => {
    const out = await check({
      'rayfin/data/Note.ts':
        "import { entity, text, blob } from '@microsoft/rayfin-core/experimental';\nexport const x = [entity, text, blob]\n",
      'rayfin/rayfin.yml': YML.replace(
        '  staticHosting:',
        '  functions:\n    enabled: true\n    auth:\n      type: application\n  staticHosting:'
      ),
      'rayfin/functions/src/function_app.ts': [
        'export const f = async (ctx) => {',
        '  const a = AudienceType.KeyVault',
        "  const t = await ctx.getToken(AudienceType.Sql)",
        "  const s = await ctx.getSecret('API_KEY')",
        '  return [a, t, s]',
        '}',
        ''
      ].join('\n')
    })
    const moved = out.finding('platform/removed-experimental-import')!
    expect(moved.detail).toContain('`entity`, `text`')
    expect(moved.detail).not.toContain('`blob`')
    expect(out.finding('platform/functions-removed-audience')!.detail).toContain('AudienceType.KeyVault')
    expect(out.finding('platform/functions-legacy-context-api')!.locations).toHaveLength(1)

    // Code that's correct for an older Rayfin isn't flagged by 1.36-only rules.
    const older = await check(
      { 'rayfin/data/Note.ts': "import { entity } from '@microsoft/rayfin-core/experimental';\n" },
      { packages: [{ name: '@microsoft/rayfin-core', installed: '1.35.1', declared: '1.35.1' }] }
    )
    expect(older.status('platform/removed-experimental-import')).toBe('na')
  })

  it('checks rayfin.yml settings that changed in 1.35.1 and 1.36', async () => {
    const yml = YML.replace('    assetAccess: protected\n', '')
      .replace('  staticHosting:', '  connectors:\n    enabled: true\n  staticHosting:')
      .replace('    enabled: true\n    folder: dist', '    enabled: true\n    anonymousAccess: true\n    folder: dist')
    const out = await check({
      'rayfin/rayfin.yml': yml,
      'rayfin/.env.local': 'RAYFIN_FEATURE_FLAGS=storage,functions\nSECRET_TOKEN=abc123\n'
    })
    expect(out.finding('config/static-hosting-posture')!.severity).toBe('low')
    const deprecated = out.finding('config/deprecated-yml-keys')!
    expect(deprecated.detail).toMatch(/services\.connectors\.enabled/)
    expect(deprecated.detail).toMatch(/anonymousAccess/)
    const flags = out.finding('config/stale-feature-flags')!
    expect(flags.detail).toContain('`functions`')
    expect(flags.detail).not.toContain('`storage`')
    expect(flags.excerpt).not.toContain('SECRET_TOKEN')
    // Storage needs no flag either since Rayfin 2.0.
    const onRayfin2 = await check(
      { 'rayfin/.env.local': 'RAYFIN_FEATURE_FLAGS=storage\n' },
      { packages: [{ name: '@microsoft/rayfin-core', installed: '2.0.0', declared: '~2.0.0' }] }
    )
    expect(onRayfin2.finding('config/stale-feature-flags')!.detail).toContain('`storage`')

    const embedded = await check({
      'rayfin/rayfin.yml': YML.replace('    assetAccess: protected', '    assetAccess: public\n    embedded:\n      only: true')
    })
    expect(embedded.finding('config/embedded-public-conflict')!.severity).toBe('high')
  })

  it('flags Entra token sign-in without the exchange enabled', async () => {
    const direct = "import { signInWithEntraToken } from '@microsoft/rayfin-auth-provider-fabric';\nawait signInWithEntraToken(client.auth, { entraToken })\n"
    const local =
      "if (import.meta.env.DEV) {\n  const localDev = await import('@microsoft/rayfin-local-dev');\n  const token = await localDev.fetchRayfinLocalSessionToken();\n}\n"
    const enabled = YML.replace(
      '    fabric:\n      enabled: true',
      '    fabric:\n      enabled: true\n      externalEntraExchange: true'
    )
    for (const [call, source] of [
      ['signInWithEntraToken()', direct],
      ['fetchRayfinLocalSessionToken()', local]
    ]) {
      const off = await check({ 'src/services/auth.ts': source })
      expect(off.finding('access/entra-exchange-not-enabled')?.detail).toContain(call)
      const on = await check({ 'src/services/auth.ts': source, 'rayfin/rayfin.yml': enabled })
      expect(on.ids).not.toContain('access/entra-exchange-not-enabled')
    }
  })
})

describe('accessibility rules', () => {
  it('flags images without alt text but not ones with alt or spread props', async () => {
    const out = await check({
      'src/Gallery.tsx':
        'export const G = (p: object) => (\n  <div>\n    <img src="/a.png" />\n    <img src="/b.png" alt="" />\n    <img {...p} />\n    <img src={url} onLoad={() => x > 1} alt={label} />\n  </div>\n)\n'
    })
    const f = out.finding('accessibility/img-alt')!
    expect(f.line).toBe(3)
    expect(f.locations).toHaveLength(0)
  })
})

describe('quick checks in another language', () => {
  afterEach(async () => {
    await setLanguage('en')
  })

  const anonymousRead = {
    'rayfin/data/Todo.ts': TODO.replace('@entity()', "@entity()\n@anonymous('read')")
  }

  it('keep the English detail for Copilot and add one in the interface’s language', async () => {
    await setLanguage('de')
    const f = (await check(anonymousRead)).finding('policy/anonymous-grant')!
    expect(f.detail).toBe(
      '`Todo` allows anonymous reads. They work in the local preview, but publishing fails unless your tenant admin has turned on anonymous data access for Fabric apps.'
    )
    expect(f.detailText).toBe(
      '`Todo` erlaubt anonyme Lesezugriffe. Sie funktionieren in der lokalen Vorschau, aber die Veröffentlichung schlägt fehl, sofern dein Mandantenadministrator den anonymen Datenzugriff für Fabric-Apps nicht eingeschaltet hat.'
    )
  })

  it('sum up several places in the interface’s language', async () => {
    await setLanguage('de')
    const todo = TODO.replace(/@text\(\{ max: \d+ \}\)/g, '@text()')
    const out = await check({ 'rayfin/data/Todo.ts': todo })
    const noMax = out.finding('data-model/text-without-max')!
    expect(noMax.detail).toBe('2 text fields have no maximum length: Todo.title, Todo.user_id.')
    expect(noMax.detailText).toBe(
      '2 Textfelder haben keine maximale Länge: Todo.title, Todo.user_id.'
    )
    const connectors = YML.replace('services:\n', 'services:\n  connectors:\n    enabled: true\n')
    const yml = connectors.replace('folder: dist', 'anonymousAccess: true\n    folder: dist')
    const old = (await check({ 'rayfin/rayfin.yml': yml })).finding('config/deprecated-yml-keys')!
    expect(old.detail).toBe(
      'Found in 2 places: services.connectors.enabled, services.staticHosting.anonymousAccess.'
    )
    expect(old.detailText).toBe(
      'An 2 Stellen gefunden: services.connectors.enabled, services.staticHosting.anonymousAccess.'
    )
  })

  it('add nothing in English', async () => {
    const f = (await check(anonymousRead)).finding('policy/anonymous-grant')!
    expect(f).not.toHaveProperty('detailText')
  })
})
