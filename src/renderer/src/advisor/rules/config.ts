import { isUnder, relativeTo } from '../../model/projectLayout'
import type { QuickContext } from '../context'
import type { QuickHit, QuickRuleImpl } from '../quick'
import { say } from '../quick'
import {
  compareSemver,
  firstLine,
  importsOf,
  importsValues,
  isPrerelease,
  jsonKeyLine,
  lineOf,
  matchAll,
  parseJsonc,
  resolveRelative,
  semverCore,
  yamlKeyLine,
  type SemverCore,
  type SourceFile
} from '../source'
import { code, onRayfin } from './util'

type Obj = Record<string, unknown>

const TSCONFIG = /^(rayfin\/)?tsconfig[^/]*\.json$/
const VITE_CONFIG = /^vite\.config\.(ts|mts|js|mjs|cjs)$/
/** Local env files the CLI and frameworks read (root and `rayfin/`). */
const ENV_FILE = /^(rayfin\/)?\.env(\.[^/]+)?$/
const TEST_FILE = /(\.test\.|\.spec\.|(^|\/)__tests__\/)/i
/** The SWC plugin's parser set to read decorators… */
const SWC_DECORATORS = /\bdecorators\s*[:=]\s*true\b/
/** …as TC39 Stage 3 ones. */
const SWC_STAGE3 = /\bdecoratorVersion\s*[:=]\s*['"]2022-03['"]/
const TYPESCRIPT = 'typescript'
/** The TypeScript versions Rayfin 2.x compiles schemas with. */
const SUPPORTED_TYPESCRIPT = '^5.7.2 || ^6.0.2'

/** Whether Rayfin 2.x compiles schemas with this TypeScript (`^5.7.2 || ^6.0.2`, no prereleases). */
function supportedTypeScript(version: string): boolean {
  if (isPrerelease(version)) return false
  const v = semverCore(version)
  if (!v) return true
  const within = (lo: SemverCore, hi: SemverCore) =>
    compareSemver(v, lo) >= 0 && compareSemver(v, hi) < 0
  return within([5, 7, 2], [6, 0, 0]) || within([6, 0, 2], [7, 0, 0])
}

function viteConfig(ctx: QuickContext): SourceFile | undefined {
  return ctx.sources((p) => VITE_CONFIG.test(relativeTo(p, ctx.layout.frontendRoot) ?? ''))[0]
}

/** Whether an import from `fromFile` pulls in the data model (its folder, or the data package). */
function importsDataModel(ctx: QuickContext, fromFile: string, spec: string): boolean {
  const target = resolveRelative(fromFile, spec) ?? spec
  if (/(^|\/)rayfin\/data(\/|$)/.test(target)) return true
  const { dataRoot } = ctx.layout
  if (dataRoot && (target === dataRoot || isUnder(target, dataRoot))) return true
  const pkg = ctx.dataPackage
  return Boolean(pkg && (spec === pkg || spec.startsWith(`${pkg}/`)))
}

/** A frontend import that pulls entity classes (not just types) into the bundle. */
interface EntityImport {
  file: string
  line: number
  label: string
  /** The module it imports. */
  from: string
}

/** Frontend imports that pull entity classes (not just types) into the bundle. */
function runtimeEntityImports(ctx: QuickContext): EntityImport[] {
  const found: EntityImport[] = []
  for (const src of ctx.frontend) {
    for (const stmt of importsOf(src.masked)) {
      if (!importsDataModel(ctx, src.path, stmt.from) || !importsValues(stmt)) continue
      const line = lineOf(src, stmt.index)
      found.push({ file: src.path, line, label: `${src.path}:${line}`, from: stmt.from })
    }
  }
  return found
}

function compilerOptions(json: unknown): Obj | undefined {
  const co = (json as Obj | null)?.compilerOptions
  return co && typeof co === 'object' ? (co as Obj) : undefined
}

/**
 * The effective `compilerOptions.lib` for a tsconfig, following `extends`
 * within the project. `undefined` = not set anywhere; `null` = can't tell.
 */
function effectiveLib(ctx: QuickContext, path: string): { lib: string[] | undefined; path: string } | null {
  let current: string | undefined = path
  for (let depth = 0; current && depth < 6; depth++) {
    const src = ctx.file(current)
    if (!src) return null
    const json = parseJsonc(src.text) as Obj | null
    if (!json) return null
    const lib = compilerOptions(json)?.lib
    if (Array.isArray(lib)) return { lib: lib.map(String), path: current }
    const ext = json.extends
    if (typeof ext !== 'string') return { lib: undefined, path: current }
    const resolved = resolveRelative(current, ext)
    if (!resolved) return null
    current = resolved.endsWith('.json') ? resolved : `${resolved}.json`
  }
  return null
}

/**
 * A tsconfig's effective `compilerOptions[key]`, following `extends` within
 * the project: `undefined` when no file sets it, `null` when that can't be
 * told (it extends a file the snapshot doesn't have, such as a package's).
 */
function effectiveOption(ctx: QuickContext, path: string, key: string): unknown {
  let current: string | undefined = path
  for (let depth = 0; current && depth < 6; depth++) {
    const src = ctx.file(current)
    if (!src) return null
    const json = parseJsonc(src.text) as Obj | null
    if (!json) return null
    const value = compilerOptions(json)?.[key]
    if (value !== undefined) return value
    const ext = json.extends
    if (ext === undefined) return undefined
    if (typeof ext !== 'string') return null
    const resolved = resolveRelative(current, ext)
    if (!resolved) return null
    current = resolved.endsWith('.json') ? resolved : `${resolved}.json`
  }
  return null
}

export const configRules: QuickRuleImpl[] = [
  {
    id: 'config/missing-service-blocks',
    run: (ctx) => {
      if (!ctx.yml) return 'na'
      const services = ctx.yml.data.services
      const obj = services && typeof services === 'object' ? (services as Obj) : {}
      return ['auth', 'data']
        .filter((k) => !(k in obj))
        .map((k) => ({
          file: ctx.yml!.path,
          line: yamlKeyLine(ctx.yml!.text, ['services']) ?? 1,
          label: `services.${k}`,
          ...say((w) =>
            w.t('config/missing-service-blocks.hit', { service: code(`services.${k}`) })
          )
        }))
    }
  },
  {
    id: 'config/data-dialect',
    run: (ctx) => {
      if (!ctx.yml || !ctx.enabled('data')) return []
      const dialect = ctx.service('data')?.dialect
      if (dialect === 'mssql') return []
      // Since Rayfin 2.1, apps can use PostgreSQL, which Pro workspaces require.
      const pro = onRayfin(ctx, [2, 1, 0])
      if (pro && dialect === 'postgresql') return []
      return [
        {
          file: ctx.yml.path,
          line:
            yamlKeyLine(ctx.yml.text, ['services', 'data', 'dialect']) ??
            yamlKeyLine(ctx.yml.text, ['services', 'data']),
          label: 'services.data',
          ...say((w) =>
            dialect === undefined
              ? w.t('config/data-dialect.noDialect', {
                  service: code('services.data'),
                  dialect: code('dialect')
                })
              : w.t(
                  pro ? 'config/data-dialect.wrongDialectPro' : 'config/data-dialect.wrongDialect',
                  {
                    setting: code('services.data.dialect'),
                    value: code(String(dialect)),
                    mssql: code('mssql'),
                    postgresql: code('postgresql')
                  }
                )
          )
        }
      ]
    }
  },
  {
    id: 'config/experimental-decorators',
    run: (ctx) => {
      const hits: QuickHit[] = []
      for (const src of ctx.sources((p) => TSCONFIG.test(p))) {
        const co = compilerOptions(parseJsonc(src.text))
        for (const key of ['experimentalDecorators', 'emitDecoratorMetadata']) {
          if (co?.[key] !== true) continue
          hits.push({
            file: src.path,
            line: jsonKeyLine(src.text, key),
            label: `${src.path} ${key}`,
            ...say((w) =>
              w.t('config/experimental-decorators.hit', {
                file: code(src.path),
                option: code(`${key}: true`)
              })
            )
          })
        }
      }
      return hits
    }
  },
  {
    id: 'config/decorators-lib',
    run: (ctx) => {
      const start = ctx.file('rayfin/tsconfig.json') ? 'rayfin/tsconfig.json' : 'tsconfig.json'
      if (!ctx.file(start)) return 'na'
      const found = effectiveLib(ctx, start)
      if (!found) return 'na'
      const ok = found.lib?.some((l) => /^esnext(\.decorators)?$/i.test(l.trim()))
      if (ok) return []
      const src = ctx.file(found.path)!
      return [
        {
          file: found.path,
          line: jsonKeyLine(src.text, found.lib ? 'lib' : 'compilerOptions'),
          label: found.path,
          ...say((w) => {
            const values = {
              file: code(found.path),
              lib: code('lib'),
              decorators: code('ESNext.Decorators')
            }
            return found.lib
              ? w.t('config/decorators-lib.libMissing', values)
              : w.t('config/decorators-lib.noLib', values)
          })
        }
      ]
    }
  },
  {
    id: 'config/swc-with-runtime-entities',
    run: (ctx) => {
      const vite = viteConfig(ctx)
      if (!vite || !/plugin-react-swc/.test(vite.masked)) return []
      // Stage 3 decorators turned on, as the Rayfin 2.x templates do, compile the entities.
      if (SWC_DECORATORS.test(vite.masked) && SWC_STAGE3.test(vite.masked)) return []
      return runtimeEntityImports(ctx).map(({ from, ...where }) => ({
        ...where,
        ...say((w) =>
          w.t('config/swc-with-runtime-entities.hit', {
            file: code(where.file),
            module: code(from),
            plugin: code('@vitejs/plugin-react-swc')
          })
        )
      }))
    }
  },
  {
    id: 'config/vite-target',
    run: (ctx) => {
      const vite = viteConfig(ctx)
      const imports = runtimeEntityImports(ctx)
      if (!vite || imports.length === 0) return []
      if (/target\s*:\s*['"`](es202[2-9]|es20[3-9]\d|esnext)['"`]/i.test(vite.masked)) return []
      return [
        {
          file: vite.path,
          line: firstLine(vite.masked, /\bbuild\s*:/) ?? 1,
          label: vite.path,
          ...say((w) =>
            w.t('config/vite-target.hit', { file: code(vite.path), example: imports[0].label })
          )
        }
      ]
    }
  },
  {
    id: 'config/static-hosting-folder',
    run: (ctx) => {
      const hosting = ctx.service('staticHosting')
      const folder = hosting?.folder
      const vite = viteConfig(ctx)
      if (!ctx.yml || hosting?.enabled !== true || typeof folder !== 'string' || !vite) return []
      const root = hosting.root
      if (typeof root === 'string' && !['', '.', './'].includes(root.trim())) return []
      if (/\broot\s*:/.test(vite.masked)) return []
      const outDir = /\boutDir\s*:\s*['"`]([^'"`]+)['"`]/.exec(vite.masked)?.[1] ?? 'dist'
      const norm = (s: string): string => s.trim().replace(/^\.\//, '').replace(/\/+$/, '')
      if (norm(folder) === norm(outDir)) return []
      return [
        {
          file: ctx.yml.path,
          line: yamlKeyLine(ctx.yml.text, ['services', 'staticHosting', 'folder']),
          label: 'services.staticHosting.folder',
          ...say((w) =>
            w.t('config/static-hosting-folder.hit', {
              setting: code('staticHosting.folder'),
              folder: code(folder),
              outDir: code(outDir)
            })
          )
        }
      ]
    }
  },
  {
    id: 'config/deprecated-yml-keys',
    run: (ctx) => {
      if (!ctx.yml) return 'na'
      const yml = ctx.yml
      const hits: QuickHit[] = ['frontend', 'publishable_key']
        .filter((k) => k in yml.data)
        .map((k) => ({
          file: yml.path,
          line: yamlKeyLine(yml.text, [k]),
          label: k,
          ...say((w) => w.t('config/deprecated-yml-keys.topLevelKey', { key: code(`${k}:`) }))
        }))
      if (ctx.service('connectors') && 'enabled' in (ctx.service('connectors') as Obj)) {
        hits.push({
          file: yml.path,
          line: yamlKeyLine(yml.text, ['services', 'connectors', 'enabled']),
          label: 'services.connectors.enabled',
          ...say((w) =>
            w.t('config/deprecated-yml-keys.connectorsEnabled', {
              setting: code('services.connectors.enabled')
            })
          )
        })
      }
      if (ctx.service('staticHosting') && 'anonymousAccess' in (ctx.service('staticHosting') as Obj)) {
        hits.push({
          file: yml.path,
          line: yamlKeyLine(yml.text, ['services', 'staticHosting', 'anonymousAccess']),
          label: 'services.staticHosting.anonymousAccess',
          ...say((w) =>
            w.t('config/deprecated-yml-keys.anonymousAccess', {
              setting: code('services.staticHosting.anonymousAccess'),
              replacement: code('assetAccess')
            })
          )
        })
      }
      return hits
    }
  },
  {
    id: 'config/functions-auth',
    run: (ctx) => {
      if (!ctx.yml || !ctx.enabled('functions')) return []
      const auth = ctx.service('functions')?.auth
      const type = auth && typeof auth === 'object' ? (auth as Obj).type : undefined
      if (type === 'application') return []
      return [
        {
          file: ctx.yml.path,
          line:
            yamlKeyLine(ctx.yml.text, ['services', 'functions', 'auth']) ??
            yamlKeyLine(ctx.yml.text, ['services', 'functions']),
          label: 'services.functions.auth',
          ...say((w) =>
            type === undefined
              ? w.t('config/functions-auth.noAuth', {
                  service: code('services.functions'),
                  setting: code('auth.type: application')
                })
              : w.t('config/functions-auth.wrongType', {
                  setting: code('services.functions.auth.type'),
                  value: code(String(type)),
                  application: code('application')
                })
          )
        }
      ]
    }
  },
  {
    id: 'config/static-hosting-posture',
    run: (ctx) => {
      const hosting = ctx.service('staticHosting')
      if (!ctx.yml || hosting?.enabled !== true) return []
      const access = hosting.assetAccess
      if (access === 'protected' || access === 'public') return []
      return [
        {
          file: ctx.yml.path,
          line:
            yamlKeyLine(ctx.yml.text, ['services', 'staticHosting', 'assetAccess']) ??
            yamlKeyLine(ctx.yml.text, ['services', 'staticHosting']),
          label: 'services.staticHosting.assetAccess',
          ...say((w) =>
            access === undefined
              ? w.t('config/static-hosting-posture.noAccess', {
                  service: code('services.staticHosting'),
                  setting: code('assetAccess')
                })
              : w.t('config/static-hosting-posture.wrongAccess', {
                  setting: code('services.staticHosting.assetAccess'),
                  value: code(String(access)),
                  protected: code('protected'),
                  public: code('public')
                })
          )
        }
      ]
    }
  },
  {
    id: 'config/embedded-public-conflict',
    run: (ctx) => {
      const hosting = ctx.service('staticHosting')
      const embedded = hosting?.embedded
      const only = Boolean(embedded) && typeof embedded === 'object' && (embedded as Obj).only === true
      if (!ctx.yml || hosting?.assetAccess !== 'public' || !only) return []
      return [
        {
          file: ctx.yml.path,
          line: yamlKeyLine(ctx.yml.text, ['services', 'staticHosting', 'assetAccess']),
          label: 'services.staticHosting',
          ...say((w) =>
            w.t('config/embedded-public-conflict.hit', {
              service: code('services.staticHosting'),
              public: code('assetAccess: public'),
              embedded: code('embedded.only: true')
            })
          )
        }
      ]
    }
  },
  {
    id: 'config/stale-feature-flags',
    run: (ctx) => {
      const hits: QuickHit[] = []
      // Functions and connectors need no flag since Rayfin 1.36, and storage
      // since 2.0, when `services.auth.dynamicClaims` replaced any dynamic claims flag.
      const v2 = onRayfin(ctx, [2, 0, 0])
      const unflagged = new Set([
        'functions',
        'connectors',
        ...(v2 ? ['storage', 'dynamicclaims'] : [])
      ])
      const files = ctx.sources(
        (p) =>
          (ENV_FILE.test(p) ||
            p === 'package.json' ||
            p.startsWith('.github/workflows/') ||
            p.startsWith('scripts/')) &&
          // Tests set flags to exercise how they're read, as the Rayfin templates' own do.
          !TEST_FILE.test(p)
      )
      for (const src of files) {
        for (const m of matchAll(/RAYFIN_FEATURE_FLAGS\s*[=:]\s*["']?([A-Za-z0-9_,\- ]+)/, src.masked)) {
          const stale = m[1]
            .split(/[,\s]+/)
            .map((f) => f.trim().toLowerCase())
            .filter((f) => unflagged.has(f))
          if (stale.length === 0) continue
          const flags = [...new Set(stale)]
          const line = lineOf(src, m.index)
          hits.push({
            file: src.path,
            line,
            label: src.path,
            // Only the flag's own line: env files can hold secrets on neighboring lines.
            excerpt: { text: src.text.split(/\r?\n/)[line - 1] ?? '', start: line },
            ...say((w) =>
              w.t('config/stale-feature-flags.hit', {
                file: code(src.path),
                flags: w.list(flags.map(code)),
                variable: code('RAYFIN_FEATURE_FLAGS'),
                count: flags.length
              })
            )
          })
        }
      }
      return hits
    }
  },
  {
    id: 'config/connectors-list-shape',
    run: (ctx) => {
      const block = ctx.yml?.data.connectors
      if (!ctx.yml || block === undefined || block === null || Array.isArray(block)) return []
      if (typeof block !== 'object') return []
      const names = Object.keys(block as Obj)
      return [
        {
          file: ctx.yml.path,
          line: yamlKeyLine(ctx.yml.text, ['connectors']),
          label: names.join(', ') || 'connectors',
          ...say((w) =>
            w.t('config/connectors-list-shape.hit', {
              key: code('connectors:'),
              names: w.join(names.map(code)),
              entry: code('- name:')
            })
          )
        }
      ]
    }
  },
  {
    id: 'config/typescript-version',
    run: (ctx) => {
      const ts = ctx.packages.find((p) => p.name === TYPESCRIPT)
      if (!ts?.installed) return ts?.declared ? 'skipped' : 'na'
      if (supportedTypeScript(ts.installed)) return []
      const version = ts.installed
      // The manifest that declares it: the data package's, else the root's.
      const manifest = [
        ctx.layout.dataRoot ? `${ctx.layout.dataRoot}/package.json` : '',
        'package.json'
      ].find((p) => p && jsonKeyLine(ctx.file(p)?.text ?? '', TYPESCRIPT) !== undefined)
      return [
        {
          file: manifest,
          line: manifest ? jsonKeyLine(ctx.file(manifest)?.text ?? '', TYPESCRIPT) : undefined,
          label: `typescript ${version}`,
          ...say((w) =>
            w.t('config/typescript-version.hit', { version, range: code(SUPPORTED_TYPESCRIPT) })
          )
        }
      ]
    }
  },
  {
    id: 'config/schema-module-scope',
    run: (ctx) => {
      // A data package, as in the Universal App, is its own ES module package.
      if (ctx.layout.dataRoot) return 'na'
      const tsconfig = 'rayfin/tsconfig.json'
      if (!ctx.file(tsconfig)) return []
      const nodeNext = ['module', 'moduleResolution'].some((key) => {
        const value = effectiveOption(ctx, tsconfig, key)
        return typeof value === 'string' && /^node(16|next)$/i.test(value)
      })
      if (!nodeNext) return []
      // The package.json nearest the entities decides how they compile.
      const manifest = ['rayfin/data/package.json', 'rayfin/package.json', 'package.json'].find(
        (p) => Boolean(ctx.file(p))
      )
      if (!manifest) return []
      const text = ctx.file(manifest)?.text ?? ''
      if ((parseJsonc(text) as Obj | null)?.type === 'module') return []
      return [
        {
          file: manifest,
          line: jsonKeyLine(text, 'type') ?? 1,
          label: manifest,
          ...say((w) =>
            w.t('config/schema-module-scope.hit', {
              tsconfig: code(tsconfig),
              manifest: code(manifest),
              type: code('"type": "module"')
            })
          )
        }
      ]
    }
  }
]
