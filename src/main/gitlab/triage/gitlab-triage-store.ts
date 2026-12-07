import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { hardenExistingSecureFile } from '../../../shared/secure-storage/secure-file'
import { GitLabTriageDatabase } from './gitlab-triage-database'

export class GitLabTriageStore extends GitLabTriageDatabase {
  constructor(userDataPath: string) {
    const directory = join(userDataPath, 'gitlab-triage')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    super(join(directory, 'inbox.sqlite'), 'configured', hardenExistingSecureFile)
  }
}
