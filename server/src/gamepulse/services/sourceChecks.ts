import type { SourceHealthLog } from '@prisma/client';
import { prisma } from '../../db.js';

type SourceCheck = Pick<SourceHealthLog,
  'sourceId' | 'checkedAt' | 'status' | 'parsedCount' | 'newCount' | 'revisedCount' | 'isBackfill'>;

export async function listAdminSources() {
  const [sources, checks] = await prisma.$transaction([
    prisma.source.findMany({
      orderBy: [{ enabled: 'desc' }, { game: 'asc' }, { priority: 'asc' }],
      include: { _count: { select: { feedItems: true } } }
    }),
    // Nested take: 1 loads every log on SQLite when several sources are
    // selected. Use the (sourceId, checkedAt) index and break ties by insertion.
    prisma.$queryRaw<SourceCheck[]>`
      SELECT h.sourceId, h.checkedAt, h.status, h.parsedCount, h.newCount, h.revisedCount, h.isBackfill
      FROM Source s JOIN SourceHealthLog h ON h.rowid = (
        SELECT rowid FROM SourceHealthLog WHERE sourceId = s.id
        ORDER BY checkedAt DESC, rowid DESC LIMIT 1
      )
    `
  ]);
  const bySource = new Map(checks.map(({ sourceId, ...check }) => [sourceId, check]));
  return sources.map(source => {
    const latest = bySource.get(source.id);
    // The health log is best-effort. If it was not saved, do not attribute
    // the previous round's counts to the current source check.
    const latestCheck = latest && (!source.lastCheckedAt || latest.checkedAt >= source.lastCheckedAt) ? latest : null;
    return { ...source, latestCheck };
  });
}
