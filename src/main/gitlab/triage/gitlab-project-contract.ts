import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { gitLabStoredEvent } from './gitlab-triage-event'

export const GITLAB_PROJECT_FEED_PATH = '/gitlab/v1/projects/'

export const gitLabFeedIdentity = lazyZodSchema(() =>
  z.object({
    streamId: z.string().regex(/^[\da-zA-Z_-]{22}$/),
    projectId: z.number().int().positive()
  })
)

export const gitLabFeedDeliveries = lazyZodSchema(() =>
  gitLabFeedIdentity.extend({
    deliveries: z
      .array(
        z.object({
          sequence: z.number().int().positive(),
          deliveryId: z.string().min(1).max(128),
          event: gitLabStoredEvent
        })
      )
      .max(25)
  })
)

export const gitLabFeedSnapshot = lazyZodSchema(() => {
  const id = z.number().int().positive()
  const evidence = z.union([
    z.object({ skipped: z.string().max(64) }),
    z.object({
      witness: z.string().regex(/^[a-f0-9]{64}$/),
      context: z.object({
        issue: z.object({
          iid: id,
          title: z.string().max(512),
          description: z.string().max(16000)
        }),
        notes: z.array(z.object({ id, body: z.string().max(2000) })).max(15),
        candidates: z
          .array(
            z.object({
              iid: id,
              title: z.string().max(512),
              summary: z.string().max(500).optional()
            })
          )
          .max(12)
      }),
      coverage: z.object({
        titleTruncated: z.boolean(),
        descriptionTruncated: z.boolean(),
        notesOmitted: z.boolean(),
        truncatedNoteIds: z.array(id).max(15)
      }),
      assignedLabels: z.array(z.string()),
      availableLabels: z.array(z.object({ id, name: z.string() })).max(300)
    })
  ])
  return gitLabFeedIdentity.extend({ evidence })
})

export type GitLabFeedDelivery = z.infer<typeof gitLabFeedDeliveries>['deliveries'][number]
export type GitLabFeedEvidence = z.infer<typeof gitLabFeedSnapshot>['evidence']
