import { useId, useState, type FormEvent } from 'react'
import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { useTranslate } from '@/i18n/use-translate'
import { refreshOcto } from '@/lib/bot-octo-state'
import type { Bot } from '../../../../shared/bot-types'
import type { OctoBindingView, OctoConnectorApi } from '../../../../shared/bots/octo-connector'
import { BotAppBrandLogo } from './apps/BotAppBrandLogo'
import { OCTO_CONNECTOR } from './bot-connectors'
import { OctoAccessNote } from './OctoMembers'

export default function OctoSetupDialog({
  bot,
  api,
  view,
  close
}: {
  bot: Bot
  api: OctoConnectorApi
  view?: OctoBindingView
  close: () => void
}) {
  const id = useId()
  const t = useTranslate()
  const [apiUrl, setApiUrl] = useState(view?.apiUrl ?? 'https://im.deepminer.com.cn/api')
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const keep = view?.apiUrl === apiUrl.trim() && view.connection !== 'needs_credentials'
  const invalid = Boolean(token.trim() && !/^bf_[A-Za-z0-9_-]{1,256}$/.test(token.trim()))
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    if (busy || invalid) {
      return
    }
    setBusy(true)
    setError('')
    try {
      await api.save({
        botId: bot.id,
        apiUrl: apiUrl.trim(),
        token: token.trim()
      })
      refreshOcto(bot.id)
      close()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message.replace(/^.*Error: /, '') : String(cause))
    }
    setBusy(false)
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) {
          close()
        }
      }}
    >
      <DialogContent size="form" surface="security" busy={busy}>
        <DialogHeader>
          <BotAppBrandLogo app={OCTO_CONNECTOR} size="lg" />
          <DialogTitle>
            {view ? t('bots.octo.edit', 'Edit connection') : t('bots.octo.connect', 'Connect OCTO')}
          </DialogTitle>
          <DialogDescription>
            {t(
              'bots.octo.setup',
              'Connect {{name}} with an OCTO User Bot token. The system keychain protects your token on this computer.',
              { name: bot.name }
            )}
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-3" id={id} onSubmit={submit}>
          <div className="space-y-1">
            <Label htmlFor={`${id}-url`}>{t('bots.octo.apiUrl', 'OCTO API URL')}</Label>
            <Input
              id={`${id}-url`}
              type="url"
              disabled={busy}
              required
              value={apiUrl}
              onChange={(e) => {
                setApiUrl(e.target.value)
                setError('')
              }}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${id}-token`}>{t('bots.octo.token', 'User Bot token')}</Label>
            <Input
              id={`${id}-token`}
              type="password"
              autoComplete="off"
              required={!keep}
              disabled={busy}
              aria-invalid={invalid}
              aria-describedby={invalid ? `${id}-invalid` : undefined}
              placeholder={
                keep
                  ? t('bots.octo.keepToken', 'Leave blank to keep the current token')
                  : t('bots.octo.tokenPlaceholder', 'bf_…')
              }
              value={token}
              onChange={(e) => {
                setToken(e.target.value)
                setError('')
              }}
            />
            {invalid ? (
              <p id={`${id}-invalid`} className="text-xs text-destructive">
                {t('bots.octo.invalidToken', 'Enter a User Bot token beginning with bf_.')}
              </p>
            ) : null}
          </div>
          <p className="text-xs leading-5 text-muted-foreground">
            {view
              ? t(
                  'bots.octo.replace',
                  'Changing the bot, owner, space or server clears the group member list.'
                )
              : t(
                  'bots.octo.initial',
                  'Only the owner has access at first. Add group members under Who can ask after connecting.'
                )}
          </p>
          <OctoAccessNote bot={bot} />
          {error && (
            <p role="alert" className="text-xs break-words text-destructive">
              {error}
            </p>
          )}
        </form>
        <DialogFooter>
          <Button variant="ghost" onClick={close} disabled={busy}>
            {t('bots.octo.cancel', 'Cancel')}
          </Button>
          <Button
            type="submit"
            form={id}
            disabled={busy || invalid || (!keep && !token.trim()) || !apiUrl.trim()}
          >
            {busy ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                {t('bots.octo.verifying', 'Verifying…')}
              </>
            ) : view ? (
              t('bots.octo.save', 'Save connection')
            ) : (
              t('bots.octo.connect', 'Connect OCTO')
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
