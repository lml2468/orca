import { defineFixture } from '../../component-fixtures/component-fixture'
import type { OctoBindingView, OctoConnectorApi } from '../../../../shared/bots/octo-connector'
import { OctoConnectorCard } from './OctoConnectorCard'

const sampleView: OctoBindingView = {
  apiUrl: 'https://octo.example/api',
  robotId: 'bot_demo_01',
  botName: 'Octo Assistant',
  spaceId: 'space_demo',
  ownerUid: 'u_owner',
  groupUserIds: ['u_member_1', 'u_member_2'],
  paused: false,
  connection: 'connected',
  uncertainReplies: 0,
  uncertainReplyLocations: []
}

const sampleApi: OctoConnectorApi = {
  status: async () => sampleView,
  save: async () => sampleView,
  pause: async (_botId, paused) => ({ ...sampleView, paused }),
  disconnect: async () => undefined
}

export const editing = defineFixture({
  width: 380,
  render: () => <OctoConnectorCard api={sampleApi} botId="bot-demo" />,
  interact: async (frame) => {
    for (let i = 0; i < 20; i++) {
      const button = Array.from(frame.querySelectorAll('button')).find((el) =>
        el.textContent?.includes('Edit connection')
      )
      if (button) {
        button.click()
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }
})
