import type { FileNode } from '@shared/ipc'

/** Enough for any real functions folder; a runaway tree doesn't stall what reads it. */
const MAX_FUNCTION_FILES = 40

/** A project file's text, or null when it can't be read as text. */
export async function readProjectText(projectId: string, path: string): Promise<string | null> {
  try {
    const fc = await window.api.projects.files.read(projectId, path)
    if (fc.error || fc.binary || fc.tooLarge) return null
    return fc.content ?? null
  } catch {
    return null
  }
}

export async function readProjectTree(projectId: string): Promise<FileNode[]> {
  try {
    return await window.api.projects.files.tree(projectId)
  } catch {
    return []
  }
}

/** Every source file under the functions package's `src/`. */
export async function readFunctionSources(
  projectId: string,
  tree: FileNode[],
  functionsPath: string
): Promise<{ path: string; text: string }[]> {
  const prefix = `${functionsPath}/src/`
  const paths: string[] = []
  const walk = (nodes: FileNode[]): void => {
    for (const n of nodes) {
      if (n.ignored) continue
      if (n.type === 'dir') {
        // Only go down the way to the functions folder, and inside it.
        if (prefix.startsWith(`${n.path}/`) || n.path.startsWith(prefix)) walk(n.children ?? [])
      } else if (
        n.path.startsWith(prefix) &&
        /\.[cm]?[jt]s$/.test(n.path) &&
        !/\.d\.[cm]?ts$/.test(n.path)
      ) {
        paths.push(n.path)
      }
    }
  }
  walk(tree)
  const read = await Promise.all(
    paths
      .slice(0, MAX_FUNCTION_FILES)
      .map(async (path) => ({ path, text: await readProjectText(projectId, path) }))
  )
  return read.flatMap((r) => (r.text == null ? [] : [{ path: r.path, text: r.text }]))
}
