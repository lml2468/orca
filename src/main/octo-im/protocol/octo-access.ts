import type { OctoConnection } from './octo-connection'
import { octoParentGroup, type OctoMessage } from './octo-messages'

export async function octoMemberAllowed(
  { binding, api, signal }: OctoConnection,
  channel: Pick<OctoMessage, 'channelType' | 'channelId'>,
  uid: string
): Promise<boolean> {
  const group = octoParentGroup(channel)
  const owner = uid === binding.ownerUid
  if (
    binding.paused ||
    (group === null
      ? !owner || channel.channelId !== uid
      : !group || (!owner && !binding.groupUserIds.includes(uid)))
  ) {
    return false
  }
  return (
    (await api.human(uid, binding.spaceId, signal)) &&
    (group === null ||
      ((await api.group(group, binding.spaceId, signal)) &&
        (await api.groupMember(group, uid, signal))))
  )
}
