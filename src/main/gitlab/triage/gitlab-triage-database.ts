import SyncDatabase from '../../sqlite/sync-database'
import type { GitLabTriagePolicy } from './gitlab-triage-decision'
import {
  completeGitLabTriageWork,
  GITLAB_TRIAGE_WORK_MIGRATION,
  listGitLabTriageResults,
  readNextGitLabTriageWork,
  type GitLabTriageCompletion,
  type GitLabTriageWork
} from './gitlab-triage-work'

import {
  beginGitLabTriageAction,
  GITLAB_TRIAGE_WRITEBACK_MIGRATION,
  listGitLabTriageActions,
  readNextGitLabTriageAction,
  resetGitLabWriteAuthorization,
  settleGitLabTriageAction,
  type GitLabTriageAction,
  type GitLabTriageActionOutcome
} from './gitlab-triage-writeback-store'

import {
  GitLabProjectReceipts,
  GITLAB_RECEIPT_MIGRATION,
  type Binding
} from './gitlab-project-receipts'

const SCHEMA = [
  GITLAB_RECEIPT_MIGRATION,
  GITLAB_TRIAGE_WORK_MIGRATION,
  GITLAB_TRIAGE_WRITEBACK_MIGRATION
]

export class GitLabTriageDatabase extends GitLabProjectReceipts<SyncDatabase> {
  constructor(
    filename: string,
    private readonly executionMode: 'configured' | 'dry_run' = 'configured',
    protect?: (filename: string) => void
  ) {
    super(new SyncDatabase(filename, { timeout: 1_000 }), SCHEMA, () => protect?.(filename))
  }

  bind(
    binding: Omit<Binding, 'hookId'> & {
      sealedProjectToken: string
      policy?: GitLabTriagePolicy
    }
  ): Omit<Binding, 'webhookDigest'> {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = this.saveProject(binding)
      if (binding.policy) {
        this.db
          .prepare(`
          INSERT INTO gitlab_triage_policies (hook_id, policy) VALUES (?, ?)
          ON CONFLICT(hook_id) DO UPDATE SET policy=excluded.policy
        `)
          .run(result.hookId, JSON.stringify(binding.policy))
      }
      resetGitLabWriteAuthorization(this.db, result.hookId)
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.db.isTransaction) {
        this.db.exec('ROLLBACK')
      }
      throw error
    }
  }

  pause(hookId: string): boolean {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const paused =
        this.db
          .prepare(`
        INSERT INTO gitlab_triage_policies (hook_id, policy)
        SELECT hook_id, '{"mode":"paused"}' FROM gitlab_bindings WHERE hook_id=?
        ON CONFLICT(hook_id) DO UPDATE SET policy=json_set(policy, '$.mode', 'paused')
      `)
          .run(hookId).changes !== 0
      if (paused) {
        resetGitLabWriteAuthorization(this.db, hookId)
      }
      this.db.exec('COMMIT')
      return paused
    } catch (error) {
      if (this.db.isTransaction) {
        this.db.exec('ROLLBACK')
      }
      throw error
    }
  }

  nextWork(): GitLabTriageWork {
    return readNextGitLabTriageWork(this.db)
  }

  completeWork(work: NonNullable<GitLabTriageWork>, completion: GitLabTriageCompletion): boolean {
    return completeGitLabTriageWork(this.db, work, completion, this.executionMode)
  }

  results(hookId: string): unknown[] {
    return listGitLabTriageResults(this.db, hookId)
  }

  nextAction(): GitLabTriageAction | null {
    return readNextGitLabTriageAction(this.db)
  }

  beginAction(
    action: GitLabTriageAction,
    effect: NonNullable<GitLabTriageAction['effect']>,
    target: string
  ): boolean {
    return beginGitLabTriageAction(this.db, action, effect, target)
  }

  settleAction(action: GitLabTriageAction, outcome: GitLabTriageActionOutcome): void {
    settleGitLabTriageAction(this.db, action, outcome)
  }

  actions(hookId: string): unknown[] {
    return listGitLabTriageActions(this.db, hookId)
  }
}
