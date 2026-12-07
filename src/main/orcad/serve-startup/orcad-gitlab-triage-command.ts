import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { BotsDbWorkerClient } from '../../bots/db-worker/bots-db-worker-client'
import { gitLabTriageBotConfigurations } from '../../bots/gitlab-triage/gitlab-triage-bot-config'
import { gitLabIssueTemplates } from '../../bots/gitlab-triage/gitlab-issue-rules'
import { resolveUserDataPath } from '../host-runtime/orcad-app-paths'

const USAGE = `Usage:
  orcad gitlab-triage templates <directory>        Export the Bot's four Issue templates.
  orcad gitlab-triage preview <hook-id> <issue-iid>  Preview a Bot assessment without saving it.
  orcad gitlab-triage results <hook-id>            Read recent Bot assessments.
  orcad gitlab-triage list                         List historical Host project bindings.
  orcad gitlab-triage inbox <hook-id>              Read historical Host deliveries.
  orcad gitlab-triage actions <hook-id>            Read historical Host writeback outcomes.

Bot assignments use ORCA_GITLAB_TRIAGE_BOT_CONFIG. Results use the Host's ORCA_USER_DATA directory.`

function exportTemplates(directory: string): string[] {
  const target = resolve(directory)
  const templates = gitLabIssueTemplates().map(({ filename, markdown }) => ({
    path: join(target, filename),
    markdown
  }))
  for (const { path, markdown } of templates) {
    if (existsSync(path) && readFileSync(path, 'utf8') !== markdown) {
      throw new Error(`A different template already exists at ${path}`)
    }
  }
  mkdirSync(target, { recursive: true })
  for (const { path, markdown } of templates) {
    if (!existsSync(path)) {
      writeFileSync(path, markdown, { flag: 'wx' })
    }
  }
  return templates.map(({ path }) => path)
}

export async function runOrcadGitLabTriageCommand(args: string[]): Promise<void> {
  const [command, hookId, iid] = args
  if (!command || command === '--help') {
    console.log(USAGE)
    return
  }
  if (command === 'templates' && hookId && args.length === 2) {
    console.log(JSON.stringify(exportTemplates(hookId)))
    return
  }
  const userDataPath = resolveUserDataPath()
  if (command === 'preview') {
    if (
      !hookId ||
      !iid ||
      args.length !== 3 ||
      !/^[1-9]\d*$/.test(iid) ||
      !Number.isSafeInteger(Number(iid))
    ) {
      throw new Error('Preview requires a GitLab Connector hook ID and a positive Issue IID')
    }
    const { RuntimeClient } = await import('../../../cli/runtime/client')
    const client = new RuntimeClient(userDataPath, 365_000, null, null)
    const { result } = await client.call('bots.gitlabTriage.preview', {
      hookId,
      issueIid: Number(iid)
    })
    console.log(JSON.stringify(result))
    return
  }
  if (command === 'results' && hookId && args.length === 2) {
    const configs = gitLabTriageBotConfigurations(process.env.ORCA_GITLAB_TRIAGE_BOT_CONFIG)
    const config = configs.find((entry) => entry.hookId === hookId)
    if (config) {
      const worker = BotsDbWorkerClient.forCommand()
      try {
        console.log(JSON.stringify(await worker.gitLabTriageBot(userDataPath).results(config)))
      } finally {
        worker.dispose()
      }
      return
    }
  }
  if (
    !(command === 'list' && args.length === 1) &&
    !(
      (command === 'inbox' || command === 'results' || command === 'actions') &&
      hookId &&
      args.length === 2
    )
  ) {
    throw new Error(USAGE)
  }
  const worker = BotsDbWorkerClient.forCommand()
  const store = worker.gitLabTriage(userDataPath)
  try {
    if (command === 'list') {
      console.log(JSON.stringify(await store.bindings()))
    } else if (hookId && (command === 'inbox' || command === 'results' || command === 'actions')) {
      console.log(JSON.stringify(await store[command](hookId)))
    }
  } finally {
    worker.dispose()
  }
}
