/**
 * Blueprint's details for what's behind the app's sources: a supporting item (a
 * semantic model, a lakehouse or a notebook), a system its data starts in, or the
 * data going from one to another. What the files and Fabric already say; anything
 * that changes an item stays in the Supporting items view and the chat.
 */
import type { JSX, ReactNode } from 'react'
import type { SupportingFabricState } from '@shared/ipc'
import { formatList, useTranslation } from '../../i18n'
import type { AppArchitecture } from '../../model/architecture'
import {
  bothWays,
  flowThrough,
  isFeed,
  isPlanned,
  STAGE,
  unique,
  type Feed,
  type FlowNode,
  type Lineage
} from '../../model/lineage'
import { ago, fullDate } from '../gallery/model'
import { Codicon } from '../icons'
import {
  cellsLine,
  countsLine,
  definitionFile,
  itemStatus,
  lastRun,
  lastWritten,
  notebookSourceText,
  problemText,
  refreshState,
  runState,
  stateTitle,
  storageLine,
  tableLine,
  tablesText,
  type ItemState
} from '../supporting/text'
import type { SupportingStates } from './fabricInfo'
import { feedText, flowIcon, flowState, flowType, tableNames } from './FlowZone'
import { Facts, Issues, openUrl, Panel, Section } from './InspectorParts'
import { feedTitle } from './paths'
import '../supporting/supporting.css'

interface Props {
  arch: AppArchitecture
  states: SupportingStates | null
  onSelect: (id: string) => void
  onOpenFile: (path: string, line?: number) => void
  onOpenSupporting?: () => void
}

const stateOf = (
  states: SupportingStates | null,
  node?: FlowNode
): SupportingFabricState | undefined => (node?.item?.key ? states?.get(node.item.key) : undefined)

function Glyph({ node }: { node: FlowNode }): JSX.Element {
  return (
    <span className="bp-insp-glyph" aria-hidden="true">
      <Codicon name={flowIcon(node)} />
    </span>
  )
}

/** A dot and a few words. */
function State({ state }: { state: ItemState }): JSX.Element {
  return (
    <span className="bp-insp-state" title={stateTitle(state)}>
      <span className={`sup-dot sup-dot--${state.tone}`} aria-hidden="true" />
      {state.text}
    </span>
  )
}

/* ------------------------------- lists ------------------------------- */

function NodeRow({
  node,
  sub,
  onSelect
}: {
  node: FlowNode
  sub: string
  onSelect: Props['onSelect']
}): JSX.Element {
  return (
    <li>
      <button type="button" className="bp-list-row" onClick={() => onSelect(node.id)}>
        <span className="bp-tile bp-tile--sm" aria-hidden="true">
          <Codicon name={flowIcon(node)} />
        </span>
        <span className="bp-list-text">
          <strong>{node.name}</strong>
          <span>{sub}</span>
        </span>
        <Codicon name="chevron-right" className="bp-list-go" />
      </button>
    </li>
  )
}

/** Everything a node's data comes from and everything it goes to, each from the nearest on. */
export function FlowSources({
  arch,
  id,
  states,
  onSelect
}: Pick<Props, 'arch' | 'states' | 'onSelect'> & { id: string }): JSX.Element | null {
  const { t } = useTranslation('blueprint')
  const flow = arch.lineage
  if (!flow) return null
  const { up, down } = flowThrough(flow, id)
  const list = (ids: ReadonlySet<string>): FlowNode[] =>
    [...ids].flatMap((other) => (other === id ? [] : flow.nodes.filter((n) => n.id === other)))
  const sub = (node: FlowNode): string => {
    if (node.origin)
      return [...node.origin.addresses, ...node.origin.parts].join(', ') || flowType(node)
    return [flowType(node), flowState(node, stateOf(states, node))?.text]
      .filter(Boolean)
      .join(' · ')
  }
  const section = (title: string, nodes: FlowNode[]): ReactNode =>
    nodes.length > 0 && (
      <Section title={title}>
        <ul className="bp-list">
          {nodes.map((node) => (
            <NodeRow key={node.id} node={node} sub={sub(node)} onSelect={onSelect} />
          ))}
        </ul>
      </Section>
    )
  return (
    <>
      {section(t('flow.from'), list(up))}
      {section(t('flow.to'), list(down))}
    </>
  )
}

/** Every line behind the app's sources, for the app's own list of what goes where. */
export function FeedList({
  flow,
  onSelect
}: {
  flow: Lineage
  onSelect: Props['onSelect']
}): JSX.Element {
  const near = (feed: Feed): number =>
    Math.min(
      ...flow.nodes.filter((n) => n.id === feed.from || n.id === feed.to).map((n) => STAGE[n.kind])
    )
  return (
    <ul className="bp-list">
      {[...flow.feeds]
        .sort((a, b) => near(a) - near(b))
        .map((feed) => (
          <li key={feed.id}>
            <button type="button" className="bp-list-row" onClick={() => onSelect(feed.id)}>
              <span className="bp-dot bp-dot--data" />
              <span className="bp-list-text">
                <strong>{feedTitle(flow, feed)}</strong>
                <span>{feedText(flow, feed)}</span>
              </span>
              <Codicon name="chevron-right" className="bp-list-go" />
            </button>
          </li>
        ))}
    </ul>
  )
}

/** A lakehouse's tables: the file each was loaded from or the notebook that wrote it, and when. */
function Tables({
  flow,
  node,
  states
}: { flow: Lineage; node: FlowNode } & Pick<Props, 'states'>): JSX.Element | null {
  const { t } = useTranslation('supporting')
  const names = tableNames(node, stateOf(states, node))
  if (!names.length) return null
  const items = flow.nodes.flatMap((n) => n.item ?? [])
  const about = (name: string): { text: string; at?: string } => {
    const same = (other: { name: string }): boolean =>
      other.name.toLowerCase() === name.toLowerCase()
    const written = node.item?.written?.find(same)
    if (written) {
      const at = lastWritten(written, items, states)
      return { text: t('view.writtenBy', { notebook: written.notebook, when: ago(at) ?? '' }), at }
    }
    const loaded = node.item?.tables?.find(same)
    if (!loaded) return { text: t('view.status.applied') }
    const state = loaded.changed
      ? t('view.table.changed')
      : loaded.loadedAt
        ? t('view.table.loaded', { when: ago(loaded.loadedAt) ?? '' })
        : t('view.table.notLoaded')
    return { text: `${tableLine(loaded)} · ${state}`, at: loaded.loadedAt }
  }
  return (
    <Section title={t('view.tables')}>
      <ul className="bp-list">
        {names.map((name) => {
          const { text, at } = about(name)
          return (
            <li key={name} className="bp-list-row bp-list-row--static">
              <Codicon name="table" />
              <span className="bp-list-text">
                <strong className="bp-mono">{name}</strong>
                <span title={fullDate(at)}>{text}</span>
              </span>
            </li>
          )
        })}
      </ul>
    </Section>
  )
}

/* ------------------------------- a supporting item ------------------------------- */

/** What a supporting item is to the app, how it stands in Fabric, and what it holds or does. */
export function SupportingNote({
  node,
  states,
  onOpenFile,
  onOpenSupporting
}: Pick<Props, 'states' | 'onOpenFile' | 'onOpenSupporting'> & {
  node: FlowNode
}): JSX.Element | null {
  const { t } = useTranslation('blueprint')
  const { item } = node
  if (!item) return null
  const fabric = stateOf(states, node)
  const status = itemStatus(item, fabric)
  const refresh = refreshState(fabric)
  const run = runState(fabric, node.ranAt)
  const { summary, notebook } = item
  const model = item.type === 'SemanticModel'
  const list = (names?: string[]): string | undefined =>
    names?.length ? formatList(names) : undefined
  // What it reads shows as where its data comes from; this is what it gets in with.
  const signsIn = notebook?.sources
    ?.filter((s) => ['secret', 'connection', 'token'].includes(s.kind))
    .map(notebookSourceText)
  return (
    <Section title={t('inspector.supporting.title')}>
      <p className="bp-insp-note">
        {t(isPlanned(item) ? 'inspector.supporting.planned' : 'inspector.supporting.lead', {
          folder: `supporting-items/${item.folder}`
        })}
      </p>
      <Facts
        rows={[
          [t('flow.facts.status'), status.text && <State state={status} />],
          [t('flow.facts.refresh'), model && refresh && <State state={refresh} />],
          [t('flow.facts.run'), notebook && run && <State state={run} />],
          [t('flow.facts.data'), model && summary && storageLine(summary)],
          [t('flow.facts.holds'), model && summary && summary.tables > 0 && countsLine(summary)],
          [t('flow.facts.runsOn'), notebook?.lakehouse],
          [t('flow.facts.code'), notebook && cellsLine(notebook)],
          [t('flow.facts.reads'), list(notebook?.reads)],
          [
            t('flow.facts.writes'),
            tablesText(
              unique([...(notebook?.writes ?? []), ...(node.left ?? [])]),
              notebook?.writesMore && !node.left?.length
            )
          ],
          [t('flow.facts.deletes'), tablesText(notebook?.deletes, notebook?.deletesMore)],
          [t('flow.facts.parameters'), list(notebook?.parameters)],
          [t('flow.facts.installs'), list(notebook?.installs)],
          [t('flow.facts.signsIn'), list(signsIn)]
        ]}
      />
      <Issues
        issues={(item.problems ?? [])
          .slice(0, 5)
          .map((p) => ({ tone: 'danger', text: problemText(p) }))}
      />
      <div className="bp-insp-links">
        {item.status !== 'removed' && (
          <button
            type="button"
            className="btn btn--sm btn--ghost"
            onClick={() => onOpenFile(definitionFile(item))}
          >
            <Codicon name="go-to-file" />{' '}
            {item.type === 'Notebook'
              ? t('inspector.functions.openCode')
              : t('inspector.supporting.openDefinition')}
          </button>
        )}
        {onOpenSupporting && (
          <button type="button" className="btn btn--sm btn--ghost" onClick={onOpenSupporting}>
            <Codicon name="layers" /> {t('tab.supportingItems')}
          </button>
        )}
      </div>
    </Section>
  )
}

/** A supporting item the app doesn't connect to itself, or a system its data starts in. */
export function FlowDetails({
  arch,
  node,
  states,
  onClose,
  onSelect,
  onOpenFile,
  onOpenSupporting
}: Props & { node: FlowNode; onClose: () => void }): JSX.Element {
  const { t } = useTranslation('blueprint')
  const { t: ts } = useTranslation('supporting')
  const { item, origin } = node
  const fabric = stateOf(states, node)
  const url = fabric?.exists === false ? undefined : item?.url
  return (
    <Panel
      kicker={flowType(node)}
      title={node.name}
      glyph={<Glyph node={node} />}
      onClose={onClose}
      actions={
        (url || fabric?.runUrl) && (
          <>
            {fabric?.runUrl && (
              <button
                type="button"
                className="btn btn--sm btn--ghost"
                onClick={() => openUrl(fabric.runUrl!)}
              >
                <Codicon name="output" /> {ts('view.actions.openRun')}
              </button>
            )}
            {url && (
              <button type="button" className="btn btn--sm btn--ghost" onClick={() => openUrl(url)}>
                <Codicon name="link-external" /> {t('view.openInFabric')}
              </button>
            )}
          </>
        )
      }
    >
      {origin && (
        <>
          <p className="bp-insp-lead">
            {t(origin.kind === 'files' ? 'flow.filesLead' : 'flow.originLead')}
          </p>
          <Facts
            rows={[
              [t('inspector.facts.type'), flowType(node)],
              [
                origin.kind === 'lakehouse'
                  ? t('inspector.facts.workspace')
                  : t('inspector.facts.addresses', { count: origin.addresses.length }),
                origin.addresses.length > 0 && (
                  <span className="bp-hosts">
                    {origin.addresses.map((address) => (
                      <code key={address}>{address}</code>
                    ))}
                  </span>
                )
              ],
              [
                t(origin.kind === 'files' ? 'flow.facts.files' : 'flow.facts.databases'),
                origin.parts.length > 0 && formatList(origin.parts)
              ]
            ]}
          />
        </>
      )}
      <SupportingNote
        node={node}
        states={states}
        onOpenFile={onOpenFile}
        onOpenSupporting={onOpenSupporting}
      />
      {arch.lineage && node.kind === 'lakehouse' && (
        <Tables flow={arch.lineage} node={node} states={states} />
      )}
      <FlowSources arch={arch} id={node.id} states={states} onSelect={onSelect} />
    </Panel>
  )
}

/* ------------------------------- a line ------------------------------- */

/** When data last went through, as far as the files or Fabric say. */
function feedWhen(flow: Lineage, feed: Feed, states: SupportingStates | null): string | undefined {
  const find = (id: string): FlowNode | undefined => flow.nodes.find((n) => n.id === id)
  const [from, to] = [find(feed.from), find(feed.to)]
  switch (feed.how) {
    case 'writes':
    case 'readsAndWrites':
      return lastRun(stateOf(states, from), from?.ranAt)
    case 'reads':
    case 'code':
      return lastRun(stateOf(states, to), to?.ranAt)
    case 'files':
      return (
        to?.item?.tables
          ?.map((table) => table.loadedAt ?? '')
          .sort()
          .pop() || undefined
      )
    case 'import':
    case 'mixed': {
      const fabric = stateOf(states, to)
      return fabric?.refresh === 'succeeded' ? fabric.refreshedAt : undefined
    }
    default:
      return undefined
  }
}

/** The data going from one to another: how, which tables, and when it last did. */
export function FeedDetails({
  arch,
  feed,
  states,
  onClose,
  onSelect
}: Pick<Props, 'arch' | 'states' | 'onSelect'> & {
  feed: Feed
  onClose: () => void
}): JSX.Element | null {
  const { t } = useTranslation('blueprint')
  const flow = arch.lineage
  if (!flow || !isFeed(feed.id)) return null
  const end = (title: string, id: string): ReactNode => (
    <Section title={title}>
      <ul className="bp-list">
        {flow.nodes
          .filter((n) => n.id === id)
          .map((node) => (
            <NodeRow key={node.id} node={node} sub={flowType(node)} onSelect={onSelect} />
          ))}
      </ul>
    </Section>
  )
  const when = feedWhen(flow, feed, states)
  return (
    <Panel
      kicker={t('path.flow')}
      title={feedTitle(flow, feed)}
      glyph={
        <span className="bp-insp-glyph bp-insp-glyph--data" aria-hidden="true">
          <Codicon
            name={
              bothWays(feed) ? 'arrow-swap' : feed.how === 'reads' ? 'arrow-right' : 'arrow-left'
            }
          />
        </span>
      }
      onClose={onClose}
    >
      <p className="bp-insp-lead">{t(`flow.about.${feed.how}`)}</p>
      {feed.planned && <Issues issues={[{ tone: 'info', text: t('flow.planned') }]} />}
      <Facts
        rows={[
          [t('flow.facts.how'), feedText(flow, feed)],
          [t('flow.facts.reads'), feed.reads && formatList(feed.reads)],
          [
            t(feed.reads ? 'flow.facts.writes' : 'flow.facts.tables'),
            tablesText(feed.tables, feed.more)
          ],
          [t('flow.facts.when'), when && <span title={fullDate(when)}>{ago(when)}</span>]
        ]}
      />
      {end(t('flow.feedFrom'), feed.from)}
      {end(t('flow.feedTo'), feed.to)}
    </Panel>
  )
}
