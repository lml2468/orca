import { getSecretStore } from '../../../shared/secure-storage/secret-store'
import type { GitLabTriageInbox } from './gitlab-triage-inbox'
import { createGitLabTriageQueue, type GitLabTriageModel } from './gitlab-triage-queue'
import { processGitLabTriageAction } from './gitlab-triage-writeback'

export type { GitLabTriageModel } from './gitlab-triage-queue'

export function createGitLabTriageRunner(store: GitLabTriageInbox, model: GitLabTriageModel) {
  return createGitLabTriageQueue(
    store,
    model,
    (sealed) => getSecretStore().decryptString(Buffer.from(sealed, 'base64')),
    {
      writeback: {
        nextAction: () => store.nextAction(),
        process: (action, signal) => processGitLabTriageAction(store, action, signal)
      }
    }
  )
}
