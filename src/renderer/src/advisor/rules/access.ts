import { isUnder } from '../../model/projectLayout'
import type { QuickHit, QuickRuleImpl } from '../quick'
import { listLabels, say } from '../quick'
import { dynamicImports, importsOf, lineOf, yamlKeyLine } from '../source'
import { CODE_FILE, RESERVED_CLAIMS, code, lineContaining, onRayfin, regexHits } from './util'

const FABRIC_PROVIDER = '@microsoft/rayfin-auth-provider-fabric'
const CLIENT_IDS = 'services.auth.fabric.allowedExternalClientIds'
const GUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/**
 * Why Fabric can't put a static claim or scope into users' tokens, if it
 * can't. `rayfin up` refuses values that aren't text since Rayfin 2.2
 * (`textOnly`), and fills in a `${…}` value only when it publishes.
 */
function tokenValueProblem(
  value: unknown,
  textOnly: boolean
): 'empty' | 'nonAscii' | 'notText' | undefined {
  if (typeof value !== 'string') {
    if (!textOnly) return undefined
    return value === null ? 'empty' : 'notText'
  }
  if (value.includes('${')) return undefined
  if (value === '') return 'empty'
  return /[\u0080-\uffff]/.test(value) ? 'nonAscii' : undefined
}

/** A YAML value as inline code: text as it is, and anything else as JSON writes it. */
function valueCode(value: unknown): string {
  return code(typeof value === 'string' ? value : JSON.stringify(value))
}

export const accessRules: QuickRuleImpl[] = [
  {
    id: 'access/entity-missing-permission',
    run: (ctx) =>
      ctx.model.entities
        .filter((e) => e.permissions.length === 0)
        .map((e) => ({
          file: e.file,
          line: e.line,
          label: e.name,
          ...say((w) => w.t('access/entity-missing-permission.hit', { entity: code(e.name) }))
        })),
    summarize: (hits) =>
      say((w) =>
        w.t('access/entity-missing-permission.summary', {
          count: hits.length,
          entities: listLabels(hits, w)
        })
      )
  },
  {
    id: 'access/on-auth-state-change',
    run: (ctx) =>
      regexHits(ctx.frontend, /\bonAuthStateChange\b/, (src) =>
        say((w) =>
          w.t('access/on-auth-state-change.hit', {
            file: code(src.path),
            method: code('onAuthStateChange')
          })
        )
      )
  },
  {
    id: 'access/fabric-provider-missing',
    run: (ctx) => {
      const fabric = ctx.service('auth')?.fabric as { enabled?: unknown } | undefined
      if (fabric?.enabled !== true || !ctx.yml) return []
      if (ctx.hasDependency(FABRIC_PROVIDER)) return []
      return [
        {
          file: ctx.yml.path,
          line: yamlKeyLine(ctx.yml.text, ['services', 'auth', 'fabric']),
          label: 'package.json',
          ...say((w) =>
            w.t('access/fabric-provider-missing.hit', {
              setting: code('services.auth.fabric.enabled'),
              package: code(FABRIC_PROVIDER)
            })
          )
        }
      ]
    }
  },
  {
    id: 'access/fabric-provider-dynamic-import',
    run: (ctx) => {
      if (!ctx.hasDependency(FABRIC_PROVIDER)) return []
      let imported = false
      const lazy: QuickHit[] = []
      for (const src of ctx.frontend) {
        if (importsOf(src.masked).some((s) => s.from === FABRIC_PROVIDER)) imported = true
        for (const d of dynamicImports(src.masked)) {
          if (d.from !== FABRIC_PROVIDER) continue
          const line = lineOf(src, d.index)
          lazy.push({
            file: src.path,
            line,
            label: `${src.path}:${line}`,
            ...say((w) =>
              w.t('access/fabric-provider-dynamic-import.hit', {
                file: code(src.path),
                dynamicImport: code('import()')
              })
            )
          })
        }
      }
      return imported ? [] : lazy
    }
  },
  {
    id: 'access/mock-auth-credentials',
    run: (ctx) => {
      const hits: QuickHit[] = []
      for (const src of ctx.sources((p) => isUnder(p, ctx.layout.frontendSrc) && CODE_FILE.test(p))) {
        if (!/\bclass\s+MockAuthService\b/.test(src.masked)) continue
        const cred = /\b(\w*PASSWORD\w*|password)\s*[:=]\s*(['"`])([^'"`\n]{4,})\2/i.exec(src.masked)
        if (!cred) continue
        const wired = ctx.frontend.some((o) => o.path !== src.path && /\bMockAuthService\b/.test(o.masked))
        if (!wired) continue
        const line = lineOf(src, cred.index)
        hits.push({
          file: src.path,
          line,
          label: src.path,
          ...say((w) => w.t('access/mock-auth-credentials.hit', { file: code(src.path) }))
        })
      }
      return hits
    }
  },
  {
    id: 'access/entra-exchange-not-enabled',
    run: (ctx) => {
      const fabric = ctx.service('auth')?.fabric as { externalEntraExchange?: unknown } | undefined
      if (fabric?.externalEntraExchange === true) return []
      return regexHits(
        ctx.sources(
          (p) => (isUnder(p, ctx.layout.frontendSrc) || p.startsWith('scripts/')) && CODE_FILE.test(p)
        ),
        /\b(signInWithEntraToken|fetchRayfinLocalSessionToken)\s*\(/,
        (src, m) =>
          say((w) =>
            w.t('access/entra-exchange-not-enabled.hit', {
              file: code(src.path),
              call: code(`${m[1]}()`),
              setting: code('services.auth.fabric.externalEntraExchange: true')
            })
          )
      )
    }
  },
  {
    id: 'access/static-claims',
    run: (ctx) => {
      const { yml } = ctx
      const auth = ctx.service('auth')
      if (!yml || !auth) return []
      const textOnly = onRayfin(ctx, [2, 2, 0])
      const hits: QuickHit[] = []
      const claims = auth.customClaims
      for (const [name, value] of Object.entries(claims && typeof claims === 'object' ? claims : {})) {
        const problem = RESERVED_CLAIMS.has(name.toLowerCase())
          ? 'reserved'
          : tokenValueProblem(value, textOnly)
        if (!problem) continue
        const setting = `services.auth.customClaims.${name}`
        hits.push({
          file: yml.path,
          line: yamlKeyLine(yml.text, ['services', 'auth', 'customClaims', name]),
          label: setting,
          ...say((w) =>
            w.t(`access/static-claims.${problem}`, {
              setting: code(setting),
              value: valueCode(value),
              claim: code(name.toLowerCase())
            })
          )
        })
      }
      const scopes = Array.isArray(auth.scopes) ? auth.scopes : []
      scopes.forEach((scope, i) => {
        const problem = tokenValueProblem(scope, textOnly)
        if (!problem || scope === '') return
        const setting = `services.auth.scopes[${i}]`
        hits.push({
          file: yml.path,
          line: yamlKeyLine(yml.text, ['services', 'auth', 'scopes']),
          label: setting,
          ...say((w) =>
            w.t(`access/static-claims.${problem}`, {
              setting: code(setting),
              value: valueCode(scope)
            })
          )
        })
      })
      return hits
    }
  },
  {
    id: 'access/external-client-ids',
    run: (ctx) => {
      const { yml } = ctx
      const fabric = ctx.service('auth')?.fabric as { allowedExternalClientIds?: unknown } | undefined
      const ids = fabric?.allowedExternalClientIds ?? []
      if (!yml) return []
      const setting = code(CLIENT_IDS)
      const keyLine = yamlKeyLine(yml.text, CLIENT_IDS.split('.'))
      if (!Array.isArray(ids)) {
        return [
          {
            file: yml.path,
            line: keyLine,
            label: CLIENT_IDS,
            ...say((w) => w.t('access/external-client-ids.notList', { setting }))
          }
        ]
      }
      const hits: QuickHit[] = []
      const seen = new Set<string>()
      for (const entry of ids) {
        const id = String(entry)
        if (id.includes('${')) continue
        const valid = GUID.test(id)
        if (valid && !seen.has(id.toLowerCase())) {
          seen.add(id.toLowerCase())
          continue
        }
        hits.push({
          file: yml.path,
          line: lineContaining(yml.text, id) ?? keyLine,
          label: id,
          ...say((w) =>
            w.t(`access/external-client-ids.${valid ? 'duplicate' : 'notClientId'}`, {
              setting,
              id: code(id)
            })
          )
        })
      }
      return hits
    }
  }
]
