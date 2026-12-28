import { useEffect, useId, useRef, useState, type CSSProperties, type JSX } from 'react'
import type { StudioProject, TeamWorkspace } from '@shared/ipc'
import type { DerivedAdvisor } from '../advisor/lifecycle'
import {
  ACTIVITY_LABEL,
  ACTIVITY_LOOK,
  ACTIVITY_URGENCY,
  type ChatActivity,
  type ProjectActivities
} from '../chatActivity'
import { useSuppressPreview } from '../overlay'
import { moveMenuFocus, moveTabFocus } from '../menuFocus'
import { useTranslation } from '../i18n'
import { isMac, shortcut } from '../platform'
import { Codicon } from './icons'
import { initials, markHue } from './gallery/model'
import { displayPath } from './projectDisplay'

/** The active project's content views, switched from the app bar's tabs. */
export type ProjectView = 'build' | 'code' | 'blueprint' | 'advisor' | 'kaizen'

const TABS = [
  { id: 'build', label: 'appBar.tabs.build', icon: 'layout-panel-left' },
  { id: 'code', label: 'appBar.tabs.code', icon: 'code' },
  { id: 'blueprint', label: 'appBar.tabs.blueprint', icon: 'layers' },
  { id: 'advisor', label: 'appBar.tabs.advisor', icon: 'shield' },
  { id: 'kaizen', label: 'appBar.tabs.kaizen', icon: 'kaizen' }
] as const satisfies ReadonlyArray<{ id: ProjectView; label: string; icon: string }>

/** Other projects the switcher lists; Home lists every one. */
const SWITCH_LIMIT = 6

const ITEM = '[role="menuitem"]'

/** A project's letters on its own hue, the same as on Home's project list. */
export function ProjectMark({ name, className }: { name: string; className: string }): JSX.Element {
  return (
    <span
      className={className}
      aria-hidden="true"
      style={{ '--hue': markHue(name) } as CSSProperties}
    >
      {initials(name)}
    </span>
  )
}

/**
 * The project's identity doubles as the way around, as a split button: its name
 * shows every project on Home over the still-running project, in one click, and
 * its caret opens a menu of the most recently used projects to switch to (and
 * All projects again, for the keyboard). A project whose folder is missing can't
 * be opened, so it's left to Home, where it can be managed. The path lives in
 * the tooltip (the OS title bar shows the name).
 */
export function ProjectSwitcher({
  project,
  projects,
  teamWorkspaces,
  activity = {},
  onSelect,
  onShowAll
}: {
  project: StudioProject
  /** Every known project, most recently used first. */
  projects: StudioProject[]
  /** Names a team app by its workspace instead of its folder. */
  teamWorkspaces?: TeamWorkspace[]
  /** What goes on in each project: in its chat, or publishing it. */
  activity?: ProjectActivities
  onSelect: (project: StudioProject) => void
  /** Show every project on Home. */
  onShowAll: () => void
}): JSX.Element {
  const { t } = useTranslation('app')
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuId = useId()

  // The menu drops over the preview, whose native surface paints above all HTML.
  useSuppressPreview(open)

  // A press anywhere else closes the menu, including another bar menu's trigger.
  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: Event): void => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [open])

  useEffect(() => {
    if (!open) return
    const id = requestAnimationFrame(() =>
      rootRef.current?.querySelector<HTMLButtonElement>(ITEM)?.focus()
    )
    return () => cancelAnimationFrame(id)
  }, [open])

  // One with something going on is listed however long ago it was opened.
  const others = projects.filter((p) => p.id !== project.id && !p.missing)
  const recent = others.filter((p, i) => i < SWITCH_LIMIT || activity[p.id])
  const news = ACTIVITY_URGENCY.find((kind) => others.some((p) => activity[p.id] === kind))
  const elsewhere = news && t('appBar.inAnother', { activity: t(ACTIVITY_LABEL[news]) })
  const switchLabel = t('appBar.switchProjectsLabel', { name: project.name })
  const teamNames = new Map((teamWorkspaces ?? []).map((w) => [w.id, w.name]))

  const pick = (action: () => void): void => {
    triggerRef.current?.focus()
    setOpen(false)
    action()
  }

  return (
    <div
      className="project-switch"
      ref={rootRef}
      onKeyDown={(e) => {
        if (!open) return
        if (e.key === 'Escape') {
          e.preventDefault()
          setOpen(false)
          triggerRef.current?.focus()
          return
        }
        if (e.key === 'Tab') {
          setOpen(false)
          return
        }
        moveMenuFocus(e, ITEM)
      }}
    >
      <div className={`project-split${open ? ' is-open' : ''}`}>
        <button
          type="button"
          className="project-switcher"
          aria-label={t('appBar.allProjectsLabel', { name: project.name })}
          title={t('appBar.allProjectsTitle', { path: project.path })}
          onClick={() => {
            setOpen(false)
            onShowAll()
          }}
        >
          <ProjectMark name={project.name} className="project-switcher-mark" />
          <span className="project-switcher-name">{project.name}</span>
        </button>
        <button
          ref={triggerRef}
          type="button"
          className="project-switcher-more"
          aria-haspopup="menu"
          aria-expanded={open}
          aria-controls={open ? menuId : undefined}
          aria-label={elsewhere ? `${switchLabel}. ${elsewhere}` : switchLabel}
          title={
            elsewhere ? `${t('appBar.switchProjects')}\n${elsewhere}` : t('appBar.switchProjects')
          }
          onClick={() => setOpen((o) => !o)}
        >
          <Codicon name="chevron-down" className="project-switcher-caret" />
          {news && (
            <span
              className={`activity-dot activity-dot--${ACTIVITY_LOOK[news]} project-switcher-news`}
              aria-hidden="true"
            />
          )}
        </button>
      </div>

      {open && (
        <div className="project-menu">
          <div className={`project-menu-label${recent.length ? '' : ' project-menu-label--empty'}`}>
            {recent.length ? t('appBar.recentProjects') : t('appBar.noRecentProjects')}
          </div>
          <div
            className="project-menu-items"
            role="menu"
            id={menuId}
            aria-label={t('appBar.switchProjects')}
          >
            {recent.map((p) => {
              const team = p.team
                ? (teamNames.get(p.team.workspaceId) ?? t('appBar.team'))
                : undefined
              const doing = activity[p.id]
              return (
                <button
                  key={p.id}
                  type="button"
                  role="menuitem"
                  className="project-menu-item"
                  aria-label={doing ? `${p.name} (${t(ACTIVITY_LABEL[doing])})` : p.name}
                  title={p.path}
                  onClick={() => pick(() => onSelect(p))}
                >
                  <ProjectMark name={p.name} className="project-menu-mark" />
                  <span className="project-menu-text">
                    <span className="project-menu-name">{p.name}</span>
                    <span className="project-menu-detail">
                      {doing ? (
                        <>
                          <span
                            className={`activity-dot activity-dot--${ACTIVITY_LOOK[doing]}`}
                            aria-hidden="true"
                          />
                          {t(ACTIVITY_LABEL[doing])}
                        </>
                      ) : team ? (
                        <>
                          <Codicon name="organization" />
                          {team}
                        </>
                      ) : (
                        displayPath(p.path)
                      )}
                    </span>
                  </span>
                </button>
              )
            })}
            {recent.length > 0 && <div className="project-menu-sep" role="separator" />}
            <button
              type="button"
              role="menuitem"
              className="project-menu-item"
              onClick={() => pick(onShowAll)}
            >
              <span className="project-menu-icon" aria-hidden="true">
                <Codicon name="home" />
              </span>
              {t('appBar.allProjects')}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/** Shown on the launcher while a project stays open behind it. */
export function BackToProject({
  name,
  title,
  onClick
}: {
  /** The project to go back to; without one, the button goes back to the projects. */
  name?: string
  /** Tooltip; defaults to explaining the project kept running. */
  title?: string
  onClick: () => void
}): JSX.Element {
  const { t } = useTranslation('app')
  const label = name === undefined ? t('appBar.backToProjects') : t('appBar.back', { name })
  return (
    <button
      type="button"
      className="app-bar-back"
      onClick={onClick}
      title={title ?? (name === undefined ? label : t('appBar.backTitle', { name }))}
    >
      <Codicon name="arrow-left" />
      <span className="app-bar-back-label">{label}</span>
    </button>
  )
}

export function ProjectTabs({
  view,
  onChange,
  advisorBadge,
  chatActivity,
  kaizen
}: {
  view: ProjectView
  onChange: (view: ProjectView) => void
  /** Open high/medium Advisor issues, counted on the Advisor tab. */
  advisorBadge: DerivedAdvisor['badge']
  /** What Copilot is up to in the project's chat, while that's off screen: marked on Build. */
  chatActivity?: ChatActivity
  /** What's new in Kaizen (an experiment); its tab shows only when set. */
  kaizen?: { unseen: number; problem: boolean }
}): JSX.Element {
  const { t } = useTranslation('app')
  const tabs = kaizen ? TABS : TABS.filter((tab) => tab.id !== 'kaizen')
  return (
    <div className="project-tabs" role="tablist" aria-label={t('appBar.views')} onKeyDown={moveTabFocus}>
      {tabs.map((tab, i) => {
        const badge = tab.id === 'advisor' ? advisorBadge : null
        const doing = tab.id === 'build' ? chatActivity : undefined
        const news = tab.id === 'kaizen' ? kaizen : undefined
        const newsLabel = news?.unseen
          ? t('appBar.kaizenNew', { count: news.unseen })
          : news?.problem
            ? t('appBar.kaizenProblem')
            : undefined
        const about =
          tab.id === 'advisor' && badge
            ? t('appBar.advisorIssues', { count: badge.count })
            : doing
              ? `${t(tab.label)}: ${t(ACTIVITY_LABEL[doing])}`
              : (newsLabel ?? t(tab.id === 'kaizen' ? 'appBar.kaizenAbout' : tab.label))
        return (
          <button
            key={tab.id}
            type="button"
            className={`project-tab${view === tab.id ? ' project-tab--active' : ''}`}
            role="tab"
            tabIndex={view === tab.id ? 0 : -1}
            aria-selected={view === tab.id}
            aria-keyshortcuts={isMac() ? `Meta+${i + 1}` : `Control+${i + 1}`}
            aria-label={doing && about}
            onClick={() => onChange(tab.id)}
            title={`${about} (${shortcut(String(i + 1))})`}
          >
            <Codicon name={tab.icon} className="project-tab-icon" />
            {t(tab.label)}
            {doing && <span className={`activity-dot activity-dot--${doing}`} aria-hidden="true" />}
            {badge && (
              <span
                className={`project-tab-badge project-tab-badge--${badge.severity}`}
                aria-label={t('appBar.openIssues', { count: badge.count })}
              >
                {badge.count}
              </span>
            )}
            {newsLabel && (
              <span
                className={`project-tab-badge project-tab-badge--${news?.unseen ? 'new' : 'medium'}`}
                aria-label={newsLabel}
              >
                {news?.unseen || '!'}
              </span>
            )}
          </button>
        )
      })}
    </div>
  )
}
