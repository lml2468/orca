import { useState } from 'react'
import { toast } from 'sonner'
import { useConfirmationDialog } from '@/components/dismiss/confirmation/confirmation-dialog-context'
import { Button } from '@/components/ui/button'
import { getIntlLocale } from '@/i18n/i18n'
import { useTranslate } from '@/i18n/use-translate'
import { gitLabCommand } from '@/lib/bot-gitlab-state'
import type { Bot } from '../../../../shared/bot-types'
import type { GitLabBotView } from '../../../../shared/bots/gitlab-connector'
import { BotAppBrandLogo } from './apps/BotAppBrandLogo'
import { BotConnectorRowFrame } from './BotConnectorRow'
import { BotConnectorSection } from './bot-connector-people'
import type { BotConnectorTitle } from './bot-connector-titles'
import { GITLAB_CONNECTOR } from './bot-connectors'
import GitLabSetupDialog from './GitLabSetupDialog'

export function GitLabConnectorCard({
  bot,
  view,
  title
}: {
  bot: Bot
  view: GitLabBotView
  title: BotConnectorTitle
}) {
  const t = useTranslate()
  const confirm = useConfirmationDialog()
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const remove = t('bots.gitLabHost.disconnect', 'Disconnect')
  const edit = t('bots.gitLabHost.edit', 'GitLab automations')
  const act = async (action: 'pause' | 'resume' | 'sync' | 'disconnect') => {
    if (
      action === 'disconnect' &&
      !(await confirm({
        title: t('bots.gitLabHost.confirm', 'Disconnect {{project}}?', { project: view.project }),
        description: t(
          'bots.gitLabHost.forget',
          'Remove this connection, its encrypted token and local run history. Existing GitLab comments and labels are kept.'
        ),
        confirmLabel: remove,
        confirmVariant: 'destructive'
      }))
    ) {
      return
    }
    setBusy(true)
    try {
      await gitLabCommand(bot, { botId: bot.id, action, expectedId: view.id })
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t('bots.gitLabHost.failed', 'Unable to connect to GitLab.')
      )
    } finally {
      setBusy(false)
    }
  }
  const states = {
    published: t('bots.gitLabHost.published', 'Published'),
    preview: t('bots.gitLabHost.preview', 'Preview'),
    skipped: t('bots.gitLabHost.skipped', 'Skipped'),
    failed: t('bots.gitLabHost.retry', 'Retry pending'),
    uncertain: t('bots.gitLabHost.uncertain', 'Check delivery')
  }
  const status = view.paused
    ? t('bots.gitLabHost.paused', 'Paused')
    : view.error
      ? t('bots.gitLabHost.attention', 'Check connection')
      : view.running
        ? t('bots.gitLabHost.running', 'Checking project…')
        : view.settings.publish
          ? t('bots.gitLabHost.active', 'Publishing')
          : states.preview
  return (
    <>
      <BotConnectorRowFrame
        icon={null}
        logo={<BotAppBrandLogo app={GITLAB_CONNECTOR} />}
        name={title}
        description={view.project}
        status={{
          label: status,
          tone: view.error ? 'attention' : view.paused ? 'neutral' : 'connected'
        }}
        checking={busy}
        fix={view.error ? { label: edit, onClick: () => setEditing(true) } : null}
        actions={{
          update: { label: edit, onClick: () => setEditing(true) },
          remove: { label: remove, onSelect: () => void act('disconnect'), disabled: busy }
        }}
        narrowSpans
      >
        <BotConnectorSection title={edit}>
          <div className="space-y-2 break-words text-xs">
            <p>
              {view.baseUrl} · @{view.username}
            </p>
            <p>
              {[
                view.settings.issues && t('bots.gitLabHost.issues', 'Triage new issues'),
                view.settings.reviews &&
                  t('bots.gitLabHost.reviews', 'Review ready merge requests and new commits')
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
            <p className="text-muted-foreground">
              {t('bots.gitLabHost.last', 'Last sync {{time}} · Queued {{number}}', {
                time: view.lastSync ? new Date(view.lastSync).toLocaleString(getIntlLocale()) : '—',
                number: view.queued
              })}
            </p>
            {view.error && (
              <p role="status" className="text-destructive">
                {view.error}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={busy || view.running || view.paused || bot.paused}
                onClick={() => void act('sync')}
              >
                {t('bots.gitLabHost.sync', 'Sync now')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void act(view.paused ? 'resume' : 'pause')}
              >
                {view.paused
                  ? t('bots.gitLabHost.resume', 'Resume')
                  : t('bots.gitLabHost.pause', 'Pause')}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setEditing(true)}>
                {t('bots.gitLabHost.manage', 'Edit rules')}
              </Button>
            </div>
          </div>
        </BotConnectorSection>
        {view.history.length > 0 && (
          <BotConnectorSection title={t('bots.gitLabHost.history', 'Recent runs')}>
            {view.history.map((row) => (
              <details className="py-1 text-xs" key={row.id}>
                <summary className="cursor-pointer">
                  {row.kind === 'mr' ? '!' : '#'}
                  {row.iid} · {states[row.state]} ·{' '}
                  {new Date(row.at).toLocaleString(getIntlLocale())}
                </summary>
                <p className="mt-2 whitespace-pre-wrap break-words">{row.detail}</p>
              </details>
            ))}
          </BotConnectorSection>
        )}
      </BotConnectorRowFrame>
      {editing && <GitLabSetupDialog bot={bot} view={view} close={() => setEditing(false)} />}
    </>
  )
}
