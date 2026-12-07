import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { readGitLabTriageJson } from './gitlab-project-reads'

export const gitLabProjectBinding = lazyZodSchema(() =>
  z.strictObject({
    instanceUrl: z.url().max(1024),
    projectId: z.number().int().positive(),
    projectAccessToken: z.string().regex(/^[!-~]{1,512}$/),
    webhookSecret: z.string().regex(/^[!-~]{32,512}$/)
  })
)

const gitLabProject = lazyZodSchema(() => z.object({ id: z.number().int().positive() }))
const gitLabUser = lazyZodSchema(() =>
  z.object({ id: z.number().int().positive(), username: z.string() })
)

export async function verifyGitLabTriageBinding({
  instanceUrl: supplied,
  projectId,
  projectAccessToken
}: z.infer<typeof gitLabProjectBinding>) {
  const url = new URL(supplied)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('GitLab instanceUrl must be HTTPS, with no credentials, query, or fragment')
  }
  const instanceUrl = url.href.replace(/\/+$/, '')
  const signal = AbortSignal.timeout(10_000)
  const [user, project] = await Promise.all([
    readGitLabTriageJson(instanceUrl, 'user', projectAccessToken, signal),
    readGitLabTriageJson(instanceUrl, `projects/${projectId}`, projectAccessToken, signal)
  ])
  const identity = gitLabUser.safeParse(user.value)
  const verifiedProject = gitLabProject.safeParse(project.value)
  if (
    !identity.success ||
    !identity.data.username.startsWith(`project_${projectId}_bot_`) ||
    !verifiedProject.success ||
    verifiedProject.data.id !== projectId
  ) {
    throw new Error('GitLab credential must identify a bot for the configured project')
  }
  return { instanceUrl, projectId, botUserId: identity.data.id }
}
