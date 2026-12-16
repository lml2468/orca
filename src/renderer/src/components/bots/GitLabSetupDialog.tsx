import { useId, useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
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
import { gitLabCommand } from '@/lib/bot-gitlab-state'
import type { Bot } from '../../../../shared/bot-types'
import type { GitLabBotView } from '../../../../shared/bots/gitlab-connector'
import { BotAppBrandLogo } from './apps/BotAppBrandLogo'
import { GITLAB_CONNECTOR } from './bot-connectors'

function words(value: string) {
  return [
    ...new Set(
      value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    )
  ]
}

export default function GitLabSetupDialog({
  bot,
  view,
  close
}: {
  bot: Bot
  view?: GitLabBotView
  close: () => void
}) {
  const t = useTranslate()
  const id = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [issues, setIssues] = useState(view?.settings.issues ?? true)
  const [reviews, setReviews] = useState(view?.settings.reviews ?? true)
  const [publish, setPublish] = useState(view?.settings.publish ?? false)
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const data = new FormData(e.currentTarget)
    const get = (name: string) => String(data.get(name) ?? '').trim()
    setBusy(true)
    setError('')
    await gitLabCommand(bot, {
      botId: bot.id,
      action: 'save',
      baseUrl: get('url'),
      token: get('token'),
      project: get('project'),
      expectedId: view?.id ?? null,
      settings: {
        issues,
        reviews,
        publish,
        labels: issues ? words(get('labels')) : [],
        targets: reviews ? words(get('targets')) : []
      }
    })
      .then(close)
      .catch((error: unknown) => {
        setError(
          error instanceof Error
            ? error.message
            : t('bots.gitLabHost.failed', 'Unable to connect to GitLab.')
        )
      })
      .finally(() => setBusy(false))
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
      <DialogContent size="form" surface="security" scrollable busy={busy}>
        <DialogHeader>
          <BotAppBrandLogo app={GITLAB_CONNECTOR} size="lg" />
          <DialogTitle>
            {view
              ? t('bots.gitLabHost.edit', 'GitLab automations')
              : t('bots.gitLabHost.connect', 'Connect GitLab Self-Managed')}
          </DialogTitle>
          <DialogDescription>
            {t(
              'bots.gitLabHost.setup',
              '{{bot}} checks a private project every minute. New issues and merge request diffs go to its model without a mention.',
              { bot: bot.name }
            )}
          </DialogDescription>
        </DialogHeader>
        <form id={id} onSubmit={submit}>
          <fieldset className="space-y-3" disabled={busy}>
            <div className="space-y-1">
              <Label htmlFor={`${id}url`}>{t('bots.gitLabHost.url', 'Instance URL')}</Label>
              <Input
                id={`${id}url`}
                type="url"
                name="url"
                defaultValue={view?.baseUrl}
                required
                readOnly={!!view}
                placeholder={t('bots.gitLabHost.urlExample', 'https://gitlab.example.com')}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${id}project`}>
                {t('bots.gitLabHost.project', 'Project path or ID')}
              </Label>
              <Input
                name="project"
                id={`${id}project`}
                defaultValue={view?.project}
                required
                readOnly={!!view}
                placeholder={t('bots.gitLabHost.pathExample', 'team/platform')}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${id}token`}>{t('bots.gitLabHost.token', 'Polling token')}</Label>
              <Input
                name="token"
                type="password"
                id={`${id}token`}
                autoComplete="new-password"
                required={!view}
                placeholder={
                  view
                    ? t('bots.gitLabHost.keep', 'Leave empty to keep the saved token')
                    : t('bots.gitLabHost.tokenExample', 'glpat-…')
                }
              />
              <p className="text-xs text-muted-foreground">
                {t(
                  'bots.gitLabHost.tokenHint',
                  'Use a read_api project token for polling. Set up glab on the Bot’s execution host for analysis and publishing.'
                )}
              </p>
            </div>
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor={`${id}issues`}>
                {t('bots.gitLabHost.issues', 'Triage new issues')}
              </Label>
              <Switch id={`${id}issues`} checked={issues} onCheckedChange={setIssues} />
            </div>
            {issues && (
              <div className="space-y-1">
                <Label htmlFor={`${id}labels`}>
                  {t('bots.gitLabHost.labels', 'Allowed labels (optional)')}
                </Label>
                <Input
                  name="labels"
                  id={`${id}labels`}
                  defaultValue={view?.settings.labels.join(', ')}
                  placeholder={t('bots.gitLabHost.labelExamples', 'bug, feature, needs-info')}
                />
              </div>
            )}
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor={`${id}reviews`}>
                {t('bots.gitLabHost.reviews', 'Review ready merge requests and new commits')}
              </Label>
              <Switch id={`${id}reviews`} checked={reviews} onCheckedChange={setReviews} />
            </div>
            {reviews && (
              <div className="space-y-1">
                <Label htmlFor={`${id}targets`}>
                  {t('bots.gitLabHost.targets', 'Target branches (empty for all)')}
                </Label>
                <Input
                  name="targets"
                  id={`${id}targets`}
                  defaultValue={view?.settings.targets.join(', ')}
                  placeholder={t('bots.gitLabHost.targetExamples', 'main, release/*')}
                />
              </div>
            )}
            <div className="flex items-center justify-between gap-3">
              <Label htmlFor={`${id}publish`}>
                {t('bots.gitLabHost.publish', 'Publish automatically')}
              </Label>
              <Switch id={`${id}publish`} checked={publish} onCheckedChange={setPublish} />
            </div>
            <p className="text-xs text-muted-foreground">
              {publish
                ? t(
                    'bots.gitLabHost.live',
                    'The project bot can post issue notes, add allowed labels and update its MR review. It cannot approve or merge.'
                  )
                : t(
                    'bots.gitLabHost.previewHint',
                    'Preview only. Results stay in Orca. Enabling publishing later applies to future changes.'
                  )}
            </p>
            {error && (
              <p role="alert" className="break-words text-sm text-destructive">
                {error}
              </p>
            )}
          </fieldset>
        </form>
        <DialogFooter>
          <Button variant="ghost" disabled={busy} onClick={close}>
            {t('bots.gitLabHost.cancel', 'Cancel')}
          </Button>
          <Button type="submit" form={id} disabled={busy || (!issues && !reviews)}>
            {busy
              ? t('bots.gitLabHost.checking', 'Checking…')
              : publish
                ? t('bots.gitLabHost.enable', 'Save and publish')
                : t('bots.gitLabHost.start', 'Save in preview mode')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
