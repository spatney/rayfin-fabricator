import catalogJson from './rules.json'
import type {
  AdvisorCatalog,
  AdvisorCategoryDef,
  AdvisorCategoryId,
  AdvisorCondition,
  AdvisorRuleDef,
  AdvisorSeverity
} from './types'

/** The shared rule catalog (also compiled into the Rust backend). */
export const CATALOG = catalogJson as unknown as AdvisorCatalog

export const RULES: readonly AdvisorRuleDef[] = CATALOG.rules
export const QUICK_RULES: readonly AdvisorRuleDef[] = RULES.filter((r) => r.engine === 'quick')
export const AI_RULES: readonly AdvisorRuleDef[] = RULES.filter((r) => r.engine === 'ai')
export const CATEGORIES: readonly AdvisorCategoryDef[] = CATALOG.categories

const RULE_INDEX = new Map(RULES.map((r) => [r.id, r]))
const CATEGORY_INDEX = new Map(CATEGORIES.map((c) => [c.id, c]))

export function ruleById(id: string): AdvisorRuleDef | undefined {
  return RULE_INDEX.get(id)
}

export function categoryById(id: string): AdvisorCategoryDef | undefined {
  return CATEGORY_INDEX.get(id as AdvisorCategoryId)
}

/** A version's core numbers (`2.1.0` of `2.1.0-alpha.3`). */
function versionCore(text: string): [number, number, number] | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

/**
 * Whether `version` is in `range`: comparators such as `>=2.0.0-0 <2.1.0`, all
 * of which must hold. Versions compare by their core, so a release's
 * prereleases count as that release.
 */
export function inRayfinRange(range: string, version: string): boolean {
  const v = versionCore(version)
  if (!v) return true
  return range
    .trim()
    .split(/\s+/)
    .every((token) => {
      const m = /^(>=|<=|>|<|=)?v?(\d+\.\d+\.\d+)/.exec(token)
      if (!m) return true
      const bound = versionCore(m[2]) as [number, number, number]
      const c = v[0] - bound[0] || v[1] - bound[1] || v[2] - bound[2]
      switch (m[1]) {
        case '>=':
          return c >= 0
        case '>':
          return c > 0
        case '<':
          return c < 0
        case '<=':
          return c <= 0
        default:
          return c === 0
      }
    })
}

/**
 * A rule applies when it has no conditions or any of them holds, and the app's
 * Rayfin release (`rayfin`; unknown counts as the rules' baseline) is in its range.
 */
export function ruleApplies(
  rule: AdvisorRuleDef,
  conditions: ReadonlySet<AdvisorCondition>,
  rayfin?: string | null
): boolean {
  if (rule.appliesWhen?.length && !rule.appliesWhen.some((c) => conditions.has(c))) return false
  return !rule.rayfin || inRayfinRange(rule.rayfin, rayfin || CATALOG.rayfinBaseline)
}

/** Categories used by reviews saved before the rule catalog existed. */
const LEGACY_CATEGORIES: Record<string, AdvisorCategoryId> = {
  auth: 'access',
  policy: 'policy',
  version: 'platform',
  'data-modeling': 'data-model',
  performance: 'performance',
  accessibility: 'accessibility'
}

/** Map any category key (current or legacy) to a catalog category, if possible. */
export function normalizeCategory(key: string): AdvisorCategoryId | undefined {
  if (CATEGORY_INDEX.has(key as AdvisorCategoryId)) return key as AdvisorCategoryId
  return LEGACY_CATEGORIES[key]
}

/** Normalize model- or legacy-supplied severities (`med`, `critical`, …). */
export function normalizeSeverity(value: string | undefined): AdvisorSeverity {
  const s = (value ?? '').trim().toLowerCase()
  if (s === 'high' || s === 'critical') return 'high'
  if (s === 'low') return 'low'
  if (s === 'note' || s === 'info' || s === 'informational') return 'note'
  return 'medium'
}

const SEVERITY_ORDER: Record<AdvisorSeverity, number> = { high: 0, medium: 1, low: 2, note: 3 }

export function severityRank(value: string | undefined): number {
  return SEVERITY_ORDER[normalizeSeverity(value)]
}

export function severityLabel(value: string | undefined): string {
  switch (normalizeSeverity(value)) {
    case 'high':
      return 'High'
    case 'low':
      return 'Low'
    case 'note':
      return 'Note'
    default:
      return 'Medium'
  }
}
