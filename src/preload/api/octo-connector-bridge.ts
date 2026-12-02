import { ipcRenderer } from 'electron'
import type { OctoConnectorApi } from '../../shared/bots/octo-connector'

export const octoConnectorApi: OctoConnectorApi = {
  status: (botId) => ipcRenderer.invoke('octoConnector:status', botId),
  save: (input) => ipcRenderer.invoke('octoConnector:save', input),
  pause: (botId, paused) => ipcRenderer.invoke('octoConnector:pause', botId, paused),
  disconnect: (botId) => ipcRenderer.invoke('octoConnector:disconnect', botId)
}
