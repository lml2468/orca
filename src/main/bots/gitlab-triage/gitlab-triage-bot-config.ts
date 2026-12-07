import { readFile } from 'node:fs/promises'
import { createHmac } from 'node:crypto'
import { isIP } from 'node:net'
import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { GITLAB_PROJECT_FEED_PATH } from '../../gitlab/triage/gitlab-project-contract'
import { gitLabTriagePolicy } from '../../gitlab/triage/gitlab-triage-decision'

const configuration = lazyZodSchema(() =>
  z
    .array(
      z.strictObject({
        botId: z.string().min(1).max(128),
        connectorUrl: z.url(),
        hookId: z.string().regex(/^[a-zA-Z0-9_-]{22}$/),
        projectId: z.number().int().positive(),
        consumerToken: z.string().regex(/^[!-~]{32,512}$/),
        modelUrl: z.string().optional(),
        model: z.string().optional(),
        policy: gitLabTriagePolicy.pick({ typeLabels: true, areaLabels: true }).default({
          typeLabels: {},
          areaLabels: []
        })
      })
    )
    .max(100)
)

export async function gitLabTriageBotConfigurations(path: string | undefined) {
  if (!path) {
    return []
  }
  if (!isAbsolute(path)) {
    throw new Error('ORCA_GITLAB_TRIAGE_BOT_CONFIG must be an absolute path')
  }
  const raw: unknown = JSON.parse(await readFile(path, 'utf8'))
  const result = configuration.safeParse(raw)
  if (!result.success) {
    throw new Error('Invalid GitLab triage Bot configuration')
  }
  const hooks = new Set<string>()
  return result.data.map((entry) => {
    const url = new URL(entry.connectorUrl)
    const loopback =
      url.hostname === '[::1]' || (isIP(url.hostname) === 4 && url.hostname.startsWith('127.'))
    if (
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      throw new Error('GitLab Connector URL must use HTTPS or loopback HTTP, without credentials')
    }
    if (hooks.has(entry.hookId)) {
      throw new Error('A GitLab project feed can be assigned to only one Bot on this Host')
    }
    hooks.add(entry.hookId)
    if (entry.model !== undefined || entry.modelUrl !== undefined) {
      console.warn('Legacy GitLab triage model settings are ignored. Configure the bound Orca Bot.')
    }
    return {
      botId: entry.botId,
      hookId: entry.hookId,
      projectId: entry.projectId,
      consumerToken: entry.consumerToken,
      feedUrl: `${url.href.replace(/\/+$/, '')}${GITLAB_PROJECT_FEED_PATH}${entry.hookId}`,
      policy: gitLabTriagePolicy.parse({ ...entry.policy, mode: 'dry_run' })
    }
  })
}

export type GitLabTriageBotConfig = Awaited<
  ReturnType<typeof gitLabTriageBotConfigurations>
>[number]

export function gitLabTriagePreviewProof(config: GitLabTriageBotConfig, issueIid: number): string {
  return createHmac('sha256', config.consumerToken)
    .update(`${config.hookId}:${issueIid}`)
    .digest('hex')
}
