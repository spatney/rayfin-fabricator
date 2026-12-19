import { useEffect, useState } from 'react'
import { ids, type AppArchitecture } from '../../model/architecture'
import { readProjectText } from '../../model/functionSources'
import { maskComments, skipBalanced } from '../../model/parseSchema'
import type { PreviewTrace } from '../../pick/useTouchUp'
import type { Connection } from './paths'

/** Only match names the project defines. The page cannot supply a file to open. */
export function traceNodes(
  arch: AppArchitecture,
  connections: Connection[],
  references: string[]
): string[] {
  const refs = new Set(references)
  const nodes: string[] = []
  for (const s of arch.services) {
    if (refs.has(s.kind)) nodes.push(s.id)
  }
  for (const fn of arch.functions?.functions ?? []) {
    if (refs.has(`function:${fn.name}`)) nodes.push(ids.fn(fn))
  }
  for (const c of connections) {
    if (
      c.source.connectors.some((x) => refs.has(`connector:${x.name}`)) ||
      c.source.modelAliases.some((x) => refs.has(`model:${x}`))
    )
      nodes.push(c.id)
  }
  return nodes
}

/** A nearby SDK call or a same-file event handler is a hint, not a runtime trace. */
export function previewReferences(text: string, line: number): string[] {
  const source = maskComments(text)
  const snippet = source
    .split('\n')
    .slice(Math.max(0, line - 5), line + 4)
    .join('\n')
  const handlers = new Set(
    [...snippet.matchAll(/\bon[A-Z]\w*\s*=\s*\{\s*([a-zA-Z_$][\w$]*)\s*\}/g)].map((m) => m[1])
  )
  let code = snippet
  if (handlers.size) {
    for (const m of source.matchAll(
      /\b(?:function\s+|(?:let|const)\s+)([\w$]+)\s*(?:=\s*(?:async\s*)?)?\([^)\n]*\)\s*(?:=>\s*)?/g
    )) {
      if (!handlers.has(m[1])) continue
      const at = m.index + m[0].length
      code +=
        '\n' + source.slice(at, source[at] === '{' ? skipBalanced(source, at, '{', '}') : at + 250)
    }
  }
  const refs: string[] = []
  for (const m of code.matchAll(
    /\b(functions|connectors|semanticModels)\s*(?:\??\.\s*([\w$]+)|\[\s*['"]([\w-]+)['"]\s*\])/g
  )) {
    const kind = m[1] === 'functions' ? 'function' : m[1] === 'connectors' ? 'connector' : 'model'
    refs.push(`${kind}:${m[2] ?? m[3]}`)
  }
  if (/\.\s*data\s*(?:\?*\.|\[)/.test(code)) refs.push('database')
  if (/\.\s*storage\b/.test(code)) refs.push('storage')
  return refs
}

export function usePreviewReferences(
  trace: PreviewTrace | null,
  arch: AppArchitecture
): string[] | null {
  const [references, setReferences] = useState<string[] | null>(null)
  useEffect(() => {
    if (!trace) return
    let alive = true
    setReferences(null)
    const files = new Map<string, Promise<string | null>>()
    void Promise.all(
      trace.selections.map(async ({ file, line }) => {
        if (!file || !line || !/\.[cm]?[jt]sx?$/.test(file)) return []
        const read = files.get(file) ?? readProjectText(trace.projectId, file)
        files.set(file, read)
        const source = await read
        return source ? previewReferences(source, line) : []
      })
    ).then((matches) => {
      if (alive) setReferences(matches.flat())
    })
    return () => {
      alive = false
    }
  }, [trace, arch])
  return trace ? references : null
}
