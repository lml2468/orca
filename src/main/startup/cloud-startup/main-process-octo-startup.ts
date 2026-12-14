import { ipcMain, powerMonitor } from 'electron'
import { join } from 'node:path'
import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { getProfileUserDataPath } from '../../orca-profiles/profile-storage-paths'
import type { DesktopOctoConnector } from '../../octo-im/desktop-octo-connector'
import { mainProcessState as state } from '../main-process-state'

const botId = lazyZodSchema(() => z.string().min(1).max(128))
const ids = lazyZodSchema(() => z.array(z.string().trim().min(1).max(128)).max(200))
const input = lazyZodSchema(() =>
  z.object({
    botId,
    apiUrl: z.string().min(1).max(2048),
    token: z.string().max(512),
    groupUserIds: ids.optional()
  })
)

const memberChange = lazyZodSchema(() =>
  z.object({
    botId,
    apiUrl: z.string().max(2048),
    robotId: z.string(),
    ownerUid: z.string(),
    spaceId: z.string(),
    add: ids,
    remove: ids
  })
)

let connector: DesktopOctoConnector | undefined

export async function startDesktopOctoConnector(): Promise<void> {
  const runtime = state.core.runtime
  if (!runtime || state.isServeMode || connector) {
    return
  }
  const { DesktopOctoConnector } = await import('../../octo-im/desktop-octo-connector')
  const { OCTO_REQUEST_LIFETIME } = await import('../../octo-im/protocol/octo-connection')
  const inbox = runtime.octoInbox(join(getProfileUserDataPath(), 'octo-connector.sqlite'))
  await inbox.prune(Math.floor(Date.now() / 1000) - 2 * OCTO_REQUEST_LIFETIME)
  const bindings = await inbox.bindings()
  if (state.isQuitting || connector) {
    return
  }
  connector = new DesktopOctoConnector(runtime, inbox, bindings, () => state.isQuitting)
  powerMonitor.on('resume', resumeDesktopOctoConnector)
  ipcMain.handle(
    'octoConnector:status',
    (_event, id: unknown) => connector?.status(botId.parse(id)) ?? null
  )
  ipcMain.handle('octoConnector:changeMembers', (_event, raw: unknown) =>
    connector?.changeMembers(memberChange.parse(raw))
  )
  ipcMain.handle('octoConnector:save', (_event, raw: unknown) => connector?.save(input.parse(raw)))
  ipcMain.handle('octoConnector:pause', (_event, id: unknown, paused: unknown) =>
    connector?.pause(botId.parse(id), z.boolean().parse(paused))
  )
  ipcMain.handle('octoConnector:disconnect', (_event, id: unknown) =>
    connector?.disconnect(botId.parse(id))
  )
  runtime.notifyBotsChanged({ kinds: ['settings'] })
}

export function resumeDesktopOctoConnector(): void {
  connector?.resume()
}

export function fenceDesktopOctoConnector(): void {
  connector?.fence()
}

export function stopDesktopOctoConnector(): void {
  if (!connector) {
    return
  }
  powerMonitor.removeListener('resume', resumeDesktopOctoConnector)
  connector.close()
  connector = undefined
}
