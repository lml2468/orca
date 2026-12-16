import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { GitLabError, errorText } from './api'
import { botGitLabApi } from './local-glab'
import { processNext } from './poller'
import type { GitLabAnalysis } from './analysis'
import { reviewOutcome } from './review-api'
import { gitLabTaskSchema } from './state'
import { GITLAB_TASK_TOKEN, GITLAB_TASK_URL } from './task-channel'

export async function serveBotGitLabTool() {
  const endpoint = process.env[GITLAB_TASK_URL] ?? ''
  const token = process.env[GITLAB_TASK_TOKEN] ?? ''
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint) || !/^[0-9a-f]{64}$/.test(token)) {
    throw new Error('Missing local GitLab task.')
  }
  const server = new McpServer({ name: 'orca-gitlab-task', version: '1' })
  const transport = new StdioServerTransport()
  const abort = new AbortController()
  server.server.onclose = () => abort.abort()
  const connection = async (path: string, body?: unknown) => {
    const res = await fetch(endpoint + path, {
      redirect: 'error',
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) })
    })
    if (!res.ok) {
      throw new GitLabError('The local GitLab task is no longer active.')
    }
    return res
  }
  const evidence = Promise.withResolvers<string>()
  const decision = Promise.withResolvers<GitLabAnalysis>()
  let taskKind: 'issue' | 'mr' | undefined
  let awaitingDecision = false
  let run: Promise<void> | undefined
  const result = (text: string, isError = false) => ({
    content: [{ type: 'text' as const, text }],
    isError
  })

  server.registerTool(
    'read',
    { description: 'Read the current GitLab task using local glab.' },
    async () => {
      run ??= (async () => {
        const task = gitLabTaskSchema.parse(await (await connection('/task')).json())
        taskKind = task.queue[0]?.kind
        try {
          const api = botGitLabApi(task.baseUrl, abort.signal)
          const scope = await api.verify(String(task.projectId), true)
          if (
            scope.projectId !== task.projectId ||
            scope.project !== task.project ||
            (task.writerId !== undefined && scope.userId !== task.writerId)
          ) {
            throw new GitLabError('The bot local glab identity or project changed.')
          }
          task.writerId = scope.userId
          await connection('/checkpoint', task)
          await processNext(task, {
            api,
            signal: abort.signal,
            current: () => abort.signal.throwIfAborted(),
            save: async () => {
              await connection('/checkpoint', task)
            },
            analyze: (prompt) => {
              awaitingDecision = true
              evidence.resolve(prompt)
              return decision.promise
            }
          })
          await connection('/complete', task)
        } catch (error) {
          abort.signal.throwIfAborted()
          const job = task.queue[0]
          if (!job) {
            throw error
          }
          task.error = errorText(error)
          job.retryAt = Date.now() + 60000
          job.failure = task.error
          await connection('/complete', task)
        }
      })()
      try {
        return result(
          await Promise.race([
            evidence.promise,
            run.then(() => 'The task has settled. No analysis response is needed.')
          ])
        )
      } catch (error) {
        return result(errorText(error), true)
      }
    }
  )

  server.registerTool(
    'submit',
    {
      description:
        'Submit the JSON analysis and, for an MR, the optional review outcome selected by the Bot.',
      inputSchema: {
        analysis: z.string().max(24000),
        outcome: reviewOutcome.optional().describe('MR review outcome only.')
      }
    },
    async ({ analysis, outcome }) => {
      if (!awaitingDecision || !run) {
        return result('Read the task before submitting an analysis.', true)
      }
      if (outcome !== undefined && taskKind !== 'mr') {
        return result('Review outcomes apply only to merge requests.', true)
      }
      awaitingDecision = false
      decision.resolve({ analysis, outcome })
      try {
        await run
        return result('The GitLab task has settled. Report completion briefly.')
      } catch (error) {
        return result(errorText(error), true)
      }
    }
  )
  await server.connect(transport)
}
