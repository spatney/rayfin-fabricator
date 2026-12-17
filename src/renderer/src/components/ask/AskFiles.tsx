import type { JSX } from 'react'
import type { AskFile } from '@shared/ipc'
import { useTranslation } from '../../i18n'
import { Codicon } from '../icons'
import { Spinner } from '../help/parts'
import { sizeText } from './AskMedia'
import type { PendingFile } from './files'

/** The codicon for a file of this kind and name. */
export function fileIcon(file: Pick<AskFile, 'kind' | 'name'>): string {
  const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
  if (['csv', 'tsv', 'xlsx', 'xls', 'ods'].includes(ext)) return 'table'
  if (['zip', '7z', 'gz', 'tar', 'rar'].includes(ext)) return 'file-zip'
  switch (file.kind) {
    case 'image':
      return 'file-media'
    case 'audio':
      return 'music'
    case 'video':
      return 'device-camera-video'
    case 'pdf':
      return 'file-pdf'
    case 'text':
      return ['json', 'xml', 'yaml', 'yml', 'sql', 'js', 'ts', 'py'].includes(ext)
        ? 'file-code'
        : 'file-text'
    default:
      return 'file'
  }
}

/** What a file is, in a few words: its size, and its pages, slides or sheets. */
function useDetail(): (file: AskFile) => string {
  const { t, i18n } = useTranslation('ask')
  return (file) => {
    const parts =
      file.parts && file.partKind ? t(`files.${file.partKind}`, { count: file.parts }) : null
    return [sizeText(file.size, i18n.language), parts].filter(Boolean).join(' · ')
  }
}

function Thumb({ file }: { file: AskFile }): JSX.Element {
  return file.kind === 'image' && file.url ? (
    <img className="ask-file-thumb" src={file.url} alt="" draggable={false} />
  ) : (
    <span className="ask-file-icon" aria-hidden="true">
      <Codicon name={fileIcon(file)} />
    </span>
  )
}

/** The files waiting in the question box, each with a way to take it off. */
export function PendingFiles({
  files,
  onRemove
}: {
  files: PendingFile[]
  onRemove: (key: string) => void
}): JSX.Element {
  const { t } = useTranslation('ask')
  const detail = useDetail()
  return (
    <ul className="ask-files" aria-label={t('files.label')}>
      {files.map((pending) => (
        <li
          key={pending.key}
          className={`ask-file${pending.busy ? ' is-busy' : ''}`}
          title={pending.busy ? t('files.reading', { name: pending.name }) : pending.name}
        >
          {pending.file && !pending.busy ? (
            <Thumb file={pending.file} />
          ) : (
            <span className="ask-file-icon" aria-hidden="true">
              <Spinner />
            </span>
          )}
          <span className="ask-file-text">
            <span className="ask-file-name">{pending.name}</span>
            <span className="ask-file-detail">
              {pending.file && !pending.busy ? detail(pending.file) : t('files.readingShort')}
            </span>
          </span>
          <button
            type="button"
            className="ask-file-remove"
            onClick={() => onRemove(pending.key)}
            aria-label={t('files.remove', { name: pending.name })}
            title={t('files.remove', { name: pending.name })}
          >
            <Codicon name="close" />
          </button>
        </li>
      ))}
    </ul>
  )
}

/** The files attached to a question that was asked: each opens in the app it opens with. */
export function QuestionFiles({ files }: { files: AskFile[] }): JSX.Element {
  const { t } = useTranslation('ask')
  const detail = useDetail()
  return (
    <ul className="ask-files ask-files--asked" aria-label={t('files.label')}>
      {files.map((file) => (
        <li key={file.id} className="ask-file">
          <button
            type="button"
            className="ask-file-open"
            disabled={!file.url}
            onClick={() =>
              file.url && void window.api.ask.openMedia(file.url, false).catch(() => {})
            }
            title={t('files.open', { name: file.name })}
            aria-label={t('files.open', { name: file.name })}
          >
            <Thumb file={file} />
            <span className="ask-file-text">
              <span className="ask-file-name">{file.name}</span>
              <span className="ask-file-detail">{detail(file)}</span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  )
}
