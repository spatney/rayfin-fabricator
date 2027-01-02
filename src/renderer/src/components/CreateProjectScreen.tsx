import {
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent
} from 'react'
import type {
  CommunityGallery,
  ProjectActionResult,
  ProjectLocationCheck,
  ProjectNameCheck,
  TeamActionResult,
  TeamWorkspace
} from '@shared/ipc'
import { Trans, useTranslation } from '../i18n'
import { useSuppressPreview } from '../overlay'
import { useToast } from '../toast'
import { errorMessage } from '../errorReport'
import { isComposing } from '../keyboard'
import { funnyProjectName, projectNameProblem } from '../projectName'
import { useMascotInstall } from './mascot/stage'
import { displayPath } from './projectDisplay'
import { rememberIdeaMode } from './chat/suggestions'
import { ArrowRightIcon, Codicon } from './icons'
import GithubRepoFields, { NEW_GITHUB_REPO, type GithubRepoChoice } from './github/GithubRepoFields'
import TemplateChoice, { lastTemplate, rememberTemplate, type ProjectTemplate } from './TemplateChoice'

/** `scratch` = one of the templates that grow into anything; `example` = a community template. */
type Start = 'scratch' | 'example'

/**
 * The Rayfin CLI's built-in Universal App (the CLI's "Use default template"). It
 * starts small with no database, and its capability router grows it into whatever
 * the user describes, so nobody picks an app shape up front.
 */
export const STARTER_TEMPLATE = 'universal-app'

/** What the core calls Protos, which it gets from GitHub. */
const PROTOS_TEMPLATE = 'protos'

interface Props {
  /** Abandon the flow (no project is created). */
  onCancel: () => void
  /** A project was created: the parent opens it in the workbench. */
  onCreated?: (result: ProjectActionResult) => void
  /** Team workspaces a new app can go into (experimental). */
  teamWorkspaces?: TeamWorkspace[]
  /** Preselect this team workspace as the destination. */
  initialTeamWorkspaceId?: string
  /** A team app was created; its pipeline deploys it. */
  onTeamCreated?: (result: TeamActionResult) => void
  /** The project name to start with. */
  initialName?: string
  /** Start from this community example (its `path`, or its name): the gallery's Examples offer it. */
  initialExample?: string
  /** The projects folder, where a new project goes unless another folder is chosen. */
  projectsFolder?: string
  /** Other folders earlier new projects went in, most recent first. */
  recentLocations?: string[]
  /** Open setup, to install the GitHub CLI for a GitHub repository. */
  onReviewSetup?: () => void
}

const keyOf = (t: { path?: string; name: string }): string => t.path || t.name

/** How many random names to try before leaving the name to the user. */
const SUGGESTION_TRIES = 10

/** A folder as Windows and macOS compare them: in any case, with either slash. */
const comparable = (path: string): string =>
  path.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

/** The coarse stages a scaffold goes through, in order. `done` is authoritative. */
type CreatePhase = 'preparing' | 'customizing' | 'installing' | 'finalizing' | 'github' | 'done'

interface PhaseDef {
  id: CreatePhase
  /** Keys in the `home` catalog. */
  label:
    | 'create.phases.preparing'
    | 'create.phases.customizing'
    | 'progress.installing'
    | 'create.phases.finishing'
    | 'create.phases.github'
  hint?: 'progress.firstRun'
  /**
   * Loose, lowercase fragments that signal this stage has begun. Kept broad and
   * forgiving on purpose — see {@link markerPhase}.
   */
  markers: string[]
}

/**
 * The visible create stages. `finalizing` keys off our *own* backend `say()`
 * line ("Initializing git repository…"), which we control; `customizing` /
 * `installing` key off the upstream `npm create @microsoft/rayfin` scaffolder.
 * `done` is never marker-derived (see below).
 */
const CREATE_PHASES: PhaseDef[] = [
  { id: 'preparing', label: 'create.phases.preparing', markers: [] },
  { id: 'customizing', label: 'create.phases.customizing', markers: ['customiz'] },
  {
    id: 'installing',
    label: 'progress.installing',
    hint: 'progress.firstRun',
    markers: ['install']
  },
  {
    id: 'finalizing',
    label: 'create.phases.finishing',
    markers: ['initializing git', 'git repository']
  }
]

/** Once the app exists, when it gets a GitHub repository: driven by that step, never by markers. */
const GITHUB_PHASE: PhaseDef = {
  id: 'github',
  label: 'create.phases.github',
  markers: []
}

const PHASE_ORDER: CreatePhase[] = [
  'preparing',
  'customizing',
  'installing',
  'finalizing',
  'github',
  'done'
]
const phaseRank = (p: CreatePhase): number => PHASE_ORDER.indexOf(p)

/**
 * Best-effort, **purely cosmetic** mapping of the cumulative create log to the
 * furthest stage reached. Hardened so upstream output changes can never break
 * or stall the actual create:
 *  - It never reports `done` — completion is driven solely by the backend
 *    result, so reworded/removed "finished" lines can't strand the wizard.
 *  - Markers are loose substrings; missing them only softens the indicator
 *    (the spinner + elapsed timer + {@link fallbackPhase} still convey motion).
 *  - Wrapped so a parsing slip degrades gracefully instead of throwing.
 */
function markerPhase(log: string): CreatePhase {
  try {
    const l = log.toLowerCase()
    let reached: CreatePhase = 'preparing'
    for (const def of CREATE_PHASES) {
      if (def.markers.length && def.markers.some((m) => l.includes(m))) reached = def.id
    }
    return reached
  } catch {
    return 'preparing'
  }
}

/**
 * Time-based floor so the indicator keeps advancing even if every upstream
 * output marker changes. Capped at `installing` (the dominant time sink) — it
 * never fabricates `finalizing`/`done`, which require a real signal/result.
 */
function fallbackPhase(elapsedSec: number, running: boolean): CreatePhase {
  if (!running) return 'preparing'
  if (elapsedSec >= 10) return 'installing'
  if (elapsedSec >= 3) return 'customizing'
  return 'preparing'
}

/**
 * The full-window create-a-project experience: name the app and pick where it
 * starts (ported from the old New Project dialog), then follow the scaffold.
 * The new app runs on this computer, so it opens in the workbench as soon as
 * it's created.
 */
export default function CreateProjectScreen({
  onCancel,
  onCreated,
  teamWorkspaces,
  initialTeamWorkspaceId,
  onTeamCreated,
  initialName,
  initialExample,
  projectsFolder,
  recentLocations,
  onReviewSetup
}: Props): JSX.Element {
  // The native preview webview floats above HTML; suppress it while this covers the body.
  useSuppressPreview()
  const { t } = useTranslation('home')
  const toast = useToast()

  const teamTargets = (teamWorkspaces ?? []).filter((w) => !w.setup || w.setup.done)
  /** '' = this computer; otherwise a team workspace id. */
  const [destination, setDestination] = useState(
    initialTeamWorkspaceId && teamTargets.some((w) => w.id === initialTeamWorkspaceId)
      ? initialTeamWorkspaceId
      : ''
  )

  const [name, setName] = useState(initialName ?? '')
  const nameRef = useRef<HTMLInputElement>(null)
  /** The name is the user's (or was given): Fabricator stops suggesting one. */
  const nameChosen = useRef(Boolean(initialName))
  /** The name Fabricator suggested, kept while it's free. */
  const suggested = useRef('')
  /** Also create a GitHub repository for the new app. */
  const [github, setGithub] = useState(false)
  const [githubChoice, setGithubChoice] = useState<GithubRepoChoice>(NEW_GITHUB_REPO)
  const [githubReady, setGithubReady] = useState(false)
  /** The new app's GitHub repository is being created. */
  const [creatingRepo, setCreatingRepo] = useState(false)
  /** The folder the project goes in; blank is the projects folder. */
  const [location, setLocation] = useState(projectsFolder ?? '')
  const [locationCheck, setLocationCheck] = useState<
    (ProjectLocationCheck & { key: string }) | null
  >(null)
  const [creatingFolder, setCreatingFolder] = useState(false)
  const locationId = useId()
  /** The lines of Rayfin releases the app can start on, newest first; the first is the default. */
  const [rayfinLines, setRayfinLines] = useState<string[]>([])
  /** The line it starts on: the newest unless another is picked, for a registry without it. */
  const [rayfinLine, setRayfinLine] = useState('')
  const [start, setStart] = useState<Start>(initialExample ? 'example' : 'scratch')
  const [template, setTemplate] = useState<ProjectTemplate>(lastTemplate)
  const [gallery, setGallery] = useState<CommunityGallery | null>(null)
  const [loadingGallery, setLoadingGallery] = useState(false)
  const [galleryError, setGalleryError] = useState<string | null>(null)
  const [communitySel, setCommunitySel] = useState('')
  const [customMode, setCustomMode] = useState(false)
  const [url, setUrl] = useState('')
  const [templateName, setTemplateName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [log, setLog] = useState('')
  const [showDetails, setShowDetails] = useState(false)
  const [startedAt, setStartedAt] = useState<number | null>(null)
  const [now, setNow] = useState(0)
  const [done, setDone] = useState(false)
  const logRef = useRef<HTMLPreElement>(null)
  const screenRef = useRef<HTMLDivElement>(null)

  // Ray keeps the user company through the slow scaffold and npm install.
  const mascot = useMascotInstall(
    destination ? 'team' : 'create',
    busy ? 'running' : done ? 'success' : error ? 'error' : 'idle',
    screenRef
  )

  // Esc abandons the flow, but never mid-create or once the app exists.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !busy && !done) onCancel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [busy, done, onCancel])

  async function loadGallery(repoUrl?: string): Promise<void> {
    setLoadingGallery(true)
    setGalleryError(null)
    try {
      const res = await window.api.projects.communityTemplates(repoUrl)
      if (res.ok && res.gallery) {
        setGallery(res.gallery)
        const first = res.gallery.templates[0]
        const asked = res.gallery.templates.find((entry) => keyOf(entry) === initialExample)
        setCommunitySel(asked ? keyOf(asked) : first ? keyOf(first) : '')
      } else {
        setGallery(null)
        setGalleryError(res.error ?? t('create.galleryFailed'))
      }
    } catch (reason) {
      setGallery(null)
      setGalleryError(errorMessage(reason, t('create.galleryFailed')))
    } finally {
      setLoadingGallery(false)
    }
  }

  // Fetch the default gallery the first time the user asks for an example.
  useEffect(() => {
    if (start === 'example' && !customMode && !gallery && !loadingGallery && !galleryError) {
      void loadGallery()
    }
  }, [start, customMode])

  useEffect(() => {
    const off = window.api.onProcLog((e) => {
      if (e.channel === 'create:project') setLog((prev) => prev + e.data)
    })
    return off
  }, [])

  useEffect(() => {
    let stale = false
    // Without the lines, the app starts on the newest, and the choice isn't offered.
    Promise.resolve()
      .then(() => window.api.projects.rayfinLines())
      .then((lines) => {
        if (stale || !Array.isArray(lines)) return
        setRayfinLines(lines)
        setRayfinLine((current) => current || lines[0] || '')
      })
      .catch(() => {})
    return () => {
      stale = true
    }
  }, [])

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight
  }, [log, showDetails])

  // Tick a 1s elapsed clock while a create is in flight. This is the strongest
  // "still working" cue during the output-silent npm install — and it's
  // independent of any scaffolder/CLI log wording, so it survives upstream
  // output changes.
  useEffect(() => {
    if (!busy || startedAt == null) return
    const id = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(id)
  }, [busy, startedAt])

  const selectedEntry = gallery?.templates.find((entry) => keyOf(entry) === communitySel) ?? null

  // The projects folder can arrive after the screen opens.
  useEffect(() => {
    if (projectsFolder) setLocation((current) => current || projectsFolder)
  }, [projectsFolder])

  /** The folder chosen for the project, when it isn't the projects folder. */
  const customLocation =
    !destination && location.trim() && comparable(location) !== comparable(projectsFolder ?? '')
      ? location.trim()
      : ''

  // Start with a random name that's free where the project goes ("Caffeinated
  // Narwhal"), kept when that place changes unless it's taken there, until the
  // user types a name of their own. Without a free one, the field starts empty.
  useEffect(() => {
    if (nameChosen.current || busy || done) return
    let stale = false
    const kept = suggested.current
    const timer = window.setTimeout(
      () => {
        void (async () => {
          for (let n = 0; n < SUGGESTION_TRIES; n += 1) {
            const candidate = n === 0 && kept ? kept : funnyProjectName()
            let free: boolean
            try {
              free = (
                await window.api.projects.checkName(
                  candidate,
                  destination || undefined,
                  customLocation || undefined
                )
              ).ok
            } catch {
              return
            }
            if (stale || nameChosen.current) return
            if (free) {
              suggested.current = candidate
              setName(candidate)
              return
            }
          }
        })()
      },
      kept ? 300 : 0
    )
    return () => {
      stale = true
      window.clearTimeout(timer)
    }
  }, [destination, customLocation])

  // A suggested name is selected, so typing replaces it.
  useEffect(() => {
    const input = nameRef.current
    if (!nameChosen.current && input && document.activeElement === input) input.select()
  }, [name])

  async function browse(): Promise<void> {
    const picked = await window.api.projects.pickFolder()
    if (picked) setLocation(picked)
  }

  /** Create the chosen folder when it doesn't exist yet. */
  async function createFolder(): Promise<void> {
    const path = customLocation
    setCreatingFolder(true)
    try {
      setLocationCheck({ ...(await window.api.projects.createLocation(path)), key: path })
    } catch {
      setLocationCheck({
        ok: false,
        missing: true,
        message: t('create.folderFailed'),
        key: path
      })
    } finally {
      setCreatingFolder(false)
    }
  }

  /**
   * Put the new app on GitHub. The app is there either way: when this fails it
   * opens all the same, and a notice says why and where to try again.
   */
  async function createRepo(projectId: string, repoName: string): Promise<void> {
    setCreatingRepo(true)
    try {
      const repo = await window.api.github.createRepo(projectId, {
        ...githubChoice,
        name: repoName
      })
      if (repo.ok) {
        toast.success(
          repo.url === undefined
            ? t('create.repo.pushed')
            : t('create.repo.pushedTo', { url: repo.url.replace(/^https:\/\//, '') }),
          { title: t('create.repo.onGithub') }
        )
      } else {
        toast.error(t('create.repo.retry', { error: repo.error ?? t('create.repo.notCreated') }), {
          title: t('create.repo.notOnGithub')
        })
      }
    } catch (reason) {
      const why = reason instanceof Error ? reason.message : t('create.repo.notCreated')
      toast.error(t('create.repo.retry', { error: why }), { title: t('create.repo.notOnGithub') })
    } finally {
      setCreatingRepo(false)
    }
  }

  async function create(): Promise<void> {
    setBusy(true)
    setError(null)
    setLog('')
    setDone(false)
    setShowDetails(false)
    setStartedAt(Date.now())
    setNow(Date.now())
    try {
      let tmpl = template === 'protos' ? PROTOS_TEMPLATE : STARTER_TEMPLATE
      let tmplName: string | undefined
      if (start === 'example' && customMode) {
        tmpl = url.trim()
        tmplName = templateName.trim() || undefined
      } else if (start === 'example') {
        tmpl = selectedEntry?.repoUrl ?? gallery?.repoUrl ?? ''
        tmplName = selectedEntry?.name
      }
      const input = {
        name,
        template: tmpl,
        templateName: tmplName,
        ...(customLocation ? { location: customLocation } : {}),
        ...(picksRayfin && rayfinLine ? { rayfinLine } : {})
      }
      const blank = start === 'scratch'
      if (blank) rememberTemplate(template)
      if (destination) {
        const teamResult = await window.api.team.createProject(destination, input)
        if (teamResult.project) {
          if (blank) rememberIdeaMode(teamResult.project.id, 'apps')
          setDone(true)
          // The screen closes in the same moment, so tell Ray directly.
          mascot.succeed()
          onTeamCreated?.(teamResult)
        } else {
          setError(teamResult.error ?? t('create.failed'))
          setShowDetails(true)
        }
        return
      }
      const result = await window.api.projects.create(input)
      if (result.ok) {
        if (blank && result.project) rememberIdeaMode(result.project.id, 'apps')
        if (wantsGithub && result.project) await createRepo(result.project.id, slug)
        setDone(true)
        // The workbench opens in the same moment, so tell Ray directly.
        mascot.succeed()
        onCreated?.(result)
      } else {
        setError(result.error ?? t('create.failed'))
        // Surface the raw output so the real failure (not just our summary) is
        // visible without an extra click.
        setShowDetails(true)
      }
    } catch (reason) {
      setError(errorMessage(reason, t('create.failed')))
      setShowDetails(true)
    } finally {
      setBusy(false)
    }
  }

  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  /** The Rayfin CLI would refuse this name: said right away, so Create stays off. */
  const nameProblem = projectNameProblem(name)

  // Is the name free where the project will be saved (the projects folder, the
  // folder chosen instead, or the team workspace)? Checked shortly after typing
  // stops. Only a confirmed conflict blocks Create; creating still refuses a
  // taken folder on its own.
  const checkKey = `${destination}\u0000${customLocation}\u0000${name.trim()}`
  const [nameCheck, setNameCheck] = useState<(ProjectNameCheck & { key: string }) | null>(null)
  useEffect(() => {
    if (!slug || nameProblem || busy || done) return
    let stale = false
    const timer = window.setTimeout(() => {
      void (async () => {
        let result: ProjectNameCheck = { ok: true }
        try {
          result = await window.api.projects.checkName(
            name.trim(),
            destination || undefined,
            customLocation || undefined
          )
        } catch {
          // A failed check never blocks creating.
        }
        if (!stale) setNameCheck({ ...result, key: checkKey })
      })()
    }, 300)
    return () => {
      stale = true
      window.clearTimeout(timer)
    }
  }, [checkKey, slug, nameProblem, busy, done])
  const nameTaken = nameCheck?.key === checkKey && !nameCheck.ok ? (nameCheck.message ?? t('create.nameTaken')) : null
  const nameWarning = nameProblem ?? nameTaken

  // Can the chosen folder take the project? Checked shortly after typing stops;
  // a missing folder is offered for creating, and Create waits for an answer.
  useEffect(() => {
    if (!customLocation || busy || done) return
    let stale = false
    const timer = window.setTimeout(() => {
      void window.api.projects
        .checkLocation(customLocation)
        .then((result) => {
          if (!stale) setLocationCheck({ ...result, key: customLocation })
        })
        // A failed check doesn't block creating, which checks the folder again.
        .catch(() => {
          if (!stale) setLocationCheck({ ok: true, key: customLocation })
        })
    }, 300)
    return () => {
      stale = true
      window.clearTimeout(timer)
    }
  }, [customLocation, busy, done])
  const locationState =
    customLocation && locationCheck?.key === customLocation ? locationCheck : null
  const locationReady = !customLocation || Boolean(locationState?.ok)
  const projectsKey = comparable(projectsFolder ?? '')
  /** Quick picks: the projects folder, when another is chosen, then recent folders. */
  const locationChoices = [
    ...(customLocation && projectsFolder ? [projectsFolder] : []),
    ...(recentLocations ?? []).filter((path) => comparable(path) !== projectsKey)
  ]
    .filter((path) => comparable(path) !== comparable(location))
    .slice(0, 5)

  /** Protos and the examples ask for the Rayfin version they are made for. */
  const picksRayfin = start === 'scratch' && template === 'default'
  const urlValid = /^(https?:\/\/|git@|git\+)/i.test(url.trim())
  /** A GitHub repository goes with an app on this computer; a team app has its team's. */
  const wantsGithub = github && !destination
  const canCreate =
    Boolean(slug) &&
    !nameWarning &&
    locationReady &&
    (!wantsGithub || githubReady) &&
    (start === 'scratch' || (customMode ? urlValid : Boolean(selectedEntry)))

  /** Enter in a field creates the project, once it can be. */
  function createOnEnter(event: ReactKeyboardEvent<HTMLInputElement>): void {
    if (event.key !== 'Enter' || isComposing(event.nativeEvent)) return
    event.preventDefault()
    if (canCreate && !busy && !done) void create()
  }

  // ----- Create progress (cosmetic; completion is driven by `done`) -----
  const phases = wantsGithub ? [...CREATE_PHASES, GITHUB_PHASE] : CREATE_PHASES
  const elapsedSec = startedAt ? Math.max(0, Math.floor((now - startedAt) / 1000)) : 0
  const elapsedLabel = `${Math.floor(elapsedSec / 60)}:${String(elapsedSec % 60).padStart(2, '0')}`
  const detectedPhase = markerPhase(log)
  const fallback = fallbackPhase(elapsedSec, busy)
  // Never regress: take the furthest of the parsed marker and the time floor.
  const phase: CreatePhase = done
    ? 'done'
    : creatingRepo
      ? 'github'
      : phaseRank(detectedPhase) >= phaseRank(fallback)
        ? detectedPhase
        : fallback
  const activeIdx = phase === 'done' ? phases.length : phases.findIndex((p) => p.id === phase)
  const activePhaseLabel = t(
    phase === 'done' ? 'progress.ready' : (phases[activeIdx]?.label ?? 'create.phases.preparing')
  )
  const createFailed = !busy && !done && Boolean(error)
  const showProgress = busy || Boolean(log)
  /** The fields step aside while the app is created, and while the workbench opens it. */
  const hideFields = busy || done

  const sub = hideFields
    ? name.trim()
      ? t('create.settingUp', { name: name.trim() })
      : t('create.settingUpApp')
    : t('create.sub')

  const head = (
    <header className="create-head" data-mascot-avoid="">
      <span className="create-mark">
        <Codicon name={start === 'example' ? 'library' : 'new-file'} />
      </span>
      <div className="create-head-text">
        <h1 className="create-title">{t('create.title')}</h1>
        <p className="create-sub">{sub}</p>
      </div>
    </header>
  )

  return (
    <div className="create-screen" ref={screenRef}>
      <div className="create-shell">
        {head}

        <div className="create-body" data-mascot-avoid="">
          <label className={`field${hideFields ? ' create-field-hidden' : ''}`}>
            <span className="field-label">{t('create.name')}</span>
            <input
              ref={nameRef}
              className="field-input"
              type="text"
              value={name}
              autoFocus
              placeholder={t('create.namePlaceholder')}
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              disabled={busy}
              aria-invalid={nameWarning ? true : undefined}
              onChange={(e) => {
                nameChosen.current = true
                setName(e.target.value)
              }}
              onKeyDown={createOnEnter}
            />
            {nameWarning ? (
              <span className="field-hint field-hint--warn" role="alert">
                {nameWarning}
              </span>
            ) : (
              slug && (
                <span className="field-hint">
                  <Trans
                    t={t}
                    i18nKey="create.folder"
                    values={{ slug }}
                    components={{ code: <code /> }}
                  />
                </span>
              )
            )}
          </label>
          {start === 'scratch' && (
            <TemplateChoice
              value={template}
              onChange={setTemplate}
              disabled={busy}
              hidden={hideFields}
            />
          )}
          {teamTargets.length > 0 && (
            <label className={`field${hideFields ? ' create-field-hidden' : ''}`}>
              <span className="field-label">{t('create.where')}</span>
              <select
                className="field-input"
                value={destination}
                disabled={busy}
                onChange={(e) => setDestination(e.target.value)}
              >
                <option value="">{t('create.justMe')}</option>
                {teamTargets.map((w) => (
                  <option key={w.id} value={w.id}>
                    {t('create.teamWorkspace', { name: w.name })}
                  </option>
                ))}
              </select>
              <span className="field-hint">
                {destination ? t('create.teamHint') : t('create.localHint')}
              </span>
            </label>
          )}
          {!destination && (
            <div className={`field${hideFields ? ' create-field-hidden' : ''}`}>
              <label className="field-label" htmlFor={locationId}>
                {t('create.location')}
              </label>
              <div className="create-location">
                <Codicon name="folder" className="create-location-icon" />
                <input
                  id={locationId}
                  className="field-input"
                  type="text"
                  value={location}
                  placeholder={projectsFolder || t('create.locationPlaceholder')}
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  disabled={busy}
                  aria-invalid={locationState && !locationState.ok ? true : undefined}
                  onChange={(e) => setLocation(e.target.value)}
                  onKeyDown={createOnEnter}
                />
                <button
                  type="button"
                  className="btn btn--sm"
                  disabled={busy}
                  onClick={() => void browse()}
                >
                  {t('actions.browse')}
                </button>
              </div>
              {locationState && !locationState.ok && (
                <span className="field-hint field-hint--warn create-location-problem" role="alert">
                  {locationState.message}
                  {locationState.missing && (
                    <button
                      type="button"
                      className="link-btn"
                      disabled={busy || creatingFolder}
                      onClick={() => void createFolder()}
                    >
                      {creatingFolder ? t('create.creating') : t('create.createFolder')}
                    </button>
                  )}
                </span>
              )}
              {locationChoices.length > 0 && (
                <div
                  className="create-recents"
                  role="group"
                  aria-label={t('create.recentLocations')}
                >
                  <span className="create-recents-label" aria-hidden="true">
                    {t('create.recent')}
                  </span>
                  {locationChoices.map((path) => (
                    <button
                      key={path}
                      type="button"
                      className="create-recent"
                      title={path}
                      disabled={busy}
                      onClick={() => setLocation(path)}
                    >
                      {comparable(path) === projectsKey
                        ? t('create.projectsFolder')
                        : displayPath(path)}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {!destination && (
            <div className={`create-github${hideFields ? ' create-field-hidden' : ''}`}>
              <label className="create-github-check">
                <input
                  type="checkbox"
                  checked={github}
                  disabled={busy}
                  onChange={(e) => setGithub(e.target.checked)}
                />
                <span>
                  <span className="create-github-title">{t('create.github')}</span>
                  <span className="field-hint">{t('create.githubHint')}</span>
                </span>
              </label>
              {github && (
                <GithubRepoFields
                  name={slug}
                  value={githubChoice}
                  onChange={setGithubChoice}
                  onReady={setGithubReady}
                  disabled={busy}
                  onReviewSetup={onReviewSetup}
                />
              )}
            </div>
          )}

          {picksRayfin && rayfinLines.length > 1 && (
            <label className={`field${hideFields ? ' create-field-hidden' : ''}`}>
              <span className="field-label">{t('create.rayfinVersion')}</span>
              <select
                className="field-input"
                value={rayfinLine}
                disabled={busy}
                onChange={(e) => setRayfinLine(e.target.value)}
              >
                {rayfinLines.map((line, i) => (
                  <option key={line} value={line}>
                    {i === 0
                      ? t('create.rayfinLineRecommended', { line })
                      : t('create.rayfinLine', { line })}
                  </option>
                ))}
              </select>
              <span className="field-hint">{t('create.rayfinVersionHint')}</span>
            </label>
          )}

          <div className={`field${hideFields ? ' create-field-hidden' : ''}`}>
            {start === 'scratch' ? (
              <p className="create-start">
                {t('create.headStart')}{' '}
                <button
                  type="button"
                  className="link-btn"
                  disabled={busy}
                  onClick={() => setStart('example')}
                >
                  {t('create.fromCommunity')}
                </button>
              </p>
            ) : (
              <div className="create-examples-head">
                <span className="field-label">{t('create.fromExample')}</span>
                <button
                  type="button"
                  className="link-btn"
                  disabled={busy}
                  onClick={() => {
                    setStart('scratch')
                    setCustomMode(false)
                  }}
                >
                  {t('create.fromScratch')}
                </button>
              </div>
            )}

            {start === 'example' && !customMode && (
              <p className="template-caption">{t('create.examplesCaption')}</p>
            )}

            {start === 'scratch' ? null : customMode ? (
              <div className="template-url">
                <input
                  className="field-input"
                  type="text"
                  value={url}
                  placeholder="https://github.com/owner/awesome-rayfin-template"
                  spellCheck={false}
                  disabled={busy}
                  onChange={(e) => setUrl(e.target.value)}
                  onKeyDown={createOnEnter}
                />
                <span className="field-hint">{t('create.urlHint')}</span>
                <input
                  className="field-input"
                  type="text"
                  value={templateName}
                  placeholder={t('create.templateName')}
                  spellCheck={false}
                  disabled={busy}
                  onChange={(e) => setTemplateName(e.target.value)}
                  onKeyDown={createOnEnter}
                />
                {url.trim() && !urlValid && (
                  <span className="field-hint field-hint--warn">{t('create.urlInvalid')}</span>
                )}
                <button
                  type="button"
                  className="link-btn"
                  disabled={busy}
                  onClick={() => setCustomMode(false)}
                >
                  {t('create.backToExamples')}
                </button>
              </div>
            ) : loadingGallery ? (
              <div className="template-grid" aria-busy="true">
                {Array.from({ length: 4 }).map((_, i) => (
                  <div key={i} className="template-card template-card--skel">
                    <span className="skel-line skel-line--title" />
                    <span className="skel-line" />
                    <span className="skel-line skel-line--short" />
                  </div>
                ))}
              </div>
            ) : galleryError ? (
              <div className="gallery-empty">
                <p className="gallery-empty-msg">{galleryError}</p>
                <div className="gallery-empty-actions">
                  <button
                    type="button"
                    className="btn btn--sm"
                    disabled={busy}
                    onClick={() => void loadGallery()}
                  >
                    {t('actions.tryAgain')}
                  </button>
                  <button
                    type="button"
                    className="link-btn"
                    disabled={busy}
                    onClick={() => setCustomMode(true)}
                  >
                    {t('create.customUrl')}
                  </button>
                </div>
              </div>
            ) : (
              <>
                {gallery && gallery.templates.length === 0 ? (
                  <div className="gallery-empty">
                    <p className="gallery-empty-msg">{t('create.galleryEmpty')}</p>
                  </div>
                ) : (
                  <div className="template-grid">
                    {gallery?.templates.map((entry) => (
                      <button
                        key={keyOf(entry)}
                        type="button"
                        disabled={busy}
                        className={`template-card${communitySel === keyOf(entry) ? ' template-card--active' : ''}`}
                        onClick={() => setCommunitySel(keyOf(entry))}
                      >
                        <span className="template-card-name">{entry.name}</span>
                        <span className="template-card-desc">{entry.description}</span>
                      </button>
                    ))}
                  </div>
                )}
                <div className="gallery-footer">
                  <span className="field-hint">
                    <Trans
                      t={t}
                      i18nKey="create.from"
                      values={{
                        source: gallery?.displayName || gallery?.repoUrl.replace(/^https?:\/\//, '')
                      }}
                      components={{ repo: <span className="gallery-source" /> }}
                    />
                  </span>
                  <button
                    type="button"
                    className="link-btn"
                    disabled={busy}
                    onClick={() => setCustomMode(true)}
                  >
                    {t('create.customUrl')}
                  </button>
                </div>
              </>
            )}
          </div>

          {showProgress && (
            <div className="create-progress" aria-busy={busy}>
              <span className="sr-only" role="status" aria-live="polite">
                {busy ? activePhaseLabel : done ? t('progress.ready') : ''}
              </span>
              <ol className="create-phases">
                {phases.map((p, i) => {
                  const state =
                    phase === 'done' || i < activeIdx
                      ? 'done'
                      : i === activeIdx
                        ? 'active'
                        : 'pending'
                  return (
                    <li
                      key={p.id}
                      className={`create-phase create-phase--${state}${
                        createFailed && state === 'active' ? ' create-phase--failed' : ''
                      }`}
                    >
                      <span className="create-phase-ico" aria-hidden="true">
                        {state === 'active' ? (
                          busy ? (
                            <span className="ws-spinner" />
                          ) : createFailed ? (
                            '✕'
                          ) : null
                        ) : state === 'done' ? (
                          '✓'
                        ) : null}
                      </span>
                      <span className="create-phase-text">
                        <span className="create-phase-label">{t(p.label)}</span>
                        {p.id === 'installing' && state === 'active' && (
                          <span className="create-phase-hint">
                            {elapsedSec > 75 ? t('progress.stillWorking') : p.hint && t(p.hint)}
                          </span>
                        )}
                      </span>
                    </li>
                  )
                })}
              </ol>

              <div className="create-progress-meta">
                <span className="create-elapsed" aria-hidden="true">
                  {busy
                    ? t('progress.elapsed', { time: elapsedLabel })
                    : done
                      ? t('actions.done')
                      : ''}
                </span>
                <button
                  type="button"
                  className="link-btn create-progress-toggle"
                  onClick={() => setShowDetails((v) => !v)}
                >
                  {showDetails ? t('progress.hideDetails') : t('progress.showDetails')}
                </button>
              </div>

              {showDetails && (
                <pre className="log-console log-console--sm create-progress-details" ref={logRef}>
                  {log || t('create.starting')}
                </pre>
              )}
            </div>
          )}

          {error && (
            <div className="alert alert--error" role="alert">
              {error}
            </div>
          )}
        </div>

        <footer className="create-foot" data-mascot-avoid="">
          <button className="btn btn--ghost" onClick={onCancel} disabled={busy || done}>
            {t('actions.cancel')}
          </button>
          <button
            className="btn btn--primary"
            onClick={create}
            disabled={busy || done || !canCreate}
          >
            {(busy || done) && <span className="btn-spin" aria-hidden="true" />}
            {busy ? t('create.creating') : done ? t('create.opening') : t('create.create')}
            {!busy && !done && <ArrowRightIcon />}
          </button>
        </footer>
      </div>
    </div>
  )
}
