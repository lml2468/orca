import { access } from 'node:fs/promises'
import { isDefinitiveAbsence } from '../../shared/errors/definitive-filesystem-absence'
import { gitLabHosts } from './registry'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type { AutomationService } from '../automations/automation-service'

export function bindGitLabAutomations(service: AutomationService, runtime: OrcaRuntimeService) {
  const previous = service.onTick
  let stopped = false
  service.onTick = () => {
    previous?.()
    if (stopped || !runtime.bots.enabled()) {
      return
    }
    void access(runtime.gitLabDirectory())
      .then(async () => {
        if (stopped || !runtime.bots.enabled()) {
          return
        }
        const mod = await import('./runtime')
        if (stopped) {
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
      .catch((error: unknown) => {
        if (!isDefinitiveAbsence(error)) {
          console.warn('[gitlab] Unable to poll bot projects.')
        }
      })
  }
  const stop = service.stop.bind(service)
  service.stop = () => {
    stopped = true
    gitLabHosts.get(runtime)?.stop()
    gitLabHosts.delete(runtime)
    stop()
  }
}
