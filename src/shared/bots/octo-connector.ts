export type OctoReplyLocation = { channelId: string; messageId?: string }

export type OctoBindingView = {
  apiUrl: string
  robotId: string
  botName: string
  spaceId: string
  ownerUid: string
  groupUserIds: string[]
  paused: boolean
  connection: 'connecting' | 'recovering' | 'connected' | 'offline' | 'needs_credentials' | 'paused'
  uncertainReplies: number
  uncertainReplyLocations: OctoReplyLocation[]
}

export type OctoBindingInput = {
  botId: string
  apiUrl: string
  token: string
  groupUserIds?: string[]
}

export type OctoMemberChange = Pick<
  OctoBindingView,
  'apiUrl' | 'robotId' | 'spaceId' | 'ownerUid'
> & {
  botId: string
  add: string[]
  remove: string[]
}

export type OctoConnectorApi = {
  changeMembers(input: OctoMemberChange): Promise<OctoBindingView>
  status(botId: string): Promise<OctoBindingView | null>
  save(input: OctoBindingInput): Promise<OctoBindingView>
  pause(botId: string, paused: boolean): Promise<OctoBindingView>
  disconnect(botId: string): Promise<void>
}
