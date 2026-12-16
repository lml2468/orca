import { useEffect, useState } from 'react'
import { botRefKey, callBotRpc, type BotRef } from './bot-hosts'
import type { Bot } from '../../../shared/bot-types'
import type {
  GitLabBotRequest,
  GitLabBotView,
  GitLabBotResult
} from '../../../shared/bots/gitlab-connector'

type State = GitLabBotView | null | 'failed'
const notify = new EventTarget()
export async function gitLabCommand(bot: BotRef, input: GitLabBotRequest) {
  const result = await callBotRpc<GitLabBotResult>(bot, 'bots.gitlab.connector', input, {
    timeoutMs: 55000
  })
  if (!result.ok) {
    throw new Error(result.error)
  }
  if (input.action !== 'state') {
    notify.dispatchEvent(new Event(botRefKey(bot)))
  }
  return result.value
}

function watchConnection(bot: BotRef, update: (view: State) => void) {
  const key = botRefKey(bot)
  let request = 0
  let timeout: ReturnType<typeof setTimeout>
  const refresh = () => {
    clearTimeout(timeout)
    const seq = ++request
    void gitLabCommand(bot, { botId: bot.id, action: 'state' })
      .then((view) => {
        if (seq !== request) {
          return
        }
        update(view)
        if (view) {
          timeout = setTimeout(refresh, view.running ? 5000 : 30000)
        }
      })
      .catch(() => {
        if (seq === request) {
          update('failed')
          timeout = setTimeout(refresh, 30000)
        }
      })
  }
  refresh()
  notify.addEventListener(key, refresh)
  return () => {
    request++
    clearTimeout(timeout)
    notify.removeEventListener(key, refresh)
  }
}

export function useGitLabConnection(bot: Bot | null) {
  const key = bot && !bot.sharedFrom ? botRefKey(bot) : null
  const id = bot?.id
  const hostId = bot?.hostId
  const [state, setState] = useState<{ key: string; view: State }>()
  useEffect(() => {
    if (!key || !hostId || !id) {
      return
    }
    return watchConnection({ hostId, id }, (view) =>
      setState((last) =>
        view === 'failed' && last?.key === key && last.view ? last : { key, view }
      )
    )
  }, [id, key, hostId])
  return key && state?.key === key ? state.view : null
}
