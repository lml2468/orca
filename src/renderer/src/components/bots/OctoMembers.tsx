import { useId, useState } from 'react'
import { Loader2, Plus, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { nativeChatPermissionModeLabel } from '@/components/native-chat/session/options/controls/native-chat-permission-mode-labels'
import { useTranslate } from '@/i18n/use-translate'
import { refreshOcto } from '@/lib/bot-octo-state'
import {
  agentChatPermissionModes,
  chatAsksNoApprovals,
  savedChatPermissionMode
} from '../../../../shared/agent-launch/permissions/agent-chat-permission-support'
import type { Bot } from '../../../../shared/bot-types'
import type { OctoBindingView, OctoConnectorApi } from '../../../../shared/bots/octo-connector'
import { BotOwnerAvatar } from './bot-connector-people'

export function OctoAccessNote({ bot }: { bot: Bot }) {
  const t = useTranslate()
  const support = agentChatPermissionModes(bot.agent)
  const setting = bot.permissionMode ?? 'full-access'
  const pinned = support ? savedChatPermissionMode(support, setting) : setting
  const mode = nativeChatPermissionModeLabel(
    chatAsksNoApprovals(bot.agent) ? 'full-access' : (pinned ?? setting),
    t
  )
  return (
    <p className="text-xs leading-5 text-muted-foreground">
      {bot.permissionMode
        ? t('bots.octo.locked', 'The bot runs with {{mode}}.', { mode })
        : t(
            'bots.octo.default',
            'New OCTO chats start with {{mode}}. Existing chats keep their own settings.',
            { mode }
          )}
    </p>
  )
}

export function OctoMembers({
  bot,
  api,
  view
}: {
  bot: Bot
  api: OctoConnectorApi
  view: OctoBindingView
}) {
  const t = useTranslate()
  const id = useId()
  const [adding, setAdding] = useState(false)
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { apiUrl, robotId, spaceId, ownerUid, groupUserIds } = view
  const people = [...new Set([ownerUid, ...groupUserIds])]
  const newIds = [...new Set(input.split(/[\s,，]+/).filter(Boolean))].filter(
    (uid) => !people.includes(uid)
  )
  const invalid = newIds.some((uid) => uid.length > 128) || newIds.length + people.length > 201
  const reset = () => {
    setAdding(false)
    setInput('')
    setError('')
  }
  const change = async (add: string[], remove: string[]) => {
    if (busy) {
      return
    }
    setBusy(true)
    setError('')
    try {
      await api.changeMembers({ botId: bot.id, apiUrl, robotId, spaceId, ownerUid, add, remove })
      refreshOcto(bot.id)
      reset()
    } catch {
      setError(
        t('bots.octo.memberError', 'Could not update access. Check the connection and try again.')
      )
    }
    setBusy(false)
  }
  return (
    <div className="min-w-0 space-y-2">
      <ul className="divide-y divide-border">
        {people.map((uid) => {
          const label = t('bots.octo.remove', 'Remove {{uid}}', { uid })
          return (
            <li key={uid} className="flex min-h-9 items-center gap-2 py-1">
              <span className="size-6 shrink-0">
                <BotOwnerAvatar />
              </span>
              <span className="min-w-0 flex-1 text-xs break-all">{uid}</span>
              {uid === ownerUid ? (
                <span className="text-xs text-muted-foreground">
                  {t('bots.octo.owner', 'Owner')}
                </span>
              ) : (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={label}
                      disabled={busy || adding}
                      onClick={() => void change([], [uid])}
                    >
                      <X />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>{label}</TooltipContent>
                </Tooltip>
              )}
            </li>
          )
        })}
      </ul>
      <OctoAccessNote bot={bot} />
      {adding ? (
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault()
            if (!invalid && newIds.length > 0) {
              void change(newIds, [])
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !busy) {
              event.preventDefault()
              reset()
            }
          }}
        >
          <div className="space-y-1">
            <Label htmlFor={id}>{t('bots.octo.groupUsers', 'OCTO user IDs')}</Label>
            <Input
              id={id}
              autoFocus
              value={input}
              disabled={busy}
              aria-invalid={invalid}
              aria-describedby={`${id}-help`}
              onChange={(e) => setInput(e.target.value)}
            />
            <p className="text-xs text-muted-foreground" id={`${id}-help`}>
              {invalid
                ? t('bots.octo.limit', 'Add up to 200 members with IDs of up to 128 characters.')
                : input.trim() && !newIds.length
                  ? t('bots.octo.duplicate', 'These users already have access.')
                  : t(
                      'bots.octo.groupUsersHelp',
                      'Separate IDs with commas. Members can @mention the bot in all shared groups and topics. Only the owner can send direct messages.'
                    )}
            </p>
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" size="xs" disabled={busy} onClick={reset}>
              {t('bots.octo.cancel', 'Cancel')}
            </Button>
            <Button type="submit" size="xs" disabled={busy || !newIds.length || invalid}>
              {busy && <Loader2 className="size-4 animate-spin" />}
              {t('bots.connectors.add', 'Add')}
            </Button>
          </div>
        </form>
      ) : (
        <Button
          variant="ghost"
          size="xs"
          className="-ml-1"
          disabled={busy}
          onClick={() => setAdding(true)}
        >
          {busy ? <Loader2 className="size-4 animate-spin" /> : <Plus />}
          {t('bots.octo.addMembers', 'Add people')}
        </Button>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </div>
  )
}
