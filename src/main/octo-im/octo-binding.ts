import { randomUUID } from 'node:crypto'
import type { OctoBindingInput, OctoMemberChange } from '../../shared/bots/octo-connector'
import { getSecretStore } from '../../shared/secure-storage/secret-store'
import type { OctoBinding } from './inbox/octo-inbox-ops'
import { OctoApi, octoApiUrl } from './protocol/octo-api'

export async function verifyOctoBinding(
  input: OctoBindingInput,
  bindings: ReadonlyMap<string, OctoBinding>
): Promise<OctoBinding> {
  const apiUrl = octoApiUrl(input.apiUrl)
  const previous = bindings.get(input.botId)
  const secrets = getSecretStore()
  if (!secrets.isEncryptionAvailable() || secrets.describeSealing?.().kind !== 'os-keychain') {
    throw new Error('Unlock the system keychain before connecting Octo.')
  }
  const token =
    input.token.trim() ||
    (previous?.apiUrl === apiUrl
      ? secrets.decryptString(Buffer.from(previous.sealed, 'base64'))
      : '')
  if (!/^bf_[A-Za-z0-9_-]{1,256}$/.test(token)) {
    throw new Error('Enter an Octo User Bot token beginning with bf_.')
  }
  const api = new OctoApi(apiUrl, token)
  const principal = await api.verify(AbortSignal.timeout(15_000)).catch(() => {
    throw new Error('Could not verify the Octo bot. Check the address and token.')
  })
  const duplicate = [...bindings.values()].some(
    (b) => b.botId !== input.botId && b.robotId === principal.bot_uid && b.apiUrl === apiUrl
  )
  if (duplicate) {
    throw new Error('This Octo bot is already connected on this desktop profile.')
  }
  const same =
    previous?.apiUrl === apiUrl &&
    previous.robotId === principal.bot_uid &&
    previous.spaceId === principal.space_id &&
    previous.ownerUid === principal.owner_uid
  return {
    id: same ? previous.id : randomUUID(),
    botId: input.botId,
    apiUrl,
    robotId: principal.bot_uid,
    botName: principal.bot_name,
    spaceId: principal.space_id,
    ownerUid: principal.owner_uid,
    sealed: secrets.encryptString(token).toString('base64'),
    groupUserIds:
      previous && !same
        ? []
        : [...new Set(input.groupUserIds ?? previous?.groupUserIds)].filter(
            (uid) => uid !== principal.owner_uid
          ),
    paused: same && previous.paused,
    notBefore: same ? previous.notBefore : Math.floor(Date.now() / 1000)
  }
}

export function updateOctoMembers(
  current: OctoBinding | undefined,
  input: OctoMemberChange
): OctoBinding {
  if (
    !current ||
    current.apiUrl !== input.apiUrl ||
    current.robotId !== input.robotId ||
    current.ownerUid !== input.ownerUid ||
    current.spaceId !== input.spaceId
  ) {
    throw new Error('The OCTO connection changed. Check the current bot and try again.')
  }
  const members = new Set([...current.groupUserIds, ...input.add])
  members.delete(current.ownerUid)
  for (const uid of input.remove) {
    members.delete(uid)
  }
  if (members.size > 200) {
    throw new Error('OCTO supports up to 200 group members.')
  }
  return { ...current, groupUserIds: [...members] }
}
