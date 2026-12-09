import { useEffect, useId, useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { useTranslate } from '@/i18n/use-translate'
import { onBotsChanged } from '@/lib/bots-changed-window-event'
import type { OctoBindingView, OctoConnectorApi } from '../../../../shared/bots/octo-connector'

const splitIds = (value: string) => value.split(/[\s,]+/).filter(Boolean)

export function OctoConnectorCard({ api, botId }: { api: OctoConnectorApi; botId: string }) {
  const t = useTranslate()
  const id = useId()
  const [view, setView] = useState<OctoBindingView | null>(null)
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [ready, setReady] = useState(false)
  const [apiUrl, setApiUrl] = useState('')
  const [token, setToken] = useState('')
  const [groupUsers, setGroupUsers] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    let alive = true
    const read = async () => {
      try {
        const binding = await api.status(botId)
        if (alive) {
          setView(binding)
          setReady(true)
        }
      } catch {
        if (alive) {
          setReady(false)
        }
      }
    }
    void read()
    const stop = onBotsChanged(() => void read(), 'local', { botId, kinds: ['settings', 'bot'] })
    return () => {
      alive = false
      stop()
    }
  }, [api, botId])

  function edit() {
    setApiUrl(view?.apiUrl ?? 'https://im.deepminer.com.cn/api')
    setGroupUsers(view?.groupUserIds.join(', ') ?? '')
    setToken('')
    setError('')
    setEditing(true)
  }

  async function act(action: () => Promise<OctoBindingView | null>) {
    setBusy(true)
    setError('')
    try {
      setView(await action())
      setToken('')
      setEditing(false)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message.replace(/^.*Error: /, '') : String(cause))
    }
    setBusy(false)
  }

  function save(event: FormEvent) {
    event.preventDefault()
    void act(() =>
      api.save({
        botId,
        apiUrl,
        token,
        groupUserIds: splitIds(groupUsers)
      })
    )
  }

  if (!ready) {
    return null
  }

  const status = {
    connecting: t('bots.octo.connecting', 'Connecting'),
    recovering: t('bots.octo.recovering', 'Recovering messages'),
    connected: t('bots.octo.connected', 'Connected'),
    offline: t('bots.octo.offline', 'Offline'),
    needs_credentials: t('bots.octo.credentials', 'Check credentials'),
    paused: t('bots.octo.paused', 'Paused')
  }
  return (
    <section className="my-2 space-y-3 rounded-lg border border-border bg-card p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold">{t('bots.octo.title', 'Octo')}</h3>
          {view && (
            <p className="truncate text-xs text-muted-foreground">
              {view.botName} · {view.spaceId}
            </p>
          )}
        </div>
        {view && <Badge variant="outline">{status[view.connection]}</Badge>}
      </div>
      {view && view.uncertainReplies > 0 && (
        <div className="space-y-1 text-xs text-muted-foreground" role="status">
          <p>
            {t(
              'bots.octo.uncertain',
              'Some replies may have been sent. Check the original Octo conversations.'
            )}{' '}
            {view.uncertainReplies}
          </p>
          {view.uncertainReplyLocations.length > 0 && (
            <ul className="space-y-1 font-mono">
              {view.uncertainReplyLocations.map(({ channelId, messageId }) => (
                <li key={JSON.stringify([channelId, messageId])} className="break-all">
                  {channelId}
                  {messageId ? ` · ${messageId}` : ''}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {editing ? (
        <form className="space-y-3" onSubmit={save}>
          <div className="space-y-1">
            <Label htmlFor={`${id}-url`}>{t('bots.octo.apiUrl', 'Octo API URL')}</Label>
            <Input
              id={`${id}-url`}
              type="url"
              required
              value={apiUrl}
              onChange={(event) => setApiUrl(event.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${id}-token`}>{t('bots.octo.token', 'User Bot token')}</Label>
            <Input
              id={`${id}-token`}
              type="password"
              autoComplete="off"
              required={!view}
              placeholder={
                view
                  ? t('bots.octo.keepToken', 'Leave blank to keep the current token')
                  : t('bots.octo.tokenPlaceholder', 'bf_…')
              }
              value={token}
              onChange={(event) => setToken(event.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${id}-group-users`}>
              {t('bots.octo.groupUsers', 'Authorized Octo group user IDs')}
            </Label>
            <Input
              id={`${id}-group-users`}
              aria-describedby={`${id}-group-users-help`}
              value={groupUsers}
              onChange={(event) => setGroupUsers(event.target.value)}
            />
            <p id={`${id}-group-users-help`} className="text-xs text-muted-foreground">
              {t(
                'bots.octo.groupUsersHelp',
                'Only the bot owner can use direct messages. The owner and the users listed here can run the Orca bot (with Full access tool execution by default) by mentioning it in their shared Octo groups and topics. Separate IDs with commas.'
              )}
            </p>
          </div>
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={busy}>
              {t('bots.octo.save', 'Save connection')}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => {
                setEditing(false)
                setToken('')
                setError('')
              }}
            >
              {t('bots.octo.cancel', 'Cancel')}
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={busy} onClick={edit}>
            {view ? t('bots.octo.edit', 'Edit connection') : t('bots.octo.connect', 'Connect Octo')}
          </Button>
          {view && (
            <>
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void act(() => api.pause(botId, !view.paused))}
              >
                {view.paused ? t('bots.octo.resume', 'Resume') : t('bots.octo.pause', 'Pause')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    await api.disconnect(botId)
                    return null
                  })
                }
              >
                {t('bots.octo.disconnect', 'Disconnect')}
              </Button>
            </>
          )}
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </section>
  )
}
