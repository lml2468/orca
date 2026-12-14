import { translate } from '@/i18n/i18n'
import { defineFixture } from '../../component-fixtures/component-fixture'
import type { OctoBindingView, OctoConnectorApi } from '../../../../shared/bots/octo-connector'
import { base, clickWhenShown, empty, named, Panel, stub } from './bot-connectors-host-fixture'
import { BotWhoCanAskPage } from './settings-view/BotWhoCanAskPage'
import { openBotConnectorPage } from './bot-connector-page'
import OctoSetupDialog from './OctoSetupDialog'

const sampleBot = { ...empty, name: 'MLT' }
const sampleView: OctoBindingView = {
  apiUrl: 'https://octo.example/api',
  robotId: 'bot_demo_01',
  botName: sampleBot.name,
  spaceId: 'space_demo',
  ownerUid: 'u_owner',
  groupUserIds: ['u_member_1', 'u_member_2'],
  paused: false,
  connection: 'connected',
  uncertainReplies: 0,
  uncertainReplyLocations: []
}

function setup(view: OctoBindingView | null) {
  stub({ linearLinked: true, composio: false })
  openBotConnectorPage(null)
  let current = view
  const api: OctoConnectorApi = {
    status: async () => current,
    save: async () => (current = sampleView),
    changeMembers: async ({ add, remove }) =>
      (current = {
        ...sampleView,
        groupUserIds: [...(current?.groupUserIds ?? []), ...add].filter(
          (uid) => !remove.includes(uid)
        )
      }),
    pause: async (_botId, paused) =>
      (current = {
        ...(current ?? sampleView),
        paused,
        connection: paused ? 'paused' : 'connected'
      }),
    disconnect: async () => {
      current = null
    }
  }
  Reflect.set(window.api, 'octoConnector', api)
}

const open = () => clickWhenShown((button) => button.textContent?.includes('OCTO') === true)

export const list = defineFixture({
  width: 372,
  setup: () => setup(sampleView),
  render: () => <Panel bot={base} />
})
export const onlyOcto = defineFixture({
  width: 300,
  setup: () => setup(sampleView),
  render: () => <Panel bot={sampleBot} />
})
export const connected = defineFixture({
  width: 372,
  setup: () => setup(sampleView),
  render: () => <Panel bot={sampleBot} />,
  interact: open
})
export const adding = defineFixture({
  width: 300,
  setup: () => setup(sampleView),
  render: () => <Panel bot={sampleBot} />,
  interact: async () => {
    await open()
    await clickWhenShown(named(translate('bots.octo.addMembers', 'Add people')))
  }
})
export const delivery = defineFixture({
  width: 320,
  setup: () =>
    setup({
      ...sampleView,
      uncertainReplies: 1,
      uncertainReplyLocations: [{ channelId: 'octo_demo_group', messageId: '1001' }]
    }),
  render: () => <Panel bot={sampleBot} />,
  interact: open
})
export const editing = defineFixture({
  width: 640,
  setup: () => setup(sampleView),
  render: () => <Panel bot={sampleBot} />,
  interact: async () => {
    await open()
    await clickWhenShown(named(translate('bots.octo.edit', 'Edit connection')))
  }
})
export const connect = defineFixture({
  width: 640,
  setup: () => setup(null),
  render: () => <OctoSetupDialog bot={sampleBot} api={window.api.octoConnector!} close={() => {}} />
})

export const credentials = defineFixture({
  width: 300,
  setup: () => setup({ ...sampleView, connection: 'needs_credentials' }),
  render: () => <Panel bot={sampleBot} />,
  interact: open
})

export const unlinked = defineFixture({
  width: 640,
  setup: () => setup(null),
  render: () => <Panel bot={sampleBot} />
})

export const whoCanAsk = defineFixture({
  width: 372,
  setup: () => setup(sampleView),
  render: () => <BotWhoCanAskPage bot={{ ...sampleBot, permissionMode: 'ask' }} />
})
