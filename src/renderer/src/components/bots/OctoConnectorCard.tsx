import { useState } from 'react'
import { toast } from 'sonner'
import { useConfirmationDialog } from '@/components/dismiss/confirmation/confirmation-dialog-context'
import { Button } from '@/components/ui/button'
import { useTranslate } from '@/i18n/use-translate'
import { refreshOcto } from '@/lib/bot-octo-state'
import type { Bot } from '../../../../shared/bot-types'
import type { OctoBindingView, OctoConnectorApi } from '../../../../shared/bots/octo-connector'
import { BotAppBrandLogo } from './apps/BotAppBrandLogo'
import { BotConnectorRowFrame } from './BotConnectorRow'
import { BotConnectorNotice } from './BotConnectorNotice'
import { BotConnectorSection } from './bot-connector-people'
import type { BotConnectorTitle } from './bot-connector-titles'
import { OCTO_CONNECTOR } from './bot-connectors'
import { OctoMembers } from './OctoMembers'
import OctoSetupDialog from './OctoSetupDialog'

export function OctoConnectorCard({
  api,
  bot,
  view,
  title
}: {
  api: OctoConnectorApi
  bot: Bot
  view: OctoBindingView
  title: BotConnectorTitle
}) {
  const t = useTranslate()
  const confirm = useConfirmationDialog()
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const status = {
    connecting: t('bots.octo.connecting', 'Connecting'),
    recovering: t('bots.octo.recovering', 'Recovering messages'),
    connected: t('bots.octo.connected', 'Connected'),
    offline: t('bots.octo.offline', 'Offline'),
    needs_credentials: t('bots.octo.credentials', 'Check credentials'),
    paused: t('bots.octo.paused', 'Paused')
  }
  const credentials = view.connection === 'needs_credentials'
  const uncertain = view.uncertainReplies > 0
  const edit = t('bots.octo.edit', 'Edit connection')
  const disconnect = t('bots.octo.disconnect', 'Disconnect')
  const action = async (remove: boolean) => {
    if (busy) {
      return
    }
    if (
      remove &&
      !(await confirm({
        title: t('bots.octo.confirmTitle', 'Disconnect {{name}} from OCTO?', { name: bot.name }),
        description: t(
          'bots.octo.confirmNote',
          'This removes the saved connection and its member list from this computer. Messages in OCTO stay in place.'
        ),
        confirmLabel: disconnect,
        confirmVariant: 'destructive'
      }))
    ) {
      return
    }
    setBusy(true)
    try {
      await (remove ? api.disconnect(bot.id) : api.pause(bot.id, !view.paused))
      refreshOcto(bot.id)
    } catch {
      toast.error(t('bots.octo.updateError', 'Could not update the OCTO connection. Try again.'))
    }
    setBusy(false)
  }

  return (
    <>
      <BotConnectorRowFrame
        icon={null}
        logo={<BotAppBrandLogo app={OCTO_CONNECTOR} />}
        name={title}
        description={view.spaceId}
        status={{
          label:
            uncertain && !credentials
              ? t('bots.octo.shortCheck', 'Check replies')
              : status[view.connection],
          tone:
            credentials || uncertain
              ? 'attention'
              : view.connection === 'connected'
                ? 'connected'
                : 'neutral'
        }}
        checking={busy || view.connection === 'connecting' || view.connection === 'recovering'}
        fix={
          credentials
            ? {
                label: t('bots.octo.reconnect', 'Reconnect'),
                onClick: () => setEditing(true),
                disabled: busy
              }
            : null
        }
        actions={{
          update: { label: edit, onClick: () => setEditing(true) },
          remove: { label: disconnect, onSelect: () => void action(true), disabled: busy }
        }}
        narrowSpans
      >
        {uncertain && (
          <BotConnectorNotice>
            <p role="status">
              {t(
                'bots.octo.uncertain',
                'Check {{count}} replies in the original OCTO conversations before sending again.',
                {
                  count: view.uncertainReplies,
                  defaultValue_one:
                    'Check one reply in the original OCTO conversation before sending again.'
                }
              )}
            </p>
            <ul className="mt-1 space-y-1 font-mono">
              {view.uncertainReplyLocations.map(({ channelId, messageId }) => (
                <li key={JSON.stringify([channelId, messageId])} className="break-all">
                  {channelId}
                  {messageId ? ` · ${messageId}` : ''}
                </li>
              ))}
            </ul>
          </BotConnectorNotice>
        )}
        <BotConnectorSection title={t('bots.connector.howToAsk', 'How to ask')}>
          <p className="text-xs leading-5 text-muted-foreground">
            {t(
              'bots.octo.how',
              'Mention @{{name}} in a shared group or topic. Only the owner can send direct messages.',
              { name: view.botName || view.robotId }
            )}
          </p>
        </BotConnectorSection>
        <BotConnectorSection
          title={t('bots.octo.people', 'Who can ask')}
          count={new Set([view.ownerUid, ...view.groupUserIds]).size}
        >
          <OctoMembers key={view.robotId} bot={bot} api={api} view={view} />
        </BotConnectorSection>
        <BotConnectorSection title={t('bots.octo.connection', 'Connection')}>
          <div className="space-y-2">
            <p className="text-xs break-all text-muted-foreground">{view.apiUrl}</p>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="xs" disabled={busy} onClick={() => setEditing(true)}>
                {edit}
              </Button>
              <Button
                variant="outline"
                size="xs"
                disabled={busy}
                onClick={() => void action(false)}
              >
                {view.paused ? t('bots.octo.resume', 'Resume') : t('bots.octo.pause', 'Pause')}
              </Button>
            </div>
          </div>
        </BotConnectorSection>
      </BotConnectorRowFrame>
      {editing && (
        <OctoSetupDialog bot={bot} api={api} view={view} close={() => setEditing(false)} />
      )}
    </>
  )
}
