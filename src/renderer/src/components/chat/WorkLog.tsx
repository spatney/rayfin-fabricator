import { memo, useMemo, useState, type JSX } from 'react'
import { useTranslation } from '../../i18n'
import Markdown from '../Markdown'
import { ChevronRightIcon, Codicon } from '../icons'
import { AgentRow } from './AgentRow'
import { formatTurnDuration } from './format'
import { CheckIcon, ToolKindIcon } from './icons'
import { StepRow } from './StepRow'
import { ThinkingRow } from './ThinkingRow'
import { summarizeKinds } from './toolPresentation'
import { workDuration, type TurnBlock, type WorkItem } from './turnLayout'

type WorkBlock = Extract<TurnBlock, { kind: 'work' }>

/** While live, only the newest items stay on screen; earlier ones are one click away. */
const LIVE_WINDOW = 6

/**
 * An agent's steps (and the narration between them) folded into one block.
 * Live it stays open and follows the newest steps; once the turn finishes it
 * collapses to a one-line "Worked for 2m 14s · 23 steps" summary. The user's
 * own open/close choice wins over both.
 */
export const WorkLog = memo(function WorkLog({
  block,
  projectPath,
  turnElapsedMs,
  stopped = false,
  soleBlock,
  onOpenFile
}: {
  block: WorkBlock
  projectPath: string
  turnElapsedMs?: number
  /** The user stopped the turn, so its work isn't marked as done. */
  stopped?: boolean
  soleBlock: boolean
  onOpenFile?: (path: string) => void
}): JSX.Element {
  const { t, i18n } = useTranslation('chat')
  const { items, steps, live } = block
  const [choice, setChoice] = useState<boolean | null>(null)
  const [showAll, setShowAll] = useState(false)
  const open = choice ?? live
  // The summary is in the language shown, so a switch summarizes again.
  const kinds = useMemo(() => summarizeKinds(steps), [steps, i18n.language])
  const duration = live ? undefined : workDuration(steps, turnElapsedMs, soleBlock)

  const windowStart = live && !showAll ? Math.max(0, items.length - LIVE_WINDOW) : 0
  // A subagent still working stays in view however far the log has moved on.
  const working = (item: WorkItem): boolean =>
    item.kind === 'tool' && item.tool.agent?.state === 'running'
  const earlier = items.slice(0, windowStart)
  const hidden = earlier.filter((item) => !working(item))
  const shown = windowStart ? [...earlier.filter(working), ...items.slice(windowStart)] : items
  const hiddenSteps = hidden.filter((i) => i.kind === 'tool').length

  const stepCount = t('steps.count', { count: steps.length })
  const title = live
    ? t('workLog.working')
    : duration != null
      ? t('workLog.workedFor', { duration: formatTurnDuration(duration) })
      : t('workLog.worked')
  const summary = [title, stepCount, ...kinds.map((k) => k.label)].join(', ')

  return (
    <div className={`worklog${live ? ' worklog--live' : ''}${open ? ' is-open' : ''}`}>
      <button
        type="button"
        className="worklog-head"
        aria-expanded={open}
        aria-label={summary}
        title={open ? t('workLog.hideSteps') : t('workLog.showSteps')}
        onClick={() => setChoice(!open)}
      >
        <span className="worklog-icon" aria-hidden="true">
          {live ? (
            <span className="step-spin" />
          ) : stopped ? (
            <Codicon name="debug-stop" className="worklog-stopped" />
          ) : (
            <CheckIcon className="worklog-check" />
          )}
        </span>
        <span className="worklog-title">{title}</span>
        <span className="worklog-count">{stepCount}</span>
        {kinds.length > 0 && (
          <span className="worklog-kinds" aria-hidden="true">
            {kinds.map((k) => (
              <span key={k.kind} className="worklog-kind" title={k.label}>
                <ToolKindIcon kind={k.kind} className="worklog-kind-ico" />
                {k.count}
              </span>
            ))}
          </span>
        )}
        <ChevronRightIcon className="worklog-caret" />
      </button>
      {open && (
        <div className="worklog-body">
          {hidden.length > 0 && (
            <button type="button" className="worklog-earlier" onClick={() => setShowAll(true)}>
              {hiddenSteps > 0
                ? t('steps.showEarlier', { count: hiddenSteps })
                : t('workLog.showEarlierNotes')}
            </button>
          )}
          {shown.map((item) =>
            item.kind === 'tool' ? (
              item.tool.agent || item.children?.length ? (
                <AgentRow
                  key={item.key}
                  tool={item.tool}
                  steps={item.children ?? []}
                  projectPath={projectPath}
                  onOpenFile={onOpenFile}
                />
              ) : (
                <StepRow
                  key={item.key}
                  tool={item.tool}
                  projectPath={projectPath}
                  onOpenFile={onOpenFile}
                />
              )
            ) : item.kind === 'reasoning' ? (
              <ThinkingRow key={item.key} seg={item.seg} live={item.live} />
            ) : (
              <div key={item.key} className="worklog-note">
                <Markdown>{item.text}</Markdown>
              </div>
            )
          )}
        </div>
      )}
    </div>
  )
})
