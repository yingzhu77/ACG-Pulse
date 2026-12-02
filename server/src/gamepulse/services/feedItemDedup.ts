import { prisma } from '../../db.js';
import { buildFeedItemIdentityKey, feedIdentity } from '../itemIdentity.js';
import { invalidatePublicStatsCache } from './statsService.js';

export interface FeedItemIdentityCandidate {
  id: string;
  sourceId: string;
  externalId: string | null;
  url: string;
  identityKey: string | null;
  eventId?: string | null;
  hidden: boolean;
  coverUrl: string | null;
  publishedAt: Date | null;
  createdAt: Date;
  analysis: {
    status: string;
    importance: string;
    confidence: number;
  } | null;
}

export interface FeedItemIdentityPlan {
  duplicateIds: string[];
  assignments: Array<{ id: string; identityKey: string }>;
}

const importanceScore: Record<string, number> = { high: 300, medium: 200, low: 100 };

function candidateScore(item: FeedItemIdentityCandidate): number {
  return (item.identityKey ? 100_000 : 0)
    + (item.hidden ? 0 : 10_000)
    + (item.analysis?.status === 'completed' ? 1_000 : 0)
    + (importanceScore[item.analysis?.importance || ''] || 0)
    + (item.analysis?.confidence || 0)
    + (item.coverUrl ? 20 : 0);
}

export function planFeedItemIdentityBackfill(items: FeedItemIdentityCandidate[]): FeedItemIdentityPlan {
  const groups = new Map<string, FeedItemIdentityCandidate[]>();

  for (const item of items) {
    const evidence = feedIdentity(item);
    if (!evidence.article && !evidence.guid) continue;
    const identityKey = buildFeedItemIdentityKey(item);
    const groupKey = `${item.sourceId}:${identityKey}`;
    const group = groups.get(groupKey) || [];
    group.push(item);
    groups.set(groupKey, group);
  }

  const duplicateIds: string[] = [];
  const assignments: Array<{ id: string; identityKey: string }> = [];

  for (const group of groups.values()) {
    group.sort((a, b) => {
      const scoreDiff = Number(Boolean(b.eventId || b.identityKey)) - Number(Boolean(a.eventId || a.identityKey))
        || candidateScore(b) - candidateScore(a);
      if (scoreDiff !== 0) return scoreDiff;
      const timeA = (a.publishedAt || a.createdAt).getTime();
      const timeB = (b.publishedAt || b.createdAt).getTime();
      return timeB - timeA;
    });

    const keeper = group[0];
    const identityKey = buildFeedItemIdentityKey(keeper);
    if (!keeper.identityKey && !group.some(item => item.identityKey === identityKey)) assignments.push({ id: keeper.id, identityKey });
    duplicateIds.push(...group.slice(1).filter(item => !item.eventId && !item.identityKey).map(item => item.id));
  }

  return { duplicateIds, assignments };
}

export async function backfillFeedItemIdentities(): Promise<{ deleted: number; backfilled: number }> {
  const pendingCount = await prisma.feedItem.count({ where: { identityKey: null, eventId: null } });
  if (pendingCount === 0) return { deleted: 0, backfilled: 0 };

  const items = await prisma.feedItem.findMany({
    select: {
      id: true,
      sourceId: true,
      externalId: true,
      url: true,
      identityKey: true,
      eventId: true,
      hidden: true,
      coverUrl: true,
      publishedAt: true,
      createdAt: true,
      updatedAt: true,
      analysis: { select: { status: true, importance: true, confidence: true } }
    }
  });
  const plan = planFeedItemIdentityBackfill(items);
  // Identity maintenance must not erase the only original behind a public
  // event address. The event projection already folds repeated URLs.
  const duplicateIds = plan.duplicateIds;

  let deletedCount = 0;
  if (duplicateIds.length > 0) {
    const [, deleted] = await prisma.$transaction([
      prisma.notification.deleteMany({ where: { feedItem: { is: { id: { in: duplicateIds }, eventId: null, identityKey: null } } } }),
      prisma.feedItem.deleteMany({ where: { id: { in: duplicateIds }, eventId: null, identityKey: null } })
    ]);
    deletedCount = deleted.count;
  }

  const survivingAssignments = plan.assignments;
  const previousUpdate = new Map(items.map(item => [item.id, item.updatedAt]));
  let backfilled = 0;
  for (let offset = 0; offset < survivingAssignments.length; offset += 100) {
    const batch = survivingAssignments.slice(offset, offset + 100);
    const results = await prisma.$transaction(batch.map(item => prisma.feedItem.updateMany({
      where: { id: item.id, identityKey: null, updatedAt: previousUpdate.get(item.id) },
      data: { identityKey: item.identityKey, updatedAt: previousUpdate.get(item.id) }
    })));
    backfilled += results.reduce((sum, result) => sum + result.count, 0);
  }

  if (deletedCount > 0 || backfilled > 0) {
    console.log(`[GamePulse] Identity backfill completed: ${backfilled} assigned, ${deletedCount} duplicates removed`);
    invalidatePublicStatsCache();
  }

  return { deleted: deletedCount, backfilled };
}
