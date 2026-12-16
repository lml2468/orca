import { existsSync } from 'node:fs'
import { gitLabHosts } from './registry'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type { AutomationService } from '../automations/automation-service'

export function bindGitLabAutomations(service: AutomationService, runtime: OrcaRuntimeService) {
  const previous = service.onTick
  let stopped = false
  service.onTick = () => {
    previous?.()
    if (stopped || !existsSync(runtime.gitLabDirectory())) {
      return
    }
    void import('./runtime')
      .then(async (mod) => {
        if (stopped || !runtime.bots.enabled()) {
          return
        }
        const host = mod.gitLabHost(runtime)
        await Promise.all(
          runtime.bots
            .list()
            .filter((bot) => !bot.sharedFrom && !bot.paused)
            .map((bot) => host.tick(bot.id))
        )
      })
      .catch(() => console.warn('[gitlab] Unable to poll bot projects.'))
  }
  const stop = service.stop.bind(service)
  service.stop = () => {
    stopped = true
    gitLabHosts.get(runtime)?.stop()
    gitLabHosts.delete(runtime)
    stop()
  }
}
