import { useCallback, useSyncExternalStore } from 'react'
import type { BotRef } from './bot-hosts'
import { onBotsChanged } from './bots-changed-window-event'
import type { OctoBindingView } from '../../../shared/bots/octo-connector'

type OctoView = OctoBindingView | null | 'loading' | 'failed'
type Subscription = {
  view: OctoView
  listeners: Set<() => void>
  stop: () => void
  refresh: () => void
}

const watches = new Map<string, Subscription>()

export function localOctoApi(bot: BotRef | null) {
  return bot?.hostId === 'local' && typeof window !== 'undefined'
    ? window.api?.octoConnector
    : undefined
}

function watch(botId: string, listener: () => void) {
  let subscription = watches.get(botId)
  if (!subscription) {
    let revision = 0
    const read = () => {
      const request = ++revision
      const publish = (view: OctoView) => {
        if (revision === request) {
          current.view = view
          current.listeners.forEach((notify) => notify())
        }
      }
      void window.api.octoConnector?.status(botId).then(publish, () => publish('failed'))
    }
    const current: Subscription = {
      view: 'loading',
      listeners: new Set(),
      stop: onBotsChanged(read, 'local', { botId, kinds: ['settings', 'bot'] }),
      refresh: read
    }
    subscription = current
    watches.set(botId, current)
    read()
  }
  subscription.listeners.add(listener)
  return () => {
    subscription.listeners.delete(listener)
    if (subscription.listeners.size === 0) {
      watches.delete(botId)
      subscription.stop()
    }
  }
}

export function refreshOcto(botId: string) {
  watches.get(botId)?.refresh()
}

export function useBotOcto(bot: BotRef | null): OctoView {
  const id = bot && localOctoApi(bot) ? bot.id : null
  return useSyncExternalStore(
    useCallback((listener) => (id ? watch(id, listener) : () => {}), [id]),
    () => {
      if (!id) {
        return null
      }
      const subscription = watches.get(id)
      return subscription ? subscription.view : 'loading'
    }
  )
}
