import { createHash } from 'node:crypto'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  getOrcaProfileDirectory,
  getProfileUserDataPath
} from '../orca-profiles/profile-storage-paths'
import type { OrcaRuntimeWithBots } from '../runtime/orca-runtime-bots'
import type { GitLabHost } from './service'

export const gitLabHosts = new WeakMap<OrcaRuntimeWithBots, GitLabHost>()
export function gitLabDirectory(profileId: string | null) {
  return join(
    profileId ? getOrcaProfileDirectory(profileId) : getProfileUserDataPath(),
    'gitlab-connectors'
  )
}
export function bindingFile(directory: string, botId: string) {
  return join(directory, `${createHash('sha256').update(botId).digest('hex')}.sealed`)
}
export function forgetGitLabBot(runtime: OrcaRuntimeWithBots, botId: string) {
  gitLabHosts.get(runtime)?.cancel(botId)
  rmSync(bindingFile(runtime.gitLabDirectory(), botId), { force: true })
}
