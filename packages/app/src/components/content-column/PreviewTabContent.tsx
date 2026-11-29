import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { previewTabSource } from '@/lib/tabs/preview-tabs'
import { dirnameOf } from '@/lib/fs-path'
import { Message, MessageResponse } from '@/packages/ai/message'

/**
 * Body of a `preview` tab: a chat markdown file rendered as prose, or an html
 * file in a sandboxed frame. Moved here from the chat's own reading panel,
 * which the content column replaces.
 */
export function PreviewTabContent({ target }: { target: string }) {
  const { t } = useTranslation()
  const source = previewTabSource(target)
  const [body, setBody] = React.useState('')
  const [loading, setLoading] = React.useState(false)
  const [failed, setFailed] = React.useState(false)

  React.useEffect(() => {
    if (!source) {
      setFailed(true)
      return
    }
    if (source.text != null) {
      setBody(source.text)
      setFailed(false)
      setLoading(false)
      return
    }
    if (!source.path) {
      setBody('')
      setFailed(true)
      return
    }
    let cancelled = false
    setFailed(false)
    setLoading(true)
    void import('@tauri-apps/plugin-fs')
      .then(({ readTextFile }) => readTextFile(source.path!))
      .then((text) => {
        if (!cancelled) {
          setBody(text)
          setLoading(false)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFailed(true)
          setLoading(false)
        }
      })
    return () => {
      cancelled = true
    }
  }, [source])

  if (failed) {
    return (
      <p className="p-4 text-[13px] text-muted-foreground">
        {t('chat.fileOpen.readFailed', '读不到这个文件')}
      </p>
    )
  }

  if (source?.kind === 'html') {
    return (
      <iframe
        title={source.name}
        className="h-full w-full border-0 bg-white"
        sandbox=""
        srcDoc={body}
      />
    )
  }

  const imageBasePath = source?.path ? dirnameOf(source.path) : undefined

  return (
    // data-chat-preview: links + right-click menu (ChatFileMenuHost); selectable text (globals.css).
    <div className="h-full overflow-auto bg-background" data-chat-preview>
      <article className="mx-auto w-full max-w-[760px] px-6 py-8">
        {loading && !body ? (
          <p className="text-[13px] text-faint">{t('common.loading', '加载中…')}</p>
        ) : (
          <Message from="assistant" basePath={imageBasePath} className="block w-full min-w-0">
            <MessageResponse className="w-full min-w-0">{body}</MessageResponse>
          </Message>
        )}
      </article>
    </div>
  )
}