import type { JSX } from 'react'
import type { SupportingNotebook } from '@shared/ipc'
import { formatList, useTranslation } from '../../i18n'
import { Codicon } from '../icons'
import { notebookLine, notebookSourceIcon, notebookSourceText, tablesText } from './text'

/**
 * A supporting notebook at a glance: the lakehouse it runs on, its cells, the tables
 * it reads, writes and deletes, the values a run can set and the packages it installs,
 * then what it reaches outside the app, which the user should see before it's
 * created or run. Shared by the review card and Blueprint. `compact` keeps to
 * where it runs, for a run that's under way or over: its approval showed the rest.
 * Without `listParameters`, the values a run can set are left to the card, which
 * shows the ones this run sets.
 */
export function NotebookFacts({
  notebook,
  compact = false,
  listParameters = true
}: {
  notebook: SupportingNotebook
  compact?: boolean
  listParameters?: boolean
}): JSX.Element {
  const { t } = useTranslation('supporting')
  if (compact) {
    return (
      <div className="sup-meta">
        <span>{notebookLine(notebook)}</span>
      </div>
    )
  }
  const reads = notebook.reads ?? []
  const writes = tablesText(notebook.writes, notebook.writesMore)
  const deletes = tablesText(notebook.deletes, notebook.deletesMore)
  const parameters = listParameters ? (notebook.parameters ?? []) : []
  const installs = notebook.installs ?? []
  const sources = notebook.sources ?? []
  return (
    <>
      <div className="sup-meta">
        <span>{notebookLine(notebook)}</span>
        {reads.length > 0 && <span>{t('notebook.reads', { tables: formatList(reads) })}</span>}
        {writes && <span>{t('notebook.writes', { tables: writes })}</span>}
        {deletes && <span>{t('notebook.deletes', { tables: deletes })}</span>}
        {parameters.length > 0 && (
          <span>{t('notebook.parameters', { names: formatList(parameters) })}</span>
        )}
        {installs.length > 0 && (
          <span>{t('notebook.installs', { packages: formatList(installs) })}</span>
        )}
      </div>
      {sources.length > 0 && (
        <div className="sup-reach">
          <span className="sup-reach-label">{t('notebook.reaches')}</span>
          <ul className="sup-checks" aria-label={t('notebook.reaches')}>
            {sources.map((source, i) => (
              <li key={i} className="sup-check">
                <Codicon name={notebookSourceIcon(source.kind)} className="sup-reach-ico" />
                {notebookSourceText(source)}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  )
}
