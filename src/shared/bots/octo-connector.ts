export type OctoBindingView = {
  apiUrl: string
  robotId: string
  botName: string
  spaceId: string
  ownerUid: string
  senders: string[]
  groups: string[]
  paused: boolean
  connection: 'connecting' | 'recovering' | 'connected' | 'offline' | 'needs_credentials' | 'paused'
  uncertainReplies: number
}

export type OctoBindingInput = {
  botId: string
  apiUrl: string
  token: string
  senders: string[]
  groups: string[]
}

export type OctoConnectorApi = {
  status(botId: string): Promise<OctoBindingView | null>
  save(input: OctoBindingInput): Promise<OctoBindingView>
  pause(botId: string, paused: boolean): Promise<OctoBindingView>
  disconnect(botId: string): Promise<void>
}
