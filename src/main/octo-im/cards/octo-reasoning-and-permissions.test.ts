import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { latestStructuredAgentSessionFailure } from '../../../shared/agent-session/requests/structured-agent-session-latest-request'
import { folderWorkspaceKey } from '../../../shared/workspace/identity/workspace-scope'
import { ANTIGRAVITY_ACP_DIALECT } from '../../acp/acp-dialects/antigravity-dialect'
import { AcpTimelineTranslator } from '../../acp/timeline/acp-timeline-translator'
import { resolveBotChannelPermissionPolicy } from '../../bots/bot-conversations'
import { reconcileBotChannelPermission } from '../../external-conversations/external-conversation-bots'
import { connectorFailure } from '../../external-conversations/external-conversation-failure'
import { readLinks, writeLink } from '../../external-conversations/external-conversation-links'
import { callOctoInboxOp, OCTO_INBOX_OPS, type OctoInbox } from '../inbox/octo-inbox-ops'
import { OctoInboxStore, type OctoBinding } from '../inbox/octo-inbox-store'
import { OctoHttpError } from '../protocol/octo-api'
import type { OctoConnection } from '../protocol/octo-connection'
import { buildOctoReasoningFrame } from './octo-reasoning-frame'
import { OctoReasoningTurnSession } from './octo-reasoning-turn-session'

const binding: OctoBinding = {
  id: 'f0d66b8f-2bbb-4afc-9dfd-aad867d8942b',
  botId: 'orca-bot',
  apiUrl: 'https://octo.example/api',
  robotId: 'octo-bot',
  botName: 'Octo Bot',
  spaceId: 'space-1',
  ownerUid: 'owner-uid',
  groupUserIds: ['asker-uid'],
  paused: false,
  sealed: 'sealed',
  notBefore: 1806200000
}

function wrapInbox(store: OctoInboxStore): OctoInbox {
  const entries = OCTO_INBOX_OPS.map((op) => [
    op,
    (...args: unknown[]) => Promise.resolve(callOctoInboxOp(store, op, args))
  ])
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: OCTO_INBOX_OPS enumerates every method on OctoInbox.
  return Object.fromEntries(entries) as OctoInbox
}

describe('Octo reasoning card_seq recovery, ACP typed failure causes, and one-time permission seeding', () => {
  afterEach(() => vi.useRealTimers())

  it('restores monotonic card_seq across reconnects and falls back to compact terminal frame on HTTP 400', async () => {
    const now = 1_806_200_100
    vi.useFakeTimers({ toFake: ['Date'], now: now * 1000 })
    const dbPath = join(mkdtempSync(join(tmpdir(), 'orca-octo-seq-')), 'inbox.sqlite')
    const store = new OctoInboxStore(dbPath)
    const inbox = wrapInbox(store)
    const externalId = JSON.stringify([binding.id, 2, 'group-1'])
    store.saveCardBinding({
      binding: binding.id,
      cardMessageId: '7001',
      externalId,
      channelType: 2,
      channelId: 'group-1',
      kind: 'reasoning',
      targetId: '42',
      allowedUids: ['asker-uid', 'owner-uid'],
      metaJson: JSON.stringify({ turnId: 42 }),
      cardSeq: 5,
      expiresAt: now + 600
    })

    const sentSeqs: { seq: number; state: string; transient?: boolean; title: string }[] = []
    let failNextTerminalWith400 = true
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: stub implements the OctoConnection API surface called by OctoReasoningTurnSession.
    const conn = {
      binding,
      signal: new AbortController().signal,
      dispatchSignal: null,
      canDispatch: true,
      api: {
        cardCapabilities: async () => ({
          interactionEnabled: true,
          maxPayloadBytes: 4096,
          maxInputTextBytes: 2048,
          reasoningTemplate: {
            ref: { id: 'ai.reasoning-process', version: '0.4.1' },
            maxPayloadBytes: 4096,
            hasStopAction: false,
            hasRetryAction: false
          }
        }),
        editTemplateCard: async (params: {
          cardSeq: number
          state: string
          transient?: boolean
          data: { title?: string }
        }) => {
          sentSeqs.push({
            seq: params.cardSeq,
            state: params.state,
            transient: params.transient,
            title: String(params.data.title ?? '')
          })
          if (!params.transient && failNextTerminalWith400) {
            failNextTerminalWith400 = false
            throw new OctoHttpError(400)
          }
        }
      }
    } as unknown as OctoConnection

    const session = new OctoReasoningTurnSession(
      conn,
      inbox,
      () => {},
      externalId,
      'chat:sess-1',
      42,
      2,
      'group-1',
      () => ['asker-uid', 'owner-uid'],
      () => true
    )
    await session.flush()
    expect(sentSeqs[0]?.seq).toBe(6)
    expect(store.getCardBinding(binding.id, '7001')?.cardSeq).toBe(6)

    session.finish('completed')
    await session.flush()
    expect(sentSeqs.map((s) => s.seq)).toEqual([6, 7, 8])
    expect(sentSeqs[2]).toMatchObject({ seq: 8, state: 'completed', title: '执行结果' })
    expect(store.getCardBinding(binding.id, '7001')).toBeNull()
    session.dispose()
    store.dispose()

    const frame = buildOctoReasoningFrame(
      {
        reasoningId: 'r-1',
        startedAt: 1000,
        now: 5000,
        phase: 'working',
        activities: ['Read C:\\repo\\file[0].ts']
      },
      { ref: { id: 'ai.reasoning-process', version: '0.4.1' }, maxPayloadBytes: 4096 }
    )!
    expect(frame.phases[0]?.actions[0]?.tool).toBe('Read C:\\repo\\file[0].ts')
  })

  it('emits typed providerFailure at ACP dialect ingestion without read-path regexes', () => {
    const translate = (notice: string) => {
      const lane = new AcpTimelineTranslator({
        sessionId: 'root',
        dialect: ANTIGRAVITY_ACP_DIALECT,
        agentName: 'Antigravity'
      })
      lane.openPrompt('p1', 10)
      const mid = lane.notification(
        'session/update',
        {
          sessionId: 'root',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `\n${notice}\n` }
          }
        },
        20
      )
      const end = lane.promptResult('p1', { stopReason: 'end_turn' }, 30)
      const statusBody = [...mid, ...end].find(
        (e) => e.type === 'item.update' && e.body.kind === 'status'
      )
      if (!statusBody || statusBody.type !== 'item.update' || statusBody.body.kind !== 'status') {
        throw new Error('expected status row')
      }
      return latestStructuredAgentSessionFailure(
        [{ itemId: 's1', sequence: 1, revision: 1, observedAt: 30, body: statusBody.body }],
        []
      )
    }

    const netFact = translate(
      '⚠ There was a network issue connecting to the server, please try again.'
    )
    expect(connectorFailure(netFact, 'antigravity').category).toBe('network_or_service')

    const authFact = translate('⚠ Verification Required')
    expect(connectorFailure(authFact, 'antigravity').category).toBe('signed_out')
  })

  it('scopes default full-access to octo and seeds legacy links once without clobbering manual overrides', async () => {
    expect(resolveBotChannelPermissionPolicy('slack', {})).toBeUndefined()
    expect(resolveBotChannelPermissionPolicy('octo', {})).toEqual({
      mode: 'full-access',
      locked: false
    })
    expect(resolveBotChannelPermissionPolicy('slack', { permissionMode: 'auto' })).toEqual({
      mode: 'auto',
      locked: true
    })

    const folders: Record<string, { id: string; externalConversations?: unknown }> = {
      'bot-home-1': { id: 'bot-home-1' }
    }
    const linkStore = {
      getRepos: () => [],
      getWorktreeMeta: () => undefined,
      setWorktreeMeta: () => undefined,
      getAllWorktreeMeta: () => ({}),
      getFolderWorkspace: (id: string) => folders[id],
      updateFolderWorkspace: (id: string, data: { externalConversations?: unknown }) => {
        folders[id] = { ...folders[id], ...data, id }
      },
      getFolderWorkspaces: () => Object.values(folders)
    }
    const workspace = { worktreeId: folderWorkspaceKey('bot-home-1'), sshHostId: null }
    const key = { source: 'octo' as const, externalId: 'ext-1' }
    writeLink(linkStore, workspace, {
      ...key,
      sessionId: 'sess-1',
      agent: 'antigravity',
      paneKey: 'chat:sess-1',
      bot: { kind: 'bot', botId: 'bot-1' },
      createdAt: 100
    })

    let currentMode = 'auto'
    const writes: string[] = []
    const host = {
      bots: { permissionPolicy: () => ({ mode: 'full-access' as const, locked: false }) },
      chat: {
        ensure: async () => ({
          deps: {
            store: { getConversation: () => ({ currentFence: 1, permissionMode: currentMode }) }
          },
          setOption: async (_caller: unknown, params: { value: unknown }) => {
            currentMode = String(params.value)
            writes.push(currentMode)
          }
        })
      }
    }
    const chat = {
      sessionId: 'sess-1',
      agent: 'antigravity' as const,
      bot: { kind: 'bot' as const, botId: 'bot-1' }
    }

    // First post-upgrade turn seeds full-access once and marks permissionDefaultSeeded.
    await reconcileBotChannelPermission(linkStore, host, key, chat)
    expect(writes).toEqual(['full-access'])
    expect(readLinks(linkStore, workspace)[0]?.permissionDefaultSeeded).toBe(true)

    // User manually downgrades this session to 'auto' in Orca desktop; next IM message preserves 'auto'.
    currentMode = 'auto'
    await reconcileBotChannelPermission(linkStore, host, key, chat)
    expect(currentMode).toBe('auto')
    expect(writes).toEqual(['full-access'])
  })
})
