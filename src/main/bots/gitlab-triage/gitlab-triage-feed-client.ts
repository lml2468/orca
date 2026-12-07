import { gitLabFeedSnapshot } from '../../gitlab/triage/gitlab-project-contract'
import type { GitLabTriageBotConfig } from './gitlab-triage-bot-config'

export class ConnectorReadError extends Error {
  constructor(readonly status: number) {
    super(`Connector read returned HTTP ${status}`)
  }
}

export async function readGitLabFeed(
  config: GitLabTriageBotConfig,
  route: string,
  signal: AbortSignal
) {
  const response = await fetch(`${config.feedUrl}/${route}`, {
    headers: { Authorization: `Bearer ${config.consumerToken}` },
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(38_000)])
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new ConnectorReadError(response.status)
  }
  const body: unknown = await response.json()
  return body
}

export function assertProject(
  config: GitLabTriageBotConfig,
  result: { streamId: string; projectId: number }
): void {
  if (result.streamId !== config.hookId || result.projectId !== config.projectId) {
    throw new Error('Connector returned data from another project')
  }
}

export async function readGitLabTriageWitness(
  config: GitLabTriageBotConfig,
  issueIid: number,
  signal: AbortSignal
): Promise<string | null> {
  const result = gitLabFeedSnapshot.parse(
    await readGitLabFeed(config, `issues/${issueIid}`, signal)
  )
  assertProject(config, result)
  return 'skipped' in result.evidence || result.evidence.context.issue.iid !== issueIid
    ? null
    : result.evidence.witness
}
