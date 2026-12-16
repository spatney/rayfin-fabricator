import type { JSX } from 'react'
import type { ChatDataRef, ChatModelRef, DataUse } from '@shared/ipc'
import { kindOfItem, usesOf, type DataSource } from '@renderer/fabricData'
import { keyOf, logoModel, type ModelSource } from '@renderer/foundryModels'
import { translator, useTranslation } from '../../i18n'
import { CloseIcon, Codicon } from '../icons'
import { ModelLogo } from '../models/ModelLogo'

/** The badge a semantic model's chip carries for its uses: none for DAX alone. */
function usesBadge(uses: readonly DataUse[] | undefined): string | null {
  if (!uses?.includes('questions')) return null
  const t = translator('chat')
  return uses.includes('dax') ? t('dataTray.daxAndIq') : t('dataTray.fabricIq')
}

/**
 * The Fabric data and AI models waiting in the composer: one chip per item (its
 * kind, name and workspace) and per model (its maker, deployment and resource).
 * Sent with the next message, which asks Copilot to add each one. A chip opens
 * Add data and AI on its tab to change the picks; × drops it.
 */
export function DataTray({
  sources,
  models = [],
  onOpen,
  onRemove,
  onRemoveModel
}: {
  sources: readonly DataSource[]
  models?: readonly ModelSource[]
  /** Open Add data and AI: on AI models with a model's key, else on Fabric data. */
  onOpen: (model?: string) => void
  onRemove: (itemId: string) => void
  onRemoveModel?: (key: string) => void
}): JSX.Element | null {
  const { t } = useTranslation('chat')
  if (sources.length === 0 && models.length === 0) return null
  return (
    <ul className="data-tray" aria-label={t('dataTray.toAdd')}>
      {sources.map((s) => {
        const kind = kindOfItem(s.item.type)
        const badge = usesBadge(usesOf(s))
        return (
          <li key={s.item.id} className="data-chip">
            <button
              type="button"
              className="data-chip-main"
              onClick={() => onOpen()}
              title={t('dataTray.chipTitle', {
                kind: kind?.label ?? t('dataTray.data'),
                workspace: s.workspaceName
              })}
            >
              <Codicon name={kind?.icon ?? 'database'} className="data-chip-ico" />
              <span className="data-chip-name">{s.item.name}</span>
              {badge && <span className="data-chip-badge">{badge}</span>}
              <span className="data-chip-ws">{s.workspaceName}</span>
            </button>
            <button
              type="button"
              className="data-chip-x"
              onClick={() => onRemove(s.item.id)}
              aria-label={t('tray.removeItem', { name: s.item.name })}
              title={t('actions.remove')}
            >
              <CloseIcon />
            </button>
          </li>
        )
      })}
      {models.map((m) => {
        const key = keyOf(m)
        return (
          <li key={key} className="data-chip">
            <button
              type="button"
              className="data-chip-main"
              onClick={() => onOpen(key)}
              title={t('dataTray.modelTitle', {
                model: m.deployment.model,
                resource: m.resource.name
              })}
            >
              <ModelLogo model={logoModel(m.deployment)} className="data-chip-ico" />
              <span className="data-chip-name">{m.deployment.name}</span>
              {m.auth === 'key' && (
                <span className="data-chip-badge" title={t('dataTray.keyTitle')}>
                  {t('dataTray.key')}
                </span>
              )}
              <span className="data-chip-ws">{m.resource.name}</span>
            </button>
            {onRemoveModel && (
              <button
                type="button"
                className="data-chip-x"
                onClick={() => onRemoveModel(key)}
                aria-label={t('tray.removeItem', { name: m.deployment.name })}
                title={t('actions.remove')}
              >
                <CloseIcon />
              </button>
            )}
          </li>
        )
      })}
    </ul>
  )
}

/** The Fabric data and AI models a sent message asked Copilot to add, as chips in the transcript. */
export function SentData({
  data = [],
  models = []
}: {
  data?: readonly ChatDataRef[]
  models?: readonly ChatModelRef[]
}): JSX.Element {
  const { t } = useTranslation('chat')
  return (
    <ul
      className="msg-data"
      aria-label={models.length > 0 ? t('dataTray.sentAll') : t('dataTray.sent')}
    >
      {data.map((d, i) => {
        const kind = kindOfItem(d.type)
        const badge = usesBadge(d.uses)
        return (
          <li
            key={`d${i}`}
            className="data-chip data-chip--sent"
            title={t('dataTray.sentTitle', {
              kind: kind?.label ?? t('dataTray.data'),
              workspace: d.workspace
            })}
          >
            <Codicon name={kind?.icon ?? 'database'} className="data-chip-ico" />
            <span className="data-chip-name">{d.name}</span>
            {badge && <span className="data-chip-badge">{badge}</span>}
            <span className="data-chip-ws">{d.workspace}</span>
          </li>
        )
      })}
      {models.map((m, i) => (
        <li
          key={`m${i}`}
          className="data-chip data-chip--sent"
          title={t('dataTray.sentModelTitle', { model: m.model, resource: m.resource })}
        >
          <ModelLogo model={{ id: m.model, vendor: m.format }} className="data-chip-ico" />
          <span className="data-chip-name">{m.deployment}</span>
          {m.key && <span className="data-chip-badge">{t('dataTray.key')}</span>}
          <span className="data-chip-ws">{m.resource}</span>
        </li>
      ))}
    </ul>
  )
}
