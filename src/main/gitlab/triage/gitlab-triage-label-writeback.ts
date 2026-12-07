import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import {
  GitLabTriageReadError,
  gitLabTriageProjectReader,
  readGitLabTriageJson
} from './gitlab-project-reads'
import { gitLabTriageRequest } from './gitlab-project-write-request'
import type { GitLabTriageAction } from './gitlab-triage-writeback-store'

type Project = GitLabTriageAction & { token: string }

const workItemLabels = lazyZodSchema(() =>
  z.object({
    data: z.object({
      workItem: z.object({
        id: z.string(),
        iid: z.string(),
        project: z.object({ id: z.string() }),
        widgets: z.array(
          z.object({
            __typename: z.string(),
            labels: z
              .object({
                nodes: z.array(z.object({ id: z.string(), title: z.string() })),
                pageInfo: z.object({ hasNextPage: z.boolean() })
              })
              .optional()
          })
        )
      })
    })
  })
)
const projectLabel = lazyZodSchema(() =>
  z.object({
    id: z.number(),
    name: z.string(),
    is_project_label: z.boolean(),
    archived: z.boolean().optional()
  })
)
const ids = lazyZodSchema(() => z.array(z.number()))
const labelTarget = lazyZodSchema(() => z.object({ itemId: z.string(), labelId: z.string() }))
const issueLabelsQuery = `
query OrcaIssueLabels($id: WorkItemID!) {
  workItem(id: $id) {
    id iid project { id }
    widgets {
      __typename
      ... on WorkItemWidgetLabels {
        labels(first: 100) { nodes { id title } pageInfo { hasNextPage } }
      }
    }
  }
}
`
const addLabelMutation = `
mutation OrcaAddIssueLabel($id: WorkItemID!, $labels: [LabelID!]!) {
  workItemUpdate(input: {id: $id, labelsWidget: {addLabelIds: $labels}}) {
    errors
  }
}
`

async function readGitLabIssueLabelIds(project: Project, id: string, signal: AbortSignal) {
  const response = await gitLabTriageRequest(project, 'graphql', signal, {
    method: 'POST',
    body: { query: issueLabelsQuery, variables: { id } }
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new GitLabTriageReadError(response.status)
  }
  const { data } = workItemLabels.parse(await response.json())
  const workItem = data.workItem
  const labels = workItem.widgets.find(
    (widget) => widget.__typename === 'WorkItemWidgetLabels'
  )?.labels
  if (
    workItem.id !== id ||
    workItem.iid !== String(project.issueIid) ||
    workItem.project.id !== `gid://gitlab/Project/${project.projectId}` ||
    !labels ||
    labels.pageInfo.hasNextPage
  ) {
    throw new GitLabTriageReadError(null)
  }
  return labels.nodes
}

export async function confirmGitLabTriageLabel(
  project: Project,
  target: string,
  signal: AbortSignal
) {
  const { itemId, labelId } = labelTarget.parse(JSON.parse(target))
  const labels = await readGitLabIssueLabelIds(project, itemId, signal)
  return labels.some((label) => label.id === labelId)
}

export async function planGitLabTriageLabel(
  project: Project,
  workItemId: number,
  signal: AbortSignal
) {
  const labelId = project.labelId
  if (!labelId) {
    return { state: 'review', reason: 'invalid_label' } as const
  }
  const read = gitLabTriageProjectReader(project, signal)
  const itemId = `gid://gitlab/WorkItem/${workItemId}`
  const [detail, current] = await Promise.all([
    read(`labels/${labelId}`),
    readGitLabIssueLabelIds(project, itemId, signal)
  ])
  const label = projectLabel.parse(detail.value)
  if (label.id !== labelId || label.name !== project.labelName || label.archived) {
    return { state: 'skipped', reason: 'label_changed' } as const
  }
  const target = `gid://gitlab/${label.is_project_label ? 'ProjectLabel' : 'GroupLabel'}/${label.id}`
  if (current.some((item) => item.id === target)) {
    return { state: 'skipped', reason: 'label_already_present' } as const
  }
  if (project.previouslyAdded) {
    return { state: 'review', reason: 'previous_label_write' } as const
  }
  const conflicts = ids.parse(JSON.parse(project.labelConflicts ?? '[]'))
  const scope = label.name.split('::')[0]
  const prefix = label.name.includes('::') ? `${scope}::` : null
  if (
    current.some(
      (item) =>
        (prefix && item.title.startsWith(prefix)) ||
        conflicts.some(
          (id) =>
            item.id === `gid://gitlab/ProjectLabel/${id}` ||
            item.id === `gid://gitlab/GroupLabel/${id}`
        )
    )
  ) {
    return { state: 'skipped', reason: 'maintainer_label_present' } as const
  }
  if (prefix) {
    const version = await readGitLabTriageJson(
      project.instanceUrl,
      'version',
      project.token,
      signal
    )
    const edition = z.object({ enterprise: z.boolean() }).safeParse(version.value)
    if (!edition.success || edition.data.enterprise) {
      return { state: 'review', reason: 'scoped_label_may_replace_existing' } as const
    }
  }
  return {
    effect: 'add_label',
    target: JSON.stringify({ itemId, labelId: target }),
    request: () =>
      gitLabTriageRequest(project, 'graphql', signal, {
        method: 'POST',
        body: { query: addLabelMutation, variables: { id: itemId, labels: [target] } }
      })
  } as const
}
