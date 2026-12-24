import { useCallback, useEffect, useRef, useState, type JSX } from 'react'
import type {
  PipelineCatalog,
  PipelineDraft,
  PipelineStep,
  PublishPipeline,
  PublishTarget,
  SavedPipeline
} from '@shared/pipelines'
import { formatList, translator, useTranslation } from '../../i18n'
import { Codicon } from '../icons'
import '../chat/chat.css'
import { Destinations } from './Editor'
import { describeStep, draftName, failure, invalidPlan, recordedApp, route, symbols } from './model'

interface Place {
  name: string
  workspace: string
  active?: boolean
}

interface Example {
  title: string
  icon: string
  request: string
  needs?: string
}

function examples(catalog: PipelineCatalog, apps: Place[], chosen: boolean): Example[] {
  const t = translator('pipelines')
  const first = apps.find((app) => app.active) ?? apps[0]
  const rest = apps.filter((app) => app !== first)
  const label = (app: Place): string =>
    apps.some((other) => other !== app && other.name === app.name) ? app.workspace : app.name
  const target = chosen && apps.length > 1 ? t('examples.chosen') : first && label(first)
  const script = ['check', 'test', 'lint', 'typecheck', 'build'].find((s) =>
    catalog.scripts.includes(s)
  )
  const workflow = catalog.workflows[0]
  const starters: Example[] = [
    {
      title: t(rest.length ? 'examples.stages' : 'examples.confirm'),
      icon: 'debug-pause',
      request: rest.length
        ? t('examples.pilot', {
            first: label(first),
            second: rest.length > 2 ? t('examples.others') : formatList(rest.map(label))
          })
        : t('examples.pause', { target }),
      needs: !first ? t('examples.needApp') : undefined
    },
    {
      title: t('examples.script'),
      icon: 'terminal',
      request: !script
        ? t('examples.chooseScript')
        : first
          ? t('examples.check', { script, target })
          : t('examples.checkOnly', { script }),
      needs: !catalog.scripts.length ? t('examples.needScript') : undefined
    }
  ]
  if (chosen) return starters
  if (catalog.providers)
    starters.push(
      {
        title: t('examples.review'),
        icon: 'git-pull-request',
        request: t('examples.approve'),
        needs: !catalog.repo ? t('errors.github') : undefined
      },
      {
        title: t('examples.github'),
        icon: 'github',
        request: t('examples.follow', { workflow }),
        needs: !workflow ? t('examples.needWorkflow') : undefined
      },
      { title: t('examples.azure'), icon: 'run-all', request: t('examples.start') }
    )
  if (rest.length)
    starters.push({ title: t('examples.batch'), icon: 'layers', request: t('examples.all') })
  return starters.sort((a, b) => Number(!!a.needs) - Number(!!b.needs))
}

function destination(app: Place): string {
  return app.name === app.workspace ? app.name : `${app.name} (${app.workspace})`
}

// Explain the actual resolved actions, not just the titles Copilot gave them. Use the
// same text for follow-ups so "move step 2" works without sending destination IDs.
function explain(step: PipelineStep, catalog: PipelineCatalog): string {
  const t = translator('pipelines')
  switch (step.kind) {
    case 'publish': {
      const apps = step.targets.map((target) => {
        const app = recordedApp(catalog, target) ?? target.firstPublish
        return app ? destination(app) : t('errors.target')
      })
      const description = t('explain.publish', { apps: formatList(apps) })
      return apps.length === 1
        ? description
        : `${description} ${t(step.finishStep ? 'explain.finish' : 'explain.stop')}`
    }
    case 'pause':
      return t('explain.pause', { message: step.message })
    case 'script':
      return t('explain.script', { script: step.script })
    case 'review':
      return [t('explain.review', { base: step.base }), step.check].filter(Boolean).join(' · ')
    case 'workflow':
      return describeStep(step, catalog)
  }
}

interface Turn {
  request: string
  result: PipelineDraft
  reply: string
}

interface CreateProps {
  projectId: string
  catalog: PipelineCatalog
  saved: SavedPipeline[]
  disabled: boolean
  onUse: (plan: PublishPipeline) => void
  /** Review a run of a plan that needs no more than its destinations. */
  onReview?: (plan: PublishPipeline) => void
  onOpen: (entry: SavedPipeline) => void
}

export function CreatePipeline({
  projectId,
  catalog,
  saved,
  disabled,
  onOpen,
  onReview,
  onUse
}: CreateProps): JSX.Element {
  const { t } = useTranslation('pipelines')
  const input = useRef<HTMLTextAreaElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const pending = useRef<string | null>(null)
  const [working, setWorking] = useState(false)
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  const [turns, setTurns] = useState<Turn[]>([])
  const [targets, setTargets] = useState<PublishTarget[]>([])
  const [expanded, setExpanded] = useState(false)
  const last = turns[turns.length - 1]?.result
  const plan = last?.kind === 'proposal' ? last.plan : undefined
  const issue = plan && invalidPlan(plan, catalog, saved)
  const isProtected = (target: PublishTarget): boolean => !!route(catalog, saved, target)
  const apps: Place[] = targets.length
    ? targets.flatMap((target) => {
        const place = recordedApp(catalog, target) ?? target.firstPublish
        return place && !isProtected(target) ? [place] : []
      })
    : catalog.targets.filter((a) => !isProtected(a))
  const stale = targets.length > 0 && apps.length !== targets.length
  function chosen(): PublishPipeline {
    const steps: PipelineStep[] = targets.length
      ? [{ kind: 'publish', name: t('kinds.publish'), targets, finishStep: true }]
      : []
    return { id: crypto.randomUUID(), name: draftName(steps, catalog), steps }
  }
  const choices = {
    target: apps.map(destination),
    script: catalog.scripts,
    workflow: catalog.workflows,
    mode: [t('dispatch'), t('follow')],
    text: []
  }

  const cancel = useCallback(() => {
    const id = pending.current
    if (!id) return
    pending.current = null
    void window.api.pipelines.cancelDraft(projectId, id).catch((reason) => {
      console.warn('Could not stop drafting a publish pipeline', reason)
    })
  }, [projectId])
  useEffect(() => cancel, [cancel])
  useEffect(() => {
    if (last?.kind === 'proposal') heading.current?.focus()
    else input.current?.focus()
  }, [last])

  function fill(value: string): void {
    setText(value)
    setError('')
    input.current?.focus()
  }
  async function send(): Promise<void> {
    const request = text.trim()
    if (!request || disabled || stale || pending.current) return
    const id = crypto.randomUUID()
    pending.current = id
    setWorking(true)
    setError('')
    try {
      const history = turns.map(({ request, reply }) => ({ request, reply }))
      const result = await window.api.pipelines.draft(projectId, id, {
        request,
        history,
        ...(targets.length ? { targets } : {})
      })
      if (pending.current !== id) return
      const reply =
        result.kind === 'question'
          ? result.question
          : [
              result.plan.name,
              result.summary,
              ...result.plan.steps.map((s, i) => `${i + 1}. ${s.name}: ${explain(s, catalog)}`)
            ].join('\n')
      setTurns([...turns, { request, result, reply }])
      setText('')
      setExpanded(false)
    } catch (reason) {
      if (pending.current === id) setError(failure(reason))
    } finally {
      if (pending.current === id) {
        pending.current = null
        setWorking(false)
      }
    }
  }

  const chips = (items: string[]): JSX.Element => (
    <div className="pipe-chips">
      {items.map((item, i) => (
        <button
          key={i}
          disabled={working}
          onClick={() => fill(text.trim() ? `${text.trimEnd()} ${item}` : item)}
        >
          {item}
        </button>
      ))}
    </div>
  )
  return (
    <div className="pipe-create">
      <div className="pipe-head">
        <h2 ref={heading} tabIndex={-1}>
          {plan?.name ?? t(last ? 'guide.detail' : 'guide.title')}
        </h2>
        {last && (
          <button
            className="btn btn--ghost btn--sm"
            disabled={working}
            onClick={() => {
              fill(turns[turns.length - 1].request)
              setTurns(turns.slice(0, -1))
            }}
          >
            <Codicon name="arrow-left" />
            {t('actions.back')}
          </button>
        )}
        {!plan && (
          <button
            className="btn btn--sm"
            disabled={working || stale}
            onClick={() => onUse(chosen())}
          >
            <Codicon name="edit" />
            {t('guide.manual')}
          </button>
        )}
        {!last && targets.length > 0 && (
          <button
            className={`btn btn--sm${text.trim() ? '' : ' btn--primary'}`}
            disabled={disabled || working || stale || !onReview}
            onClick={() => onReview?.(chosen())}
          >
            {t('review')}
            <Codicon name="arrow-right" />
          </button>
        )}
      </div>
      {!last ? (
        <>
          <p>{t('guide.intro')}</p>
          <Destinations
            {...{ catalog, saved, targets, onOpen }}
            disabled={working || disabled}
            onChange={(next) => {
              setTargets(next)
              setError('')
            }}
          />
        </>
      ) : (
        <details className="pipe-conversation" key={turns.length}>
          <summary>{t('guide.history')}</summary>
          {turns.map(({ request, reply }, i) => (
            <div key={i}>
              <p>
                <b>{request}</b>
              </p>
              {i < turns.length - 1 && <p>{reply}</p>}
            </div>
          ))}
        </details>
      )}
      {last?.kind === 'question' && (
        <div className="pipe-question" role="group" aria-label={last.question}>
          <p>
            <Codicon name="sparkle" /> {last.question}
          </p>
          {chips(choices[last.pick])}
        </div>
      )}
      {last?.kind === 'proposal' && (
        <>
          <p>{last.summary}</p>
          <ol className="pipe-outline">
            {last.plan.steps.map((step, i) => (
              <li key={i}>
                <span>{i + 1}</span>
                <Codicon name={symbols[step.kind]} />
                <div>
                  <b>{step.name}</b>
                  <p>{explain(step, catalog)}</p>
                </div>
              </li>
            ))}
          </ol>
          <p>{t('guide.refine')}</p>
        </>
      )}
      {(error || issue || stale) && (
        <p className="pipe-attention" role="alert">
          {error || issue || t('errors.target')}
        </p>
      )}
      <div className="pipe-composer">
        <textarea
          ref={input}
          rows={2}
          aria-label={t(plan ? 'guide.change' : last ? 'guide.answer' : 'guide.title')}
          placeholder={t(plan ? 'guide.change' : last ? 'guide.answer' : 'guide.placeholder')}
          maxLength={2000}
          disabled={working}
          value={text}
          onChange={(e) => {
            setText(e.target.value)
            setError('')
          }}
        />
        {expanded && (
          <div className="pipe-context">
            {last && apps.length > 0 && (
              <>
                <b>{t('kinds.publish')}</b>
                {chips(choices.target)}
              </>
            )}
            {catalog.targets.some(isProtected) && <p>{t('guide.protected')}</p>}
            {catalog.scripts.length > 0 && (
              <>
                <b>{t('script')}</b>
                {chips(choices.script)}
              </>
            )}
            {catalog.providers && catalog.workflows.length > 0 && (
              <>
                <b>GitHub Actions</b>
                {chips(choices.workflow)}
              </>
            )}
            <p>{t('guide.advanced')}</p>
          </div>
        )}
        <div className="pipe-head">
          <button
            className="link-btn"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {t('guide.available')} <Codicon name={expanded ? 'chevron-up' : 'chevron-down'} />
          </button>
          {working ? (
            <>
              <span role="status">
                <span className="btn-spin" /> {t('guide.working')}
              </span>
              <button
                className="btn"
                onClick={() => {
                  cancel()
                  setWorking(false)
                }}
              >
                {t('actions.cancel')}
              </button>
            </>
          ) : (
            <>
              <button
                className={`btn${plan && !text.trim() ? '' : ' btn--primary'}`}
                disabled={disabled || stale || !text.trim()}
                onClick={() => void send()}
              >
                <Codicon name="sparkle" />
                {t(plan ? 'guide.update' : last ? 'guide.send' : 'guide.draft')}
              </button>
              {plan && (
                <button
                  className="btn btn--primary"
                  disabled={disabled || stale || !!issue || !!text.trim()}
                  onClick={() => onUse(plan)}
                >
                  {t('guide.use')} <Codicon name="arrow-right" />
                </button>
              )}
            </>
          )}
        </div>
      </div>
      <small>{t('guide.usage')}</small>
      {!last && (
        <>
          <h3>{t('guide.examples')}</h3>
          <div className="pipe-examples">
            {examples(catalog, apps, !!targets.length).map(({ title, request, needs, icon }) => (
              <button
                key={title}
                className="chat-suggestion"
                disabled={working || !!needs}
                onClick={() => fill(request)}
              >
                <span className="chat-starter-icon">
                  <Codicon name={icon} />
                </span>
                <span className="chat-suggestion-text">
                  <strong>{title}</strong>
                  <span className="chat-starter-detail">{needs ?? request}</span>
                </span>
                <Codicon name={needs ? 'lock' : 'arrow-up'} className="chat-suggestion-arrow" />
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  )
}
