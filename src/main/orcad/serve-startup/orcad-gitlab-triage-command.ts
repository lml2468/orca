import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { userInfo } from 'node:os'
import { BotsDbWorkerClient } from '../../bots/db-worker/bots-db-worker-client'
import {
  gitLabTriageBotConfigurations,
  gitLabTriagePreviewProof
} from '../../bots/gitlab-triage/gitlab-triage-bot-config'
import { gitLabIssueTemplates } from '../../bots/gitlab-triage/gitlab-issue-rules'
import { resolveUserDataPath } from '../host-runtime/orcad-app-paths'

const USAGE = `Usage:
  orcad gitlab-triage templates <directory>        Export the Bot's four Issue templates.
  orcad gitlab-triage preview <hook-id> <issue-iid>  Preview a Bot assessment without saving it.
  orcad gitlab-triage results <hook-id>            Read recent Bot assessments.
  orcad gitlab-triage status <hook-id>             Read the Host delivery cursor and backlog.
  orcad gitlab-triage retry <hook-id> <sequence>   Requeue a failed Host delivery.
  orcad gitlab-triage confirm <hook-id> <issue-iid> <stage> <revision>
                                                   Confirm reviewed evidence as the local Host operator.
  orcad gitlab-triage list                         List historical Host project bindings.
  orcad gitlab-triage inbox <hook-id>              Read historical Host deliveries.
  orcad gitlab-triage actions <hook-id>            Read historical Host writeback outcomes.

Bot assignments use ORCA_GITLAB_TRIAGE_BOT_CONFIG. Results use the Host's ORCA_USER_DATA directory.`

async function readTemplate(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return null
    }
    throw error
  }
}

async function exportTemplates(directory: string): Promise<string[]> {
  const target = resolve(directory)
  const templates = gitLabIssueTemplates().map(({ filename, markdown }) => ({
    path: join(target, filename),
    markdown
  }))
  const existing = await Promise.all(templates.map(({ path }) => readTemplate(path)))
  for (const [index, { path, markdown }] of templates.entries()) {
    if (existing[index] !== null && existing[index] !== markdown) {
      throw new Error(`A different template already exists at ${path}`)
    }
  }
  await mkdir(target, { recursive: true })
  for (const [index, { path, markdown }] of templates.entries()) {
    if (existing[index] === null) {
      await writeFile(path, markdown, { flag: 'wx' })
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
    console.log(JSON.stringify(await exportTemplates(hookId)))
    return
  }
  const userDataPath = resolveUserDataPath()
  if (command === 'confirm') {
    const [stage, revision] = args.slice(3)
    const issueIid = Number(iid)
    if (
      args.length !== 5 ||
      !hookId ||
      !iid ||
      !/^[1-9]\d*$/.test(iid) ||
      !Number.isSafeInteger(issueIid) ||
      !stage ||
      !/^[a-z_]{1,64}$/.test(stage) ||
      !revision ||
      !/^[a-f0-9]{64}$/.test(revision)
    ) {
      throw new Error(USAGE)
    }
    const configs = await gitLabTriageBotConfigurations(process.env.ORCA_GITLAB_TRIAGE_BOT_CONFIG)
    const config = configs.find((entry) => entry.hookId === hookId)
    if (!config) {
      throw new Error('Stage confirmation requires a configured Host binding')
    }
    const { readGitLabTriageWitness } =
      await import('../../bots/gitlab-triage/gitlab-triage-feed-client')
    const witness = await readGitLabTriageWitness(config, issueIid, AbortSignal.timeout(38_000))
    if (!witness) {
      throw new Error('The reviewed Issue evidence is no longer visible')
    }
    const worker = BotsDbWorkerClient.forCommand()
    try {
      const confirmed = await worker
        .gitLabTriageBot(userDataPath)
        .confirmStage(config, issueIid, stage, revision, userInfo().username, witness)
      if (!confirmed) {
        throw new Error('The current evidence revision is not awaiting this confirmation')
      }
      console.log(JSON.stringify({ issueIid, stage, revision, confirmed }))
    } finally {
      worker.dispose()
    }
    return
  }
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
    const configs = await gitLabTriageBotConfigurations(process.env.ORCA_GITLAB_TRIAGE_BOT_CONFIG)
    const config = configs.find((entry) => entry.hookId === hookId)
    if (!config) {
      throw new Error('Preview requires the same project binding as the running Host')
    }
    const issueIid = Number(iid)
    const { result } = await client.call('bots.gitlabTriage.preview', {
      hookId,
      issueIid,
      bindingProof: gitLabTriagePreviewProof(config, issueIid)
    })
    console.log(JSON.stringify(result))
    return
  }
  if (command === 'results' && hookId && args.length === 2) {
    const configs = await gitLabTriageBotConfigurations(process.env.ORCA_GITLAB_TRIAGE_BOT_CONFIG)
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
  if ((command === 'status' || command === 'retry') && hookId) {
    const sequence = Number(iid)
    if (
      (command === 'status' && args.length !== 2) ||
      (command === 'retry' &&
        (args.length !== 3 || !iid || !/^[1-9]\d*$/.test(iid) || !Number.isSafeInteger(sequence)))
    ) {
      throw new Error(USAGE)
    }
    const configs = await gitLabTriageBotConfigurations(process.env.ORCA_GITLAB_TRIAGE_BOT_CONFIG)
    const config = configs.find((entry) => entry.hookId === hookId)
    if (!config) {
      throw new Error('Host delivery operations require a configured GitLab Connector binding')
    }
    const worker = BotsDbWorkerClient.forCommand()
    try {
      const queue = worker.gitLabTriageBot(userDataPath)
      const outcome =
        command === 'status'
          ? await queue.deliveryStatus(config)
          : { requeued: await queue.retryDelivery(config, sequence) }
      console.log(JSON.stringify(outcome))
    } finally {
      worker.dispose()
    }
    return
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
