import { createHash, randomUUID } from 'node:crypto'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { renameFileWithWindowsRetryAsync } from '../../shared/file-write/windows-retry-file-operations'
import { isPermissionError } from '../filesystem/permission-errors'
import {
  getOrcaProfileDirectory,
  getProfileUserDataPath
} from '../orca-profiles/profile-storage-paths'
import type { OrcaRuntimeWithBots } from '../runtime/orca-runtime-bots'
import { grantDirAclAsync } from '../windows/windows-directory-acl'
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

export async function writeGitLabBinding(path: string, sealed: Buffer) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const write = async () => {
    const temporary = `${path}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, sealed, { mode: 0o600, flag: 'wx' })
      await renameFileWithWindowsRetryAsync(temporary, path)
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined)
    }
  }
  try {
    await write()
  } catch (error) {
    if (process.platform !== 'win32' || !isPermissionError(error)) {
      throw error
    }
    await grantDirAclAsync(dirname(path))
    await write()
  }
}

export async function forgetGitLabBot(runtime: OrcaRuntimeWithBots, botId: string) {
  const host = gitLabHosts.get(runtime)
  if (host) {
    await host.forget(botId)
    return
  }
  await rm(bindingFile(runtime.gitLabDirectory(), botId), { force: true })
}
