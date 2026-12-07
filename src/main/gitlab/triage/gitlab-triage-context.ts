import { readGitLabIssueSnapshot, type GitLabTriageProject } from './gitlab-project-reads'
import type { GitLabTriagePolicy } from './gitlab-triage-decision'
import type { GitLabTriageEvent } from './gitlab-triage-event'

export async function readGitLabTriageContext(
  project: GitLabTriageProject,
  event: GitLabTriageEvent,
  policy: GitLabTriagePolicy,
  signal: AbortSignal
) {
  const labels = new Set([
    ...Object.values(policy.typeLabels),
    ...policy.areaLabels.map(({ labelId }) => labelId)
  ])
  const input = await readGitLabIssueSnapshot(project, event, signal, false, labels)
  return input.skipped
    ? { skipped: input.skipped }
    : {
        ...input,
        context: { ...input.context, policy }
      }
}
