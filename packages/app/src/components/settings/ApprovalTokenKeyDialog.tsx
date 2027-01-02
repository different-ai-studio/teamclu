import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Copy, RefreshCw } from 'lucide-react'
import { toast } from 'sonner'
import { getBackend } from '@/lib/backend'
import type { ApprovalConnection } from '@/lib/backend/cloud-api/approvals'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'

/**
 * The public key of a business connection: shown for the admin to hand to the
 * business system, and replaced from here. The private half never reaches a
 * client.
 */
export function ApprovalTokenKeyDialog({
  teamId,
  connection,
  open,
  onOpenChange,
  onRotated,
}: {
  teamId: string
  connection: ApprovalConnection | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onRotated: (next: ApprovalConnection) => void
}) {
  const { t } = useTranslation()
  const [busy, setBusy] = React.useState(false)
  const [confirming, setConfirming] = React.useState(false)
  const keyField = React.useRef<HTMLTextAreaElement>(null)
  const copyButton = React.useRef<HTMLButtonElement>(null)
  const name = connection?.name ?? ''
  const publicKey = connection?.signingPublicKey ?? ''

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(publicKey)
      toast.success(t('settings.approvalActions.keyCopied', '公钥已复制'))
    } catch {
      // Focusing the field selects the key, so the keyboard shortcut still copies it.
      keyField.current?.focus()
      toast.error(t('settings.approvalActions.keyCopyFailed', '复制失败，公钥已选中，请手动复制'))
    }
  }

  const rotate = async () => {
    if (!connection) return
    setBusy(true)
    try {
      onRotated(await getBackend().approvals.rotateConnectionKey(teamId, connection.id))
      toast.success(t('settings.approvalActions.keyRotated', '密钥已更换，请把新公钥交给业务系统'))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          className="sm:max-w-lg"
          onOpenAutoFocus={(e) => {
            // Start on the action people come for, not inside a read-only field.
            e.preventDefault()
            copyButton.current?.focus()
          }}
        >
          <DialogHeader>
            <DialogTitle>{t('settings.approvalActions.keyTitle', '“{{name}}”的公钥', { name })}</DialogTitle>
            <DialogDescription>
              {t(
                'settings.approvalActions.keyHint',
                '把公钥交给业务系统的开发，用来验证每个请求带的身份凭证。公钥可以公开；私钥只保存在云端，不会显示。',
              )}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-2">
            <label className="block space-y-1">
              <span className="text-[11.5px] text-muted-foreground">{t('settings.approvalActions.keyId', '密钥编号')}</span>
              <Input
                readOnly
                aria-label={t('settings.approvalActions.keyId', '密钥编号')}
                className="font-mono text-[12px]"
                value={connection?.signingKeyId ?? ''}
              />
            </label>
            <label className="block space-y-1">
              <span className="text-[11.5px] text-muted-foreground">{t('settings.approvalActions.publicKey', '公钥（ES256，PEM）')}</span>
              <textarea
                ref={keyField}
                readOnly
                aria-label={t('settings.approvalActions.publicKey', '公钥（ES256，PEM）')}
                className="min-h-24 w-full resize-y rounded-lg border border-border bg-paper px-3 py-2 font-mono text-[11px]"
                spellCheck={false}
                value={publicKey}
                onFocus={(e) => e.currentTarget.select()}
              />
            </label>
          </div>
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={busy || !connection} onClick={() => setConfirming(true)}>
              <RefreshCw className="h-3.5 w-3.5" />
              {t('settings.approvalActions.rotateKey', '更换密钥')}
            </Button>
            <Button ref={copyButton} type="button" disabled={busy || !publicKey} onClick={() => void copy()}>
              <Copy className="h-3.5 w-3.5" />
              {t('settings.approvalActions.copyKey', '复制公钥')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={confirming} onOpenChange={setConfirming}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('settings.approvalActions.rotateTitle', '更换“{{name}}”的密钥？', { name })}</AlertDialogTitle>
            <AlertDialogDescription>
              {t(
                'settings.approvalActions.rotateHint',
                '更换后旧密钥立即停用。业务系统换上新公钥之前，通过这个连接发出的请求都会被它拒绝。请先和业务方约好时间。',
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('common.cancel', '取消')}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void rotate()}>
              {t('settings.approvalActions.rotateKey', '更换密钥')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
