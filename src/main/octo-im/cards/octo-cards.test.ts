import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { folderWorkspaceKey } from '../../../shared/workspace/identity/workspace-scope'
import { DeliveryReceipts } from '../../external-conversations/external-conversation-delivery-receipts'
import { writeLink } from '../../external-conversations/external-conversation-links'
import { ExternalConversationSeam } from '../../external-conversations/external-conversation-seam'
import { callOctoInboxOp, OCTO_INBOX_OPS, type OctoInbox } from '../inbox/octo-inbox-ops'
import { OctoInboxStore, type OctoBinding } from '../inbox/octo-inbox-store'
import { parseOctoStopCommand } from '../protocol/octo-bot-commands'
import {
  OCTO_BOT_EVENT_SENDER_UID,
  OCTO_WS_CARD_ACTION_TYPE,
  parseOctoWsCardAction
} from '../protocol/octo-card-wire'
import type { OctoConnection } from '../protocol/octo-connection'
import { OctoCardActionRouter } from './octo-card-actions'
import {
  OCTO_PROMPT_SUBMIT_ACTION_ID,
  buildOctoPromptCard,
  buildSettledOctoPromptCard,
  decodeOctoPromptCardAction
} from './octo-prompt-cards'
import { OCTO_TURN_RETRY_ACTION_ID } from './octo-retry-cards'

const binding: OctoBinding = {
  id: 'f0d66b8f-2bbb-4afc-9dfd-aad867d8942b',
  botId: 'orca-bot',
  apiUrl: 'https://octo.example/api',
  robotId: 'octo-bot',
  botName: 'Octo Bot',
  spaceId: 'space-1',
  ownerUid: 'owner-uid',
  groupUserIds: ['asker-uid', 'bystander-uid'],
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

describe('Octo card wire security, codecs, and real seam action routing', () => {
  it('rejects forged or expired WS type=6000 card actions and pins trusted spaceId', () => {
    const now = 1_806_200_100
    const validPayload = {
      type: OCTO_WS_CARD_ACTION_TYPE,
      version: 1,
      event_id: 'evt-1',
      event_type: 'card_action',
      bot_id: 'octo-bot',
      space_id: 'space-1',
      issued_at: now - 5,
      expires_at: now + 295,
      event_data: {
        message_id: '9007199254740993',
        channel_id: 'group-1',
        channel_type: 2,
        operator_uid: 'asker-uid',
        action_id: OCTO_TURN_RETRY_ACTION_ID,
        space_id: 'forged-inner-space',
        inputs: { q_0: '0' }
      }
    }

    expect(
      parseOctoWsCardAction(
        {
          messageId: '101',
          messageSeq: 1,
          fromUid: 'asker-uid',
          channelId: 'asker-uid',
          channelType: 1,
          timestamp: now,
          payload: validPayload
        },
        'octo-bot',
        'space-1',
        now
      )
    ).toBeNull()

    expect(
      parseOctoWsCardAction(
        {
          messageId: '102',
          messageSeq: 2,
          fromUid: OCTO_BOT_EVENT_SENDER_UID,
          channelId: OCTO_BOT_EVENT_SENDER_UID,
          channelType: 1,
          timestamp: now,
          payload: { ...validPayload, expires_at: now }
        },
        'octo-bot',
        'space-1',
        now
      )
    ).toBeNull()

    expect(
      parseOctoWsCardAction(
        {
          messageId: '103',
          messageSeq: 3,
          fromUid: OCTO_BOT_EVENT_SENDER_UID,
          channelId: OCTO_BOT_EVENT_SENDER_UID,
          channelType: 1,
          timestamp: now,
          payload: validPayload
        },
        'octo-bot',
        'space-1',
        now
      )
    ).toMatchObject({ eventId: 'evt-1', spaceId: 'space-1', operatorUid: 'asker-uid' })

    expect(parseOctoStopCommand({ text: '@OctoBot /stop', channelType: 2, mentioned: true })).toBe(
      true
    )
    expect(
      parseOctoStopCommand({ text: '@OctoBot explain /stop', channelType: 2, mentioned: true })
    ).toBe(false)
  })

  it('escapes Markdown links once without double-escaping settled titles and enforces dynamic maxInputTextBytes', () => {
    const approval = buildOctoPromptCard({
      kind: 'approval',
      promptId: 'p-1',
      tool: 'cmd.exe C:\\scripts\\run[0].bat',
      options: [{ id: 'allow_once', label: 'Allow' }]
    })!
    expect(approval.meta.title).toBe('权限确认：cmd.exe C:\\scripts\\run[0].bat')
    const settled = buildSettledOctoPromptCard(approval.meta, '已选择：Allow')
    const body = Array.isArray(settled.body) ? settled.body : []
    expect(body[0]).toMatchObject({
      type: 'TextBlock',
      text: '权限确认：cmd.exe C:\\\\scripts\\\\run\\[0\\].bat'
    })

    const built = buildOctoPromptCard(
      {
        kind: 'question',
        promptId: 'prompt-42',
        questions: [
          {
            id: 'q1',
            header: 'Scope',
            question: 'Inspect [secret](file:///etc/passwd)?',
            multiSelect: true,
            freeTextQuestionId: 'q1',
            options: [
              { id: 'opt-main', label: 'Main' },
              { id: 'opt-cli', label: 'CLI' }
            ]
          },
          {
            id: 'q2',
            question: 'Notes',
            multiSelect: false,
            options: []
          }
        ]
      },
      { maxPayloadBytes: 16_384, maxInputTextBytes: 32 }
    )!
    expect(JSON.stringify(built.card)).not.toContain('[secret](file:///etc/passwd)')
    expect(
      decodeOctoPromptCardAction(built.meta, OCTO_PROMPT_SUBMIT_ACTION_ID, { q_0: '0' })
    ).toEqual({ kind: 'incomplete', missingQuestions: [2] })
    expect(
      decodeOctoPromptCardAction(built.meta, OCTO_PROMPT_SUBMIT_ACTION_ID, {
        q_0: '0',
        other_1: 'x'.repeat(40)
      })
    ).toEqual({ kind: 'invalid' })
    expect(
      decodeOctoPromptCardAction(built.meta, OCTO_PROMPT_SUBMIT_ACTION_ID, {
        q_0: '0,1',
        other_1: 'ok'
      })
    ).toMatchObject({
      kind: 'answer',
      answer: {
        kind: 'question',
        answers: [
          { questionId: 'q1', optionIds: ['opt-main', 'opt-cli'] },
          { questionId: 'q2', optionIds: [], other: 'ok' }
        ]
      }
    })
  })

  afterEach(() => vi.useRealTimers())

  it('rolls back transient retry_later events, renders incomplete draft feedback, and settles via real ExternalConversationSeam.answer', async () => {
    const now = 1_806_200_100
    vi.useFakeTimers({ toFake: ['Date'], now: now * 1000 })
    const dir = mkdtempSync(join(tmpdir(), 'orca-octo-cards-'))
    const store = new OctoInboxStore(join(dir, 'inbox.sqlite'))
    const inbox = wrapInbox(store)
    const externalId = JSON.stringify([binding.id, 2, 'group-1'])
    const built = buildOctoPromptCard({
      kind: 'question',
      promptId: 'q-item-1',
      questions: [
        {
          id: 'target',
          question: 'Pick target',
          multiSelect: false,
          options: [{ id: 'opt-a', label: 'Alpha' }]
        },
        { id: 'note', question: 'Reason', multiSelect: false, options: [] }
      ]
    })!

    store.saveCardBinding({
      binding: binding.id,
      cardMessageId: '5001',
      externalId,
      channelType: 2,
      channelId: 'group-1',
      kind: 'prompt',
      targetId: 'q-item-1',
      allowedUids: ['asker-uid', 'owner-uid'],
      metaJson: JSON.stringify(built.meta),
      cardSeq: 1,
      expiresAt: now + 600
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
    writeLink(
      linkStore,
      { worktreeId: folderWorkspaceKey('bot-home-1'), sshHostId: null },
      {
        source: 'octo',
        externalId,
        bot: { kind: 'bot', botId: binding.botId },
        sessionId: 'sess-1',
        agent: 'antigravity',
        paneKey: 'chat:sess-1',
        createdAt: 100
      }
    )

    const responded: unknown[] = []
    const pendingItem = {
      itemId: 'q-item-1',
      sequence: 1,
      revision: 4,
      observedAt: 100,
      body: {
        kind: 'question' as const,
        question: 'Pick target',
        options: [],
        questions: [
          {
            id: 'target',
            question: 'Pick target',
            multiSelect: false,
            options: [{ id: 'opt-a', label: 'Alpha' }]
          },
          { id: 'note', question: 'Reason', multiSelect: false, options: [] }
        ],
        resolution: {
          state: 'pending' as const,
          selectedOptionId: null,
          resolvedBy: null,
          resolvedAt: null
        }
      }
    }
    const host = {
      bots: {
        refusal: () => null,
        open: async () => {
          throw new Error('unexpected new chat')
        },
        workLinks: async () => []
      },
      chat: {
        onChanged: () => () => {},
        ensure: async () => host.chat.current(),
        current: () =>
          // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: stub satisfies the ConversationChat slice exercised by ExternalConversationSeam.answer.
          ({
            deps: { store: { getConversation: () => ({ currentFence: 2 }) } },
            currentWork: async () => ({ actionablePrompts: () => [pendingItem] }),
            publishedWork: () => ({
              actionablePrompts: [pendingItem],
              activeTurnOpener: {
                body: {
                  kind: 'message',
                  connectorConversation: { source: 'octo', externalId },
                  asker: {
                    source: 'octo',
                    userId: 'asker-uid',
                    role: 'member',
                    place: { kind: 'channel', id: 'group-1' }
                  }
                }
              }
            }),
            respondToPrompt: async (_caller: unknown, params: unknown) => {
              responded.push(params)
              return { ok: true, replayed: false, fence: 2, cursor: '1', value: {} }
            }
          }) as never
      }
    }
    const seam = new ExternalConversationSeam({
      store: linkStore,
      receipts: new DeliveryReceipts((): never => {
        throw new Error('unused')
      }),
      readHookRow: () => null,
      onAgentPaneChange: () => () => {},
      onWorkspaceRemoved: () => () => {}
    })

    let canDispatch = false
    let member = true
    const edits: { cardSeq: number; card: Record<string, unknown> }[] = []
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: stub provides the OctoConnection members read by OctoCardActionRouter.
    const conn = {
      binding: { ...binding },
      signal: new AbortController().signal,
      get canDispatch() {
        return canDispatch
      },
      api: {
        human: async () => true,
        group: async () => true,
        groupMember: async () => member,
        editInteractiveCard: async (
          _t: number,
          _c: string,
          _m: string,
          card: Record<string, unknown>,
          cardSeq: number
        ) => {
          edits.push({ cardSeq, card })
        }
      }
    } as unknown as OctoConnection

    const router = new OctoCardActionRouter(host, () => seam, inbox)
    const incompleteAction = {
      eventId: 'evt-incomplete',
      messageId: '5001',
      channelType: 2 as const,
      channelId: 'group-1',
      operatorUid: 'asker-uid',
      actionId: OCTO_PROMPT_SUBMIT_ACTION_ID,
      inputs: { q_0: '0' },
      spaceId: 'space-1'
    }
    // Transient unavailability returns retry_later and releases seenEvents so replay succeeds.
    expect(
      await Promise.all([
        router.handle(conn, incompleteAction),
        router.handle(conn, incompleteAction)
      ])
    ).toEqual(['retry_later', 'retry_later'])
    canDispatch = true
    expect(await router.handle(conn, incompleteAction)).toBe('settled')
    expect(edits[0]?.cardSeq).toBe(2)
    expect(JSON.stringify(edits[0]?.card)).toContain('请先完成第 2 题')
    expect(store.getCardBinding(binding.id, '5001')?.cardSeq).toBe(2)

    expect(
      await router.handle(conn, {
        ...incompleteAction,
        eventId: 'evt-bystander',
        operatorUid: 'bystander-uid'
      })
    ).toBe('ignored')
    const submit = { ...incompleteAction, inputs: { q_0: '0', other_1: 'ship it' } }
    conn.binding.groupUserIds = ['bystander-uid']
    expect(await router.handle(conn, { ...submit, eventId: 'revoked' })).toBe('ignored')
    conn.binding.groupUserIds = [...binding.groupUserIds]
    member = false
    expect(await router.handle(conn, { ...submit, eventId: 'left' })).toBe('ignored')
    member = true
    expect(responded).toHaveLength(0)

    expect(
      await router.handle(conn, {
        ...incompleteAction,
        eventId: 'evt-complete',
        inputs: { q_0: '0', other_1: 'ship it' }
      })
    ).toBe('settled')
    expect(responded).toHaveLength(1)
    expect(edits[1]?.cardSeq).toBe(3)
    expect(edits[1]?.card.actions).toBeUndefined()
    expect(store.getCardBinding(binding.id, '5001')).toBeNull()
    seam.dispose('connectors_disabled')
    store.dispose()
  })
})
