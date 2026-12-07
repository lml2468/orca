import { BotsDbWorkerClient } from '../../bots/db-worker/bots-db-worker-client'
import { createGitLabTriageRunner, type GitLabTriageModel } from './gitlab-triage-runner'
import { startGitLabTriageReceiver } from './gitlab-triage-receiver'

export { GITLAB_TRIAGE_HOOK_PREFIX, gitLabTriageSecretDigest } from './gitlab-triage-receiver'

export async function startGitLabTriageWebhook(
  userDataPath: string,
  port: number,
  worker = new BotsDbWorkerClient(),
  model?: GitLabTriageModel
): Promise<{ admit(): void; stop(): Promise<void>; port: number }> {
  const store = worker.gitLabTriage(userDataPath)
  const runner = model ? createGitLabTriageRunner(store, model) : null
  try {
    await store.bindings()
    const receiver = await startGitLabTriageReceiver(store, {
      host: '127.0.0.1',
      port,
      wake: () => runner?.wake()
    })
    return {
      ...receiver,
      stop: async () => {
        await receiver.stop()
        await runner?.stop()
        worker.dispose()
      }
    }
  } catch (error) {
    worker.dispose()
    throw error
  }
}
