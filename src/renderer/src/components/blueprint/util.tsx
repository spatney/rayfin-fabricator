import type { StudioProject } from '@shared/ipc'
import { translator } from '../../i18n'
import type { AppIdentityInfo, Identity } from '../../model/architecture'

import type { JSX } from 'react'

/** Who a connection runs as: keys into the `blueprint` catalog. */
export const IDENTITY_LABEL = {
  user: 'identity.user',
  app: 'identity.app',
  key: 'identity.key',
  none: 'identity.none'
} as const satisfies Record<Identity, string>

/** What a part's connections use to sign in, as its port says it: keys into the `blueprint` catalog. */
export const PORT_LABEL = {
  user: 'port.user',
  app: 'port.app',
  key: 'port.key',
  none: 'port.none'
} as const satisfies Record<Identity, string>

/** A port's accessible name, "{{part}}, uses …": keys into the `blueprint` catalog. */
export const PORT_ARIA = {
  user: 'portAria.user',
  app: 'portAria.app',
  key: 'portAria.key',
  none: 'portAria.none'
} as const satisfies Record<Identity, string>

/** The app identity in a few words: who it is, or how it will be decided. */
export function appIdentityName(identity: AppIdentityInfo, published: boolean): string {
  const t = translator('blueprint')
  return identity.who ?? (published ? t('appIdentity.firstPublisher') : t('appIdentity.nextPublisher'))
}

export const IDENTITY_ICON: Record<Identity, string> = { user: 'person', app: 'robot', key: 'key', none: 'globe' }

/** A published app's links: its own address, and its item in the Fabric portal. */
export interface DeployState {
  url?: string
  portalUrl?: string
}

export function deployState(project: StudioProject): DeployState {
  return { url: project.lastDeploy?.url, portalUrl: project.lastDeploy?.portalUrl }
}

export function host(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

/** The Fabric portal this app's tenant uses (it differs in test rings), for links. */
export function portalOrigin(project: StudioProject): string {
  try {
    if (project.lastDeploy?.portalUrl) return new URL(project.lastDeploy.portalUrl).origin
  } catch {
    /* fall through */
  }
  return 'https://app.fabric.microsoft.com'
}

/** A stable hue per name, for marks (the same scheme as the workspace overview). */
export function hueOf(text: string): number {
  let h = 0
  for (const ch of text) h = (h * 31 + ch.charCodeAt(0)) % 360
  return h
}

/** The Fabric workspace the app is published to, as a lowercase id, when known. */
export function appWorkspaceId(project: StudioProject): string | undefined {
  const fromPortal = /\/groups\/([0-9a-f-]{36})/i.exec(project.lastDeploy?.portalUrl ?? '')?.[1]
  if (fromPortal) return fromPortal.toLowerCase()
  const team = project.team
  const ws = team ? team.production?.workspaceId : project.workspace
  return ws && /^[0-9a-f-]{36}$/i.test(ws) ? ws.toLowerCase() : undefined
}

/** Microsoft Fabric's mark, for the zones of things that live in Fabric. */
export function FabricMark({ size = 18 }: { size?: number }): JSX.Element {
  return (
    <svg className="bp-fabric-mark" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true">
      <path d="M6 9.5 16 4l10 5.5-10 5.5Z" fill="#3fcfaf" />
      <path d="M6 15.5 16 21l10-5.5" fill="none" stroke="#1f9d8b" strokeWidth="3" strokeLinejoin="round" />
      <path d="M6 21.5 16 27l10-5.5" fill="none" stroke="#167a70" strokeWidth="3" strokeLinejoin="round" opacity="0.75" />
    </svg>
  )
}
