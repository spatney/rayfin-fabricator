import { useEffect, useRef, useState, type JSX } from 'react'
import { translator, useTranslation } from '../../i18n'
import { Codicon } from '../icons'
import { awaitedInput } from './awaiting'
import { isHiddenTool, phaseLabel } from './toolPresentation'
import type { UIChatMessage } from './types'

const AWAITED = {
  decision: 'agentStatus.waitingDecision',
  answer: 'agentStatus.waitingAnswer',
  approval: 'agentStatus.waitingApproval'
} as const

/** What the turn is doing right now, in a few plain words. */
export function livePhase(m: UIChatMessage): string {
  const t = translator('chat')
  if (m.stopped) return t('agentStatus.stopping')
  // Subagents still working, such as an explore agent, by name.
  const agents = m.tools.flatMap((tool) =>
    tool.agent?.state === 'running' ? [tool.agent.name] : []
  )
  const running = m.tools.find((tool) => tool.state === 'running' && !isHiddenTool(tool.name))
  if (running) {
    if (agents.length === 1 && running.name.toLowerCase() === 'read_agent') {
      return t('agentStatus.waitingFor', { agent: agents[0] })
    }
    return phaseLabel(running.name, running.server)
  }
  if (agents.length > 0)
    return t('agentStatus.agentsWorking', { count: agents.length, agents: agents.join(', ') })
  const last = m.segments?.[m.segments.length - 1]
  if (last?.kind === 'reasoning') return t('agentStatus.thinking')
  if (last?.kind === 'text' && last.text.trim()) return t('agentStatus.writing')
  if (m.tools.length > 0) return t('agentStatus.working')
  return t('agentStatus.thinking')
}

/**
 * Live status line at the bottom of an assistant turn while it streams: a small
 * orb, what's happening now, and a ticking timer. When the turn is waiting on
 * the user (a plan decision, a question, or a supporting items card to approve)
 * it switches to a calm "waiting" state with no timer or work motion, so it
 * never looks like it's still working.
 */
export function AgentStatus({
  message,
  notice,
  startedAt
}: {
  message: UIChatMessage
  notice?: string
  startedAt?: number
}): JSX.Element {
  const { t } = useTranslation('chat')
  // Anchor the timer to the turn's real start time (persisted on the message),
  // not this component's mount time — otherwise remounting (e.g. switching away
  // from and back to the chat tab) would reset the elapsed counter to 0.
  const startRef = useRef(startedAt ?? Date.now())
  const [elapsed, setElapsed] = useState(() =>
    Math.max(0, Math.floor((Date.now() - startRef.current) / 1000))
  )
  useEffect(() => {
    if (startedAt != null) startRef.current = startedAt
    const tick = (): void =>
      setElapsed(Math.max(0, Math.floor((Date.now() - startRef.current) / 1000)))
    tick()
    const id = window.setInterval(tick, 1000)
    return () => window.clearInterval(id)
  }, [startedAt])

  const awaited = awaitedInput(message)
  if (awaited) {
    return (
      <div className="agent-status agent-status--await" role="status" aria-live="polite">
        <span className="agent-status-await-dot" aria-hidden="true" />
        <span className="agent-status-await-label">{t(AWAITED[awaited])}</span>
      </div>
    )
  }

  const mm = Math.floor(elapsed / 60)
  const ss = String(elapsed % 60).padStart(2, '0')
  const retrying = message.stopped ? undefined : notice

  return (
    <div className={`agent-status${retrying ? ' agent-status--notice' : ''}`}>
      <span className="agent-status-orb" aria-hidden="true">
        <span className="agent-status-orb-core" />
      </span>
      <span className="agent-status-label" role="status" aria-live="polite">
        {retrying ? (
          <>
            <Codicon name="refresh" /> {retrying}
          </>
        ) : (
          `${livePhase(message)}…`
        )}
      </span>
      <span className="agent-status-time" aria-hidden="true">
        {mm}:{ss}
      </span>
    </div>
  )
}
