import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import express from 'express';
import { Server } from 'socket.io';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

interface MockRawItem {
  externalId: string;
  itemKind: string;
  title: string;
  content: string;
  url: string;
  publishedAt?: Date;
}

interface ProviderResult {
  analysis: {
    category: string;
    importance: string;
    visibility: string;
    confidence: number;
    summary: string;
    reason: string;
    dedupKeywords: string[];
  };
  provider: string;
  model: string;
}

const mocks = vi.hoisted(() => {
  const providerInputs: Array<{ title: string; content: string }> = [];
  const deferredCalls: Array<{ input: { title: string; content: string }; resolve: (value: ProviderResult) => void }> = [];
  let providerMode: 'success' | 'deferred' | 'reject' = 'success';
  let afterEnsureAnalysis: (() => Promise<void>) | null = null;
  let adapterItems: MockRawItem[] = [];

  const analyzeWithProvider = vi.fn((input: { title: string; content: string }) => {
    providerInputs.push(input);
    const result: ProviderResult = {
      analysis: {
        category: 'announcement',
        importance: 'medium',
        visibility: 'public',
        confidence: 80,
        summary: `已分析:${input.content.slice(0, 24)}`,
        reason: '集成测试模拟结果',
        dedupKeywords: []
      },
      provider: 'mock',
      model: 'mock-model'
    };
    if (providerMode === 'reject') return Promise.reject(new Error('mock provider failure'));
    if (providerMode === 'deferred') {
      return new Promise<ProviderResult>(resolve => deferredCalls.push({ input, resolve }));
    }
    return Promise.resolve(result);
  });

  return {
    providerInputs,
    deferredCalls,
    analyzeWithProvider,
    setProviderMode(mode: 'success' | 'deferred' | 'reject') {
      providerMode = mode;
    },
    setAfterEnsureAnalysis(hook: (() => Promise<void>) | null) {
      afterEnsureAnalysis = hook;
    },
    runAfterEnsureAnalysis() {
      const hook = afterEnsureAnalysis;
      if (!hook) return Promise.resolve();
      afterEnsureAnalysis = null;
      return hook();
    },
    setAdapterItems(items: MockRawItem[]) {
      adapterItems = items;
    },
    getAdapterItems() {
      return adapterItems;
    },
    reset() {
      providerInputs.length = 0;
      deferredCalls.length = 0;
      providerMode = 'success';
      afterEnsureAnalysis = null;
      adapterItems = [];
      analyzeWithProvider.mockClear();
    }
  };
});

vi.mock('../adapters/registry.js', () => ({
  getAdapter: () => ({
    type: 'rss',
    fetch: () => Promise.resolve(mocks.getAdapterItems())
  })
}));

vi.mock('../../services/email.js', () => ({
  sendFeedItemEmail: vi.fn(async () => false)
}));

vi.mock('../ai/provider.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../ai/provider.js')>();
  return { ...actual, analyzeWithProvider: mocks.analyzeWithProvider };
});

vi.mock('../ai/analyzer.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../ai/analyzer.js')>();
  return {
    ...actual,
    ensureAnalysis: async (...args: Parameters<typeof actual.ensureAnalysis>) => {
      const result = await actual.ensureAnalysis(...args);
      await mocks.runAfterEnsureAnalysis();
      return result;
    }
  };
});

vi.mock('../ai/analysisQueue.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../ai/analysisQueue.js')>();
  return { ...actual, wakeAnalysisQueue: vi.fn() };
});

import { prisma } from '../../db.js';
import { clearRetryTimerForTest, createAnalysisTaskIfAbsent, processAnalysisQueue, retryAnalysisTask } from '../ai/analysisQueue.js';
import { getStalenessInfo, recordCommunitySourceResults } from '../db/communityDb.js';
import { runGamePulseCheck } from '../jobs/checker.js';
import { listAdminSources } from '../services/sourceChecks.js';
import { createAdminRouter } from '../routes/admin.js';
import statsRouter from '../routes/stats.js';
import { createAdminToken } from '../auth.js';
import { buildFeedItemIdentityKey } from '../itemIdentity.js';
import { contentHash } from '../utils.js';

const FAIL_TASK_TRIGGER = 'fail_analysis_task_insert';
const previousBatchDelay = process.env.ANALYSIS_BATCH_DELAY_MS;

beforeAll(() => {
  process.env.ANALYSIS_BATCH_DELAY_MS = '0';
});

afterAll(async () => {
  clearRetryTimerForTest();
  if (previousBatchDelay === undefined) delete process.env.ANALYSIS_BATCH_DELAY_MS;
  else process.env.ANALYSIS_BATCH_DELAY_MS = previousBatchDelay;
  await prisma.$disconnect();
});

async function resetDatabase(): Promise<void> {
  await prisma.notification.deleteMany();
  await prisma.sourceHealthLog.deleteMany();
  await prisma.analysisTask.deleteMany();
  await prisma.analysis.deleteMany();
  await prisma.feedItem.deleteMany();
  await prisma.source.deleteMany();
}

beforeEach(async () => {
  mocks.reset();
  await resetDatabase();
});

afterEach(async () => {
  clearRetryTimerForTest();
  await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS ${FAIL_TASK_TRIGGER}`);
});

function unique(prefix: string): string {
  return `${prefix}-${randomUUID()}`;
}

function publishedAt(): Date {
  return new Date('2026-10-01T00:00:00.000Z');
}

function rawItem(input: {
  externalId: string;
  url: string;
  title: string;
  content: string;
  publishedAt: Date;
}): MockRawItem {
  return {
    externalId: input.externalId,
    itemKind: 'official_post',
    title: input.title,
    content: input.content,
    url: input.url,
    publishedAt: input.publishedAt
  };
}

async function createSource() {
  return prisma.source.create({
    data: {
      id: unique('source'),
      name: unique('匿名测试源'),
      type: 'rss',
      game: unique('匿名游戏'),
      url: 'https://example.test/feed',
      enabled: true,
      priority: 10
    }
  });
}

async function seedFeedItem(input: {
  sourceId: string;
  game: string;
  externalId: string;
  url: string;
  title: string;
  content: string;
  publishedAt: Date;
}) {
  const identityKey = buildFeedItemIdentityKey({ externalId: input.externalId, url: input.url });
  return prisma.feedItem.create({
    data: {
      id: unique('item'),
      sourceId: input.sourceId,
      externalId: input.externalId,
      itemKind: 'official_post',
      game: input.game,
      title: input.title,
      content: input.content,
      url: input.url,
      authorName: undefined,
      sourceType: 'rss',
      identityKey,
      contentHash: contentHash([identityKey, input.title, input.content, input.publishedAt.toISOString()]),
      publishedAt: input.publishedAt
    }
  });
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

describe('real SQLite collection and analysis acceptance', () => {
  test('uses only the isolated temp database and never reads a real env file', async () => {
    const databaseUrl = process.env.ACG_PULSE_TEST_DATABASE_URL;
    const testRoot = process.env.ACG_PULSE_TEST_TEMP_ROOT;
    expect(databaseUrl).toBeTruthy();
    expect(testRoot).toBeTruthy();
    expect(process.env.DATABASE_URL).toBe(databaseUrl);

    const expectedDbFile = path.join(path.resolve(testRoot!), 'test.db');
    expect(path.resolve(databaseUrl!.replace(/^file:/, ''))).toBe(expectedDbFile);

    const databaseList = await prisma.$queryRawUnsafe<Array<{ file: string }>>('PRAGMA database_list');
    expect(databaseList).toHaveLength(1);
    expect(path.resolve(databaseList[0].file)).toBe(expectedDbFile);

    // A canary written through Prisma must land in the temp database, not an existing one.
    await prisma.setting.create({ data: { key: 'isolation-canary', value: 'temp-only' } });
    expect(await prisma.setting.findUnique({ where: { key: 'isolation-canary' } }))
      .toMatchObject({ value: 'temp-only' });

    const guard = (globalThis as {
      __ACG_PULSE_ENV_GUARD__?: { blockedExists: number; blockedReads: number; paths: string[] };
    }).__ACG_PULSE_ENV_GUARD__;
    expect(guard).toBeDefined();
    // Some Prisma builds skip the probe when DATABASE_URL was explicitly set.
    // Test the guard itself without relying on an implementation detail of Prisma.
    const probe = path.resolve('.env.acg-pulse-guard-canary');
    const previousBlockedExists = guard!.blockedExists;
    expect(fs.existsSync(probe)).toBe(false);
    expect(guard!.blockedExists).toBe(previousBlockedExists + 1);
    expect(guard!.blockedReads).toBe(0);
    expect(guard!.paths.every(file => path.basename(file).startsWith('.env'))).toBe(true);
  });

  test('persists degraded community source health in the isolated database', async () => {
    const healthKey = 'COMMUNITY_SOURCE_HEALTH';
    await prisma.setting.deleteMany({ where: { key: healthKey } });
    try {
      await recordCommunitySourceResults([
        { source: 'bilibili', status: 'degraded', error: 'comments: anonymous timeout' },
        { source: 'nga', status: 'healthy' },
        { source: 'xiaoheihe', status: 'healthy' }
      ]);

      const stored = await prisma.setting.findUniqueOrThrow({ where: { key: healthKey } });
      expect(JSON.parse(stored.value)).toContainEqual(expect.objectContaining({
        source: 'bilibili', status: 'degraded', error: 'comments: anonymous timeout'
      }));
      expect(await getStalenessInfo('bilibili')).toMatchObject({ isStale: false, refreshDue: false });
    } finally {
      await prisma.setting.deleteMany({ where: { key: healthKey } });
    }
  });

  test('admin source list distinguishes missing history, older unknown totals and missing latest writes', async () => {
    const one = await createSource();
    const two = await createSource();
    const checkedAt = new Date('2026-11-01T01:00:00Z');
    await prisma.sourceHealthLog.create({ data: { sourceId: one.id, status: 'healthy', checkedAt } });
    const sources = await listAdminSources();
    expect(sources.find(row => row.id === one.id)).toMatchObject({
      _count: { feedItems: 0 },
      latestCheck: { checkedAt, status: 'healthy', parsedCount: null, newCount: null, revisedCount: null, isBackfill: null }
    });
    expect(sources.find(row => row.id === two.id)?.latestCheck).toBeNull();
    await prisma.sourceHealthLog.create({ data: { sourceId: two.id, status: 'healthy', checkedAt, parsedCount: 20, newCount: 20, revisedCount: 0, isBackfill: true } });
    await prisma.sourceHealthLog.create({ data: { sourceId: two.id, status: 'degraded', checkedAt, parsedCount: 3, newCount: 1, revisedCount: 0, isBackfill: false } });
    await prisma.source.update({ where: { id: one.id }, data: { lastCheckedAt: new Date('2026-11-01T01:30:00Z') } });
    const updated = await listAdminSources();
    expect(updated.find(row => row.id === one.id)?.latestCheck).toBeNull();
    expect(updated.find(row => row.id === two.id)?.latestCheck).toEqual({
      checkedAt, status: 'degraded', parsedCount: 3, newCount: 1, revisedCount: 0, isBackfill: false
    });
  });

  test('only authenticated admin source responses expose the latest collection counts', async () => {
    const source = await createSource();
    await runGamePulseCheck();
    const app = express();
    app.use('/api/public', statsRouter);
    app.use('/api/admin', createAdminRouter(new Server()));
    const server = app.listen(0, '127.0.0.1');
    vi.stubEnv('ADMIN_JWT_SECRET', randomUUID());
    try {
      await once(server, 'listening');
      const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
      const admin = base + '/api/admin/sources';
      expect((await fetch(admin)).status).toBe(401);
      const response = await fetch(admin, { headers: { Authorization: 'Bearer ' + createAdminToken() } });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject([{
        id: source.id, _count: { feedItems: 0 },
        latestCheck: { status: 'healthy', parsedCount: 0, newCount: 0, revisedCount: 0, isBackfill: false }
      }]);
      const history = await fetch(base + '/api/public/source-health-history');
      expect(history.status).toBe(200);
      const { recentLogs } = await history.json();
      expect(Object.keys(recentLogs[0]).sort()).toEqual(['checkedAt', 'error', 'id', 'source', 'sourceId', 'status']);
    } finally {
      vi.unstubAllEnvs();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test('preview and save reject incompatible fields but legacy settings can be retained or corrected', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/admin', createAdminRouter(new Server()));
    const server = app.listen(0, '127.0.0.1');
    vi.stubEnv('ADMIN_JWT_SECRET', randomUUID());
    try {
      await once(server, 'listening');
      const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/admin/sources';
      const headers = { Authorization: 'Bearer ' + createAdminToken(), 'Content-Type': 'application/json' };
      const send = (path: string, data: unknown, method = 'POST') =>
        fetch(url + path, { method, headers, body: JSON.stringify(data) });
      const draft = { name: '官网', game: '示例', type: 'official_site', url: 'https://example.test/news' };
      const typo = { articleSelecor: 'private-input' };
      for (const path of ['/preview', '']) {
        const response = await send(path, { ...draft, config: typo });
        expect(response.status).toBe(400);
        const { error } = await response.json();
        expect(error).toContain('articleSelecor');
        expect(error).not.toContain('private-input');
      }
      expect(await prisma.source.count()).toBe(0);
      const legacy = await prisma.source.create({ data: { ...draft, config: JSON.stringify(typo) } });
      const [admin] = await (await fetch(url, { headers })).json();
      expect(admin.configWarnings[0]).toContain('articleSelecor');
      const path = '/' + legacy.id;
      expect((await send(path, { config: { ...typo, titleSelector: 'h2' } }, 'PUT')).status).toBe(200);
      expect((await send(path, { config: { articleSelecor: 'changed' } }, 'PUT')).status).toBe(400);
      const valid = { articleSelector: '.card' };
      expect((await send(path, { config: valid }, 'PUT')).status).toBe(200);
      const changedType = await send(path, { type: 'rss' }, 'PUT');
      expect(changedType.status).toBe(400);
      expect((await changedType.json()).error).toContain('articleSelector');
      expect((await send(path, { type: 'rss', config: null }, 'PUT')).status).toBe(200);
      expect((await send('', { ...draft, config: valid })).status).toBe(201);
    } finally {
      vi.unstubAllEnvs();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  test('check counts distinct committed originals even when one feed contains successive versions', async () => {
    await createSource();
    const item = rawItem({
      externalId: 'original', url: 'https://example.test/article/1', title: '版本公告',
      content: '初版', publishedAt: publishedAt()
    });
    const updated = { ...item, content: '订正' };
    mocks.setAdapterItems([item, updated, updated]);
    await runGamePulseCheck();
    expect((await listAdminSources())[0]).toMatchObject({
      _count: { feedItems: 1 },
      latestCheck: { status: 'healthy', parsedCount: 3, newCount: 1, revisedCount: 0, isBackfill: true }
    });
    mocks.setAdapterItems([{ ...updated, title: '标题更正' }, { ...updated, title: '标题再次更正', content: '增补' }]);
    await runGamePulseCheck();
    expect((await listAdminSources())[0].latestCheck).toMatchObject({
      status: 'healthy', parsedCount: 2, newCount: 0, revisedCount: 1, isBackfill: false
    });
    mocks.setAdapterItems([{ ...updated, title: '标题再次更正', content: '增补', publishedAt: new Date('2026-10-01T02:00:00Z') }]);
    await runGamePulseCheck();
    expect((await listAdminSources())[0].latestCheck).toMatchObject({ parsedCount: 1, newCount: 0, revisedCount: 0 });
    await prisma.analysisTask.deleteMany();
    await prisma.feedItem.updateMany({ data: { eventArchived: true } });
    mocks.setAdapterItems([{ ...updated, title: '归档原文更正' }]);
    await runGamePulseCheck();
    expect((await listAdminSources())[0].latestCheck).toMatchObject({ parsedCount: 1, newCount: 0, revisedCount: 1 });
    expect(await prisma.analysisTask.count()).toBe(0);
  });

  test('establishes a first-harvest baseline only after non-empty success and preserves it on recrawl', async () => {
    const source = await createSource();
    await runGamePulseCheck();
    expect((await prisma.source.findUniqueOrThrow({ where: { id: source.id } })).firstIngestAt).toBeNull();
    expect((await listAdminSources())[0].latestCheck).toMatchObject({ parsedCount: 0, newCount: 0, revisedCount: 0, isBackfill: false });

    const old = rawItem({
      externalId: 'baseline',
      url: 'https://example.test/baseline',
      title: '历史回填',
      content: '首次抓取出现的历史内容',
      publishedAt: publishedAt()
    });
    mocks.setAdapterItems([old]);
    expect(await runGamePulseCheck()).toMatchObject({ newItems: 1, failedSources: 0 });
    const first = await prisma.feedItem.findFirstOrThrow({ where: { sourceId: source.id } });
    expect(first.isSourceBackfill).toBe(true);
    expect(first.publishedAt?.toISOString()).toBe(old.publishedAt?.toISOString());
    expect(await prisma.notification.count({ where: { feedItemId: first.id } })).toBe(0);
    expect((await prisma.source.findUniqueOrThrow({ where: { id: source.id } })).firstIngestAt).toBeInstanceOf(Date);

    const fresh = rawItem({
      externalId: 'fresh',
      url: 'https://example.test/fresh',
      title: '新发现的消息',
      content: '源没有给出可用时间的新增报道',
      publishedAt: new Date(NaN)
    });
    mocks.setAdapterItems([{ ...old, title: '历史回填（标题修正）' }, fresh]);
    expect(await runGamePulseCheck()).toMatchObject({ newItems: 1, failedSources: 0 });
    expect(await prisma.feedItem.findUniqueOrThrow({ where: { id: first.id } }))
      .toMatchObject({ isSourceBackfill: true, title: '历史回填（标题修正）', createdAt: first.createdAt });
    expect(await prisma.feedItem.findFirstOrThrow({ where: { sourceId: source.id, externalId: 'fresh' } }))
      .toMatchObject({ isSourceBackfill: false, publishedAt: null });
    expect(await runGamePulseCheck()).toMatchObject({ newItems: 0, failedSources: 0 });
    expect(await prisma.feedItem.count({ where: { sourceId: source.id } })).toBe(2);
  });

  test('stale manual retries preserve already claimed and completed tasks', async () => {
    const source = await createSource();
    const item = await seedFeedItem({
      sourceId: source.id, game: source.game, externalId: 'stale-retry', url: 'https://example.test/stale-retry',
      title: '状态重试验收', content: '用于重试状态校验的隔离样本。', publishedAt: publishedAt()
    });
    const task = await prisma.analysisTask.create({
      data: { feedItemId: item.id, status: 'running', dedupeKey: item.id, startedAt: new Date() }
    });
    await expect(retryAnalysisTask(task.id)).rejects.toThrow('no longer failed');
    expect(await prisma.analysisTask.findUniqueOrThrow({ where: { id: task.id } })).toEqual(task);

    const completed = await prisma.analysisTask.update({
      where: { id: task.id }, data: { status: 'completed', dedupeKey: null, completedAt: new Date() }
    });
    await expect(retryAnalysisTask(task.id)).rejects.toThrow('no longer failed');
    expect(await prisma.analysisTask.findUniqueOrThrow({ where: { id: task.id } })).toEqual(completed);
    expect(mocks.providerInputs).toHaveLength(0);
  });

  test('keeps the item, original link and known date when an RSS GUID and tracking parameters change', async () => {
    const source = await createSource();
    const before = rawItem({ externalId: 'old-GUID', url: 'http://www.example.test/article/42?b=2&utm_source=old&a=1',
      title: '同源原文', content: '原始正文', publishedAt: publishedAt() });
    const saved = await seedFeedItem({ ...before, publishedAt: publishedAt(), sourceId: source.id, game: source.game });
    await prisma.feedItem.update({ where: { id: saved.id }, data: { identityKey: 'external:old-guid', isSourceBackfill: true } });
    mocks.setAdapterItems([{ ...before, url: 'https://example.test/article/42?a=1&b=2&utm_source=new#comments',
      externalId: 'new-GUID', content: '编辑后的正文', publishedAt: undefined }]);
    expect(await runGamePulseCheck()).toMatchObject({ newItems: 0, failedSources: 0 });
    expect(await prisma.feedItem.findUniqueOrThrow({ where: { id: saved.id } })).toMatchObject({
      content: '编辑后的正文', url: before.url, externalId: 'new-GUID', publishedAt: before.publishedAt,
      createdAt: saved.createdAt, isSourceBackfill: true
    });
    expect(await runGamePulseCheck()).toMatchObject({ newItems: 0, failedSources: 0 });
    expect(await prisma.feedItem.count({ where: { sourceId: source.id } })).toBe(1);
    expect(await prisma.analysisTask.count({ where: { feedItemId: saved.id } })).toBe(1);
    expect(await prisma.notification.count()).toBe(0);
  });

  test('retains a mixed-case BV original across old uppercase keys without swallowing a distinct case-sensitive BVID', async () => {
    const source = await createSource();
    const original = 'https://www.bilibili.com/video/BV112wXzUEUX';
    const first = rawItem({ externalId: original, url: original, title: '同标题', content: '第一份原文', publishedAt: publishedAt() });
    const saved = await seedFeedItem({ ...first, publishedAt: publishedAt(), sourceId: source.id, game: source.game });
    await prisma.feedItem.update({ where: { id: saved.id }, data: { identityKey: 'bilibili:BV112WXZUEUX' } });
    const second = { ...first, externalId: 'BV112WXZUEUX', url: original.replace('2wXz', '2WXZ'), content: '另一份原文' };
    mocks.setAdapterItems([second, { ...first, externalId: 'BV112wXzUEUX' }]);
    expect(await runGamePulseCheck()).toMatchObject({ newItems: 1, failedSources: 0 });
    expect(await runGamePulseCheck()).toMatchObject({ newItems: 0, failedSources: 0 });
    expect(await prisma.feedItem.findUniqueOrThrow({ where: { id: saved.id } })).toMatchObject({ url: original, content: first.content });
    expect(await prisma.feedItem.count({ where: { sourceId: source.id } })).toBe(2);
  });

  test('an identity-only migration preserves observation times, hidden state, analysis and queue', async () => {
    const source = await createSource();
    const item = rawItem({ externalId: '123', url: 'https://www.miyoushe.com/ys/article/123', title: '原文', content: '未改动的正文', publishedAt: publishedAt() });
    const original = await seedFeedItem({ ...item, publishedAt: publishedAt(), sourceId: source.id, game: source.game });
    const old = await prisma.feedItem.update({ where: { id: original.id }, data: {
      identityKey: 'miyoushe:ys:123', contentHash: 'legacy-hash', authorName: source.name, hidden: true,
      fetchedAt: new Date('2026-10-02T00:00:00Z'), updatedAt: new Date('2026-10-03T00:00:00Z'),
      analysis: { create: { status: 'completed', visibility: 'muted', summary: '已处理' } }
    } });
    const before = await prisma.analysis.findUniqueOrThrow({ where: { feedItemId: old.id } });
    mocks.setAdapterItems([{ ...item, externalId: item.url, publishedAt: undefined }]);
    expect(await runGamePulseCheck()).toMatchObject({ newItems: 0, failedSources: 0 });
    expect(await prisma.feedItem.findUniqueOrThrow({ where: { id: old.id } })).toMatchObject({
      id: old.id, identityKey: 'v2:miyoushe:ys:123', hidden: true, fetchedAt: old.fetchedAt, updatedAt: old.updatedAt,
      createdAt: old.createdAt, publishedAt: old.publishedAt, url: old.url
    });
    expect(await prisma.analysis.findUniqueOrThrow({ where: { feedItemId: old.id } })).toEqual(before);
    expect((await listAdminSources())[0].latestCheck).toMatchObject({ parsedCount: 1, newCount: 0, revisedCount: 0 });
    expect(await prisma.analysisTask.count({ where: { feedItemId: old.id } })).toBe(0);
    mocks.setAdapterItems([{ ...item, content: '真正的来源更正' }]);
    await runGamePulseCheck();
    expect(await prisma.feedItem.findUniqueOrThrow({ where: { id: old.id } })).toMatchObject({ hidden: true, content: '真正的来源更正' });
    expect(await prisma.analysis.findUniqueOrThrow({ where: { feedItemId: old.id } })).toMatchObject({ status: 'pending', visibility: 'muted' });
  });

  test('distinguishes simultaneous articles sharing a GUID and refuses ambiguous homepage-only evidence', async () => {
    const source = await createSource();
    const first = rawItem({ externalId: 'reused', url: 'https://example.test/news/11', title: '每周公告', content: '本周公告', publishedAt: publishedAt() });
    const second = { ...first, url: 'https://example.test/news/22' };
    mocks.setAdapterItems([first, second]);
    expect(await runGamePulseCheck()).toMatchObject({ newItems: 2, failedSources: 0 });
    mocks.setAdapterItems([second, first]);
    expect(await runGamePulseCheck()).toMatchObject({ newItems: 0, failedSources: 0 });
    const third = { ...first, url: 'https://example.test/news/33' };
    mocks.setAdapterItems([{ ...first, url: 'https://example.test/', content: '无法确认归属的更正' }, third]);
    expect(await runGamePulseCheck()).toMatchObject({ newItems: 1, failedSources: 1 });
    const persisted = await prisma.feedItem.findMany({ where: { sourceId: source.id }, orderBy: { url: 'asc' } });
    expect(persisted.map(row => row.url)).toEqual([first.url, second.url, third.url]);
    expect(persisted.every(row => row.content === first.content)).toBe(true);
  });

  test('rolls back a new item when its analysis task cannot be written', async () => {
    const source = await createSource();
    const externalId = unique('external');
    const url = `https://example.test/${externalId}`;
    const fetchedAt = publishedAt();
    mocks.setAdapterItems([
      rawItem({
        externalId,
        url,
        title: '匿名新公告',
        content: '这是一条用于验证采集入队事务整体回滚的匿名公告正文。',
        publishedAt: fetchedAt
      })
    ]);

    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER ${FAIL_TASK_TRIGGER} BEFORE INSERT ON "AnalysisTask" `
      + `BEGIN SELECT RAISE(ABORT, 'forced analysis task failure'); END;`
    );

    const result = await runGamePulseCheck();

    expect(result.failedSources).toBe(1);
    expect(result.newItems).toBe(0);
    expect(await prisma.feedItem.count({ where: { sourceId: source.id } })).toBe(0);
    expect(await prisma.analysisTask.count({ where: { feedItem: { sourceId: source.id } } })).toBe(0);
    expect(await prisma.notification.count({ where: { feedItem: { sourceId: source.id } } })).toBe(0);

    const refreshed = await prisma.source.findUniqueOrThrow({ where: { id: source.id } });
    expect(refreshed.healthStatus).toBe('failed');
    expect(refreshed.lastSuccessAt).toBeNull();
  });

  test('counts committed items when a later entry fails and resumes without counting duplicates', async () => {
    const source = await createSource();
    mocks.setAdapterItems(['first', 'second'].map(externalId => rawItem({
      externalId, url: `https://example.test/${externalId}`, title: externalId,
      content: '采集计数验收样本。', publishedAt: publishedAt()
    })));
    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER ${FAIL_TASK_TRIGGER} BEFORE INSERT ON "AnalysisTask"
       WHEN (SELECT externalId FROM FeedItem WHERE id = NEW.feedItemId) = 'second'
       BEGIN SELECT RAISE(ABORT, 'forced second entry failure'); END;`
    );

    expect(await runGamePulseCheck()).toMatchObject({ failedSources: 1, newItems: 1 });
    expect((await listAdminSources())[0].latestCheck).toMatchObject({
      status: 'failed', parsedCount: 2, newCount: 1, revisedCount: 0, isBackfill: true
    });
    expect(await prisma.feedItem.count({ where: { sourceId: source.id } })).toBe(1);
    await prisma.$executeRawUnsafe(`DROP TRIGGER ${FAIL_TASK_TRIGGER}`);
    expect(await runGamePulseCheck()).toMatchObject({ failedSources: 0, newItems: 1 });
    expect((await listAdminSources())[0].latestCheck).toMatchObject({
      status: 'healthy', parsedCount: 2, newCount: 1, revisedCount: 0, isBackfill: true
    });
    expect(await prisma.feedItem.count({ where: { sourceId: source.id } })).toBe(2);
  });

  test('rolls back a body update when its analysis task cannot be written', async () => {
    const source = await createSource();
    const externalId = unique('external');
    const url = `https://example.test/${externalId}`;
    const fetchedAt = publishedAt();
    const originalContent = '原始匿名正文，内容长度足够用于验证任务写入失败时的回滚。';
    const seeded = await seedFeedItem({
      sourceId: source.id,
      game: source.game,
      externalId,
      url,
      title: '匿名更新公告',
      content: originalContent,
      publishedAt: fetchedAt
    });
    mocks.setAdapterItems([
      rawItem({
        externalId,
        url,
        title: '匿名更新公告',
        content: '更新后的匿名正文，内容长度足够用于验证任务写入失败时的回滚。',
        publishedAt: fetchedAt
      })
    ]);

    await prisma.$executeRawUnsafe(
      `CREATE TRIGGER ${FAIL_TASK_TRIGGER} BEFORE INSERT ON "AnalysisTask" `
      + `BEGIN SELECT RAISE(ABORT, 'forced analysis task failure'); END;`
    );

    const result = await runGamePulseCheck();

    expect(result.failedSources).toBe(1);
    const latest = await prisma.feedItem.findUniqueOrThrow({ where: { id: seeded.id } });
    expect(latest.content).toBe(originalContent);
    expect((await listAdminSources())[0].latestCheck).toMatchObject({ status: 'failed', parsedCount: 1, newCount: 0, revisedCount: 0 });
    expect(await prisma.analysisTask.count({ where: { feedItemId: seeded.id } })).toBe(0);
  });

  test('analyzes the latest body when content changes while the provider is waiting', async () => {
    const source = await createSource();
    const externalId = unique('external');
    const url = `https://example.test/${externalId}`;
    const fetchedAt = publishedAt();
    const firstVersion = '第一版匿名正文，包含足够长度以触发完整分析流程。';
    const secondVersion = '第二版匿名正文，在 AI 等待期间更新，必须得到最新分析。';
    const seeded = await seedFeedItem({
      sourceId: source.id,
      game: source.game,
      externalId,
      url,
      title: '匿名版本公告',
      content: firstVersion,
      publishedAt: fetchedAt
    });
    expect(await createAnalysisTaskIfAbsent(seeded.id)).toBe(true);

    mocks.setProviderMode('deferred');
    const processing = processAnalysisQueue();
    await waitFor(() => mocks.deferredCalls.length === 1, 'the first provider call');
    expect(mocks.providerInputs[0].content).toBe(firstVersion);

    mocks.setAdapterItems([
      rawItem({
        externalId,
        url,
        title: '匿名版本公告',
        content: secondVersion,
        publishedAt: fetchedAt
      })
    ]);
    const check = await runGamePulseCheck();
    expect(check.failedSources).toBe(0);
    expect((await prisma.feedItem.findUniqueOrThrow({ where: { id: seeded.id } })).content)
      .toBe(secondVersion);

    const firstCall = mocks.deferredCalls[0];
    firstCall.resolve({
      analysis: {
        category: 'announcement',
        importance: 'low',
        visibility: 'public',
        confidence: 50,
        summary: '第一版过期分析',
        reason: '模拟旧版本结果',
        dedupKeywords: []
      },
      provider: 'mock',
      model: 'mock-model'
    });

    await waitFor(() => mocks.deferredCalls.length === 2, 'the second provider call');
    expect(mocks.providerInputs[1].content).toBe(secondVersion);
    mocks.deferredCalls[1].resolve({
      analysis: {
        category: 'announcement',
        importance: 'medium',
        visibility: 'public',
        confidence: 80,
        summary: '第二版最新分析',
        reason: '模拟最新结果',
        dedupKeywords: []
      },
      provider: 'mock',
      model: 'mock-model'
    });
    await processing;

    const analysis = await prisma.analysis.findUniqueOrThrow({ where: { feedItemId: seeded.id } });
    expect(analysis.status).toBe('completed');
    // The source is not official, but the report still describes an announcement.
    expect(analysis.category).toBe('announcement');
    expect(analysis.summary).toBe('第二版最新分析');
    const task = await prisma.analysisTask.findFirstOrThrow({ where: { feedItemId: seeded.id } });
    expect(task).toMatchObject({ status: 'completed', dedupeKey: null });
  });

  test('does not lose the follow-up analysis when content changes after the result write', async () => {
    const source = await createSource();
    const externalId = unique('external');
    const url = `https://example.test/${externalId}`;
    const fetchedAt = publishedAt();
    const firstVersion = '结果写入阶段的旧正文，长度足够触发完整分析流程。';
    const secondVersion = '结果写入之后更新的新正文，不能遗漏后续分析任务。';
    const seeded = await seedFeedItem({
      sourceId: source.id,
      game: source.game,
      externalId,
      url,
      title: '匿名竞态公告',
      content: firstVersion,
      publishedAt: fetchedAt
    });
    expect(await createAnalysisTaskIfAbsent(seeded.id)).toBe(true);

    let hookRuns = 0;
    mocks.setAfterEnsureAnalysis(async () => {
      hookRuns++;
      mocks.setAdapterItems([
        rawItem({
          externalId,
          url,
          title: '匿名竞态公告',
          content: secondVersion,
          publishedAt: fetchedAt
        })
      ]);
      const check = await runGamePulseCheck();
      expect(check.failedSources).toBe(0);
    });

    await processAnalysisQueue();

    expect(hookRuns).toBe(1);
    expect(mocks.providerInputs.map(input => input.content)).toEqual([firstVersion, secondVersion]);
    const analysis = await prisma.analysis.findUniqueOrThrow({ where: { feedItemId: seeded.id } });
    expect(analysis.status).toBe('completed');
    expect(analysis.summary).toContain(secondVersion.slice(0, 24));
    const task = await prisma.analysisTask.findFirstOrThrow({ where: { feedItemId: seeded.id } });
    expect(task).toMatchObject({ status: 'completed', dedupeKey: null });
  });

  test('dedupes open tasks and does not requeue a terminal failure on a normal recrawl', async () => {
    const source = await createSource();
    const externalId = unique('external');
    const url = `https://example.test/${externalId}`;
    const fetchedAt = publishedAt();
    const content = '终态失败测试正文，内容长度足够触发完整分析流程。';
    const seeded = await seedFeedItem({
      sourceId: source.id,
      game: source.game,
      externalId,
      url,
      title: '匿名终态公告',
      content,
      publishedAt: fetchedAt
    });

    const previousMaxRetries = process.env.ANALYSIS_TASK_MAX_RETRIES;
    process.env.ANALYSIS_TASK_MAX_RETRIES = '0';
    let failedTaskId = '';
    try {
      expect(await createAnalysisTaskIfAbsent(seeded.id)).toBe(true);
      expect(await createAnalysisTaskIfAbsent(seeded.id)).toBe(false);
      await expect(prisma.analysisTask.create({
        data: { feedItemId: seeded.id, dedupeKey: seeded.id }
      })).rejects.toMatchObject({ code: 'P2002' });
      expect(await prisma.analysisTask.count({ where: { feedItemId: seeded.id } })).toBe(1);

      mocks.setProviderMode('reject');
      await processAnalysisQueue();

      const failedTask = await prisma.analysisTask.findFirstOrThrow({ where: { feedItemId: seeded.id } });
      failedTaskId = failedTask.id;
      expect(failedTask).toMatchObject({ status: 'failed', retryCount: 1, dedupeKey: null });
      expect(failedTask.nextRunAt.getUTCFullYear()).toBe(9999);
    } finally {
      if (previousMaxRetries === undefined) delete process.env.ANALYSIS_TASK_MAX_RETRIES;
      else process.env.ANALYSIS_TASK_MAX_RETRIES = previousMaxRetries;
    }

    mocks.setProviderMode('success');
    mocks.setAdapterItems([
      rawItem({ externalId, url, title: '匿名终态公告', content, publishedAt: fetchedAt })
    ]);
    const normalRecrawl = await runGamePulseCheck();
    expect(normalRecrawl.failedSources).toBe(0);
    expect(await prisma.analysisTask.count({ where: { feedItemId: seeded.id } })).toBe(1);

    await processAnalysisQueue();
    const stillFailed = await prisma.analysisTask.findUniqueOrThrow({ where: { id: failedTaskId } });
    expect(stillFailed.status).toBe('failed');
    expect(mocks.providerInputs).toHaveLength(1);

    const secondVersion = '正文变化后的新版本，应当允许普通重抓重新入队分析。';
    mocks.setAdapterItems([
      rawItem({ externalId, url, title: '匿名终态公告', content: secondVersion, publishedAt: fetchedAt })
    ]);
    const contentChange = await runGamePulseCheck();
    expect(contentChange.failedSources).toBe(0);
    expect(await prisma.analysisTask.count({ where: { feedItemId: seeded.id } })).toBe(2);

    await processAnalysisQueue();
    const followUp = await prisma.analysisTask.findFirstOrThrow({
      where: { feedItemId: seeded.id, id: { not: failedTaskId } }
    });
    expect(followUp.status).toBe('completed');
    const analysis = await prisma.analysis.findUniqueOrThrow({ where: { feedItemId: seeded.id } });
    expect(analysis.status).toBe('completed');
    expect(analysis.summary).toContain(secondVersion.slice(0, 24));
  });
});
