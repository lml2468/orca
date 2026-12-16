import { ConfirmationDialogProvider } from '../dismiss/confirmation/confirmation-dialog'
import { defineFixture } from '../../component-fixtures/component-fixture'
import { empty, stub, clickWhenShown } from './bot-connectors-host-fixture'
import type { GitLabBotView } from '../../../../shared/bots/gitlab-connector'
import GitLabSetupDialog from './GitLabSetupDialog'
import { GitLabConnectorCard } from './GitLabConnectorCard'
const bot = { ...empty, name: 'MLT' }
const view: GitLabBotView = {
  id: 'fixture',
  baseUrl: 'https://gitlab.example.com',
  project: 'platform/accounts',
  username: 'project_42_bot_example',
  settings: {
    issues: true,
    reviews: true,
    targets: ['main', 'release/*'],
    labels: ['bug', 'auth'],
    publish: false
  },
  paused: false,
  lastSync: 1797264000000,
  running: false,
  error: null,
  queued: 1,
  history: [
    {
      id: 'preview-42',
      at: 1797264000000,
      iid: 42,
      kind: 'mr',
      state: 'preview',
      detail: 'Recheck session expiry on retry.'
    }
  ]
}
function setup() {
  stub({ linearLinked: false, composio: false })
}
export const connect = defineFixture({
  width: 640,
  setup,
  render: () => <GitLabSetupDialog bot={bot} close={() => {}} />
})
export const connected = defineFixture({
  width: 372,
  setup,
  render: () => (
    <ConfirmationDialogProvider>
      <GitLabConnectorCard bot={bot} view={view} title={{ service: 'GitLab', name: bot.name }} />
    </ConfirmationDialogProvider>
  ),
  interact: () => clickWhenShown((b) => b.textContent?.includes('GitLab') === true)
})
