import { useId, type JSX } from 'react'
import type { FabricDeployment } from '@shared/ipc'
import { useTranslation } from '../../i18n'
import { useToast } from '../../toast'
import { Codicon } from '../icons'
import { failure, pipelineSummary, sameApp, underWay } from './model'
import type { PipelineControl } from './Pipelines'

export function PublishWith({
  control,
  apps,
  active,
  disabled,
  close
}: {
  control: PipelineControl
  apps: FabricDeployment[]
  active: string
  disabled: boolean
  close: () => void
}): JSX.Element {
  const { t } = useTranslation('pipelines')
  const toast = useToast()
  const name = useId()
  const { data, selecting } = control
  const locked = disabled || selecting || underWay(control.run)
  const saved = data?.saved ?? []
  const required = saved.find(({ plan }) => plan.id === data?.activeRoute)
  const missing =
    data?.selectedId && !data.error && !saved.some(({ plan }) => plan.id === data.selectedId)

  function choose(id: string | null): void {
    void control.select(id).catch((reason) => {
      toast.error(failure(reason), { title: t('title') })
    })
  }

  return (
    <div className="dep-sec pipe-menu">
      {(!!saved.length || missing) && (
        <>
          <span className="dep-sec-title">{t('publishWith')}</span>
          <div role="radiogroup" aria-label={t('publishWith')} className="dep-list">
            <label className="dep-row">
              <input
                type="radio"
                name={name}
                disabled={locked}
                checked={!data?.selectedId}
                onChange={() => choose(null)}
              />
              <span className="dep-row-main">
                <span className="dep-row-name">{t('activeApp')}</span>
                <span className="dep-row-sub">
                  {active}
                  {required && ` · ${t('via', { name: required.plan.name })}`}
                </span>
              </span>
            </label>
            {saved.map(({ plan }) => {
              const detail = pipelineSummary(plan, (app) => {
                const copy = apps.find(
                  (a) =>
                    a.workspaceId &&
                    a.itemId &&
                    sameApp(app, { workspaceId: a.workspaceId, itemId: a.itemId })
                )
                return copy?.name || copy?.workspaceName
              })
              const edit = t('editNamed', { name: plan.name })
              return (
                <div className="dep-row" key={plan.id}>
                  <label className="dep-row" title={`${plan.name} · ${detail}`}>
                    <input
                      type="radio"
                      name={name}
                      disabled={locked || !!control.error}
                      checked={data?.selectedId === plan.id}
                      onChange={() => choose(plan.id)}
                    />
                    <span className="dep-row-main">
                      <span className="dep-row-name">{plan.name}</span>
                      <span className="dep-row-sub">{detail}</span>
                    </span>
                  </label>
                  <button
                    className="dep-ico"
                    type="button"
                    aria-label={edit}
                    title={edit}
                    onClick={() => {
                      close()
                      control.open({ id: plan.id })
                    }}
                  >
                    <Codicon name="edit" />
                  </button>
                </div>
              )
            })}
          </div>
          {missing ? (
            <span role="alert">{t('missing')}</span>
          ) : (
            (data?.selectedId || required) && (
              <span className="dep-toggle-hint">{t('publishHint')}</span>
            )
          )}
        </>
      )}
      <div className="pipe-menu-actions">
        <button
          type="button"
          className="dep-new"
          onClick={() => {
            close()
            control.open('new')
          }}
        >
          <Codicon name="add" />
          {t('new')}…
        </button>
        <button
          type="button"
          className="dep-new"
          onClick={() => {
            close()
            control.open('history')
          }}
        >
          <Codicon name="history" />
          {t('history')}
        </button>
      </div>
    </div>
  )
}
