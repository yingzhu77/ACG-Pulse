import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { vi } from 'vitest';

vi.mock('../../db.js', async () => {
  const { PrismaClient } = await import('@prisma/client');
  const { join } = await import('node:path');
  const base = process.env.ACG_PULSE_TEST_DATABASE_URL!;
  const target = join(process.env.ACG_PULSE_TEST_TEMP_ROOT!, 'events.db');
  const template = new PrismaClient({ datasourceUrl: base });
  try {
    await template.$executeRaw`VACUUM INTO ${target}`;
  } finally {
    await template.$disconnect();
  }
  return { prisma: new PrismaClient({ datasourceUrl: `file:${target}` }) };
});

import { prisma } from '../../db.js';
import { archiveFeedOverflow, eventProjection, isEventRoundup, splitEventItem, syncEvents } from '../services/events.js';
import { aggregateFeedItemsToStories } from '../storyAggregation.js';
import { buildFeedItemIdentityKey } from '../itemIdentity.js';
import storiesRouter from '../routes/stories.js';
import { ensureFTS5, isFTS5Ready } from '../search.js';

const game = '终末地-事件验收';
const run = randomUUID();
const start = Date.parse('2026-11-15T01:00:00Z');
const at = (hour: number) => new Date(start + hour * 3_600_000);
let sourceId: string;
let secondSourceId: string;
let server: ReturnType<ReturnType<typeof express>['listen']>;
let base: string;

async function add(input: { n: string; title: string; hour: number; url?: string; game?: string; source?: string; body?: string; category?: string; itemKind?: string; visibility?: 'public' | 'muted' | 'hidden' }) {
  return prisma.feedItem.create({ data: {
    sourceId: input.source || sourceId,
    game: input.game ?? game,
    sourceType: 'rss',
    itemKind: input.itemKind || 'official_post',
    externalId: input.n,
    title: input.title,
    content: input.body || `测试材料：${input.title}。玩家需要完成序章后查看新增区域。`,
    url: input.url || `https://fixture.example/edition/${input.n}`,
    contentHash: `${run}-${input.n}`,
    publishedAt: at(input.hour),
    createdAt: at(input.hour + 0.01),
    fetchedAt: at(input.hour + 0.01),
    analysis: { create: {
      status: 'completed', category: input.category || 'version', importance: 'high', visibility: input.visibility || 'public',
      summary: '区域开放前需要完成序章。', reason: '影响玩家前往新区域',
      dedupKeywords: '["官方","公告","版本","更新"]'
    } }
  }, include: { source: true, analysis: true } });
}

beforeAll(async () => {
  const files = await prisma.$queryRawUnsafe<Array<{ file: string }>>('PRAGMA database_list');
  expect(files[0].file).toBe(join(process.env.ACG_PULSE_TEST_TEMP_ROOT!, 'events.db'));
  // The clone is separate, so remove any unrelated rows snapshotted from shared tests.
  await prisma.source.deleteMany();
  await prisma.event.deleteMany();
  await prisma.setting.deleteMany({ where: { key: 'persistent_event_legacy_bridge_v1' } });
  sourceId = (await prisma.source.create({ data: { name: `官方 ${run}`, game, type: 'rss', isOfficial: true } })).id;
  secondSourceId = (await prisma.source.create({ data: { name: `社区转述 ${run}`, game, type: 'rss' } })).id;
  const app = express();
  app.use(storiesRouter);
  server = await new Promise<ReturnType<typeof app.listen>>(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve());
  await prisma.$disconnect();
});

describe('persistent events and archive', () => {
  it('keeps IDs across new same-event coverage, title edits, filters, and DB reconnect', async () => {
    const primary = await add({ n: 'preview', title: '《丹青渡》1.1 版本前瞻', hour: 0 });
    const legacy = aggregateFeedItemsToStories([primary])[0].id;
    await Promise.all([syncEvents(), syncEvents()]);
    const id = (await prisma.feedItem.findUniqueOrThrow({ where: { id: primary.id } })).eventId!;
    expect(id).toMatch(/^evt_/);
    expect(await eventProjection(legacy)).toMatchObject({ id, progress: [], lastProgressAt: null });

    const copied = await add({
      n: 'repost', title: '不同标题的转述', hour: 1,
      url: `${primary.url}?utm_source=repost`, source: secondSourceId
    });
    const patch = await add({ n: 'patch', title: '《丹青渡》1.1 版本更新说明', hour: 26 });
    const unrelated = await add({ n: 'contest', title: '《丹青渡》1.1 创作者征集活动', hour: 27 });
    const differentEvent = await add({ n: 'different', title: '《海风港》1.1 版本活动指南', hour: 28 });
    await Promise.all([syncEvents(), syncEvents()]);
    await prisma.feedItem.update({ where: { id: primary.id }, data: { title: '《丹青渡》1.1 版本前瞻（标题更正）' } });

    const members = await prisma.feedItem.findMany({ where: { source: { game } } });
    expect(members.find(item => item.id === copied.id)).toMatchObject({ eventId: id, eventProgress: false });
    expect(members.find(item => item.id === patch.id)).toMatchObject({ eventId: id, eventProgress: true });
    expect(members.find(item => item.id === unrelated.id)?.eventId).not.toBe(id);
    expect(members.find(item => item.id === differentEvent.id)?.eventId).not.toBe(id);
    const first = await (await fetch(`${base}/stories?sourceId=${sourceId}`)).json();
    const second = await (await fetch(`${base}/stories?sourceId=${secondSourceId}`)).json();
    expect(first.data.some((row: { id: string }) => row.id === id)).toBe(true);
    expect(second.data).toHaveLength(1);
    expect(second.data[0].id).toBe(id);

    const independent = new PrismaClient({ datasourceUrl: `file:${join(process.env.ACG_PULSE_TEST_TEMP_ROOT!, 'events.db')}` });
    try {
      expect((await independent.feedItem.findUniqueOrThrow({ where: { id: primary.id } })).eventId).toBe(id);
      expect(await independent.event.count({ where: { game } })).toBe(3);
    } finally {
      await independent.$disconnect();
    }
    const detail = await (await fetch(`${base}/stories/${id}`)).json();
    expect(detail.data).toMatchObject({ id, itemCount: 2, firstPublishedAt: at(0).toISOString(), lastProgressAt: at(26).toISOString() });
    expect(detail.data.progress.map((item: { id: string }) => item.id)).toEqual([patch.id]);

    await archiveFeedOverflow(1);
    expect(await prisma.feedItem.count({ where: { game, eventArchived: false, hidden: false } })).toBe(1);
    expect((await eventProjection(legacy))?.id).toBe(id);
    expect((await eventProjection(id))?.sources.map(source => source.url)).toContain(primary.url);
    expect((await eventProjection(id))?.progress.map(item => item.id)).toContain(patch.id);
    expect(await prisma.feedItem.findUnique({ where: { id: copied.id } })).toBeNull();

    const newId = await splitEventItem(patch.id);
    expect(newId).not.toBe(id);
    expect(await splitEventItem(patch.id)).toBe(newId);
    expect((await eventProjection(id))?.items.map(item => item.id)).toEqual([primary.id]);
    expect(await eventProjection(legacy)).toBeNull();
    const correctedCopy = await add({ n: 'corrected-copy', title: '转述更新说明', hour: 30, url: patch.url, source: secondSourceId });
    await syncEvents();
    expect(await prisma.feedItem.findUnique({ where: { id: correctedCopy.id } })).toMatchObject({
      eventId: newId,
      eventProgress: false
    });

    await prisma.feedItem.update({ where: { id: primary.id }, data: { hidden: true } });
    expect((await fetch(`${base}/stories/${id}`)).status).toBe(404);
  });

  it('keeps materially different official hotfix reports in one event without repeated bulletins', async () => {
    const launch = await add({ n: 'hotfix-anchor', title: '《极昼》2.1 版本更新说明', hour: 40 });
    await syncEvents();
    const one = await add({ n: 'hotfix-first', title: '《极昼》2.1 版本热修公告', hour: 44,
      body: '修复了在中继站接取护送任务时无法进入极昼港的问题。' });
    const two = await add({ n: 'hotfix-second', title: '《极昼》2.1 版本热修公告', hour: 51,
      body: '背景说明。'.repeat(65) + '修复了切换无障碍设置后无法打开仓库的问题，恢复领取补给奖励。' });
    const copy = await add({ n: 'hotfix-copy', title: '《极昼》2.1 版本热修同步公告', hour: 55,
      body: '修复了切换无障碍设置后无法打开仓库的问题，恢复领取补给奖励！' });
    const vague = await add({ n: 'hotfix-vague', title: '《极昼》2.1 版本热修公告', hour: 59,
      body: '请以官方公告为准，感谢您的支持。' });
    const thirdParty = await add({ n: 'hotfix-not-official', title: '《极昼》2.1 热修小道消息', hour: 61,
      body: '传闻今日还修复了边境地图坠落问题。', source: secondSourceId });
    const sameOrigin = await add({ n: 'hotfix-retry', title: '《极昼》2.1 版本热修（标题调整）', hour: 63,
      body: '修复了边境地图坠落问题。', url: `${two.url}?utm_source=retry` });
    const generic = await add({ n: 'hotfix-generic', title: '《极昼》2.1 版本热修', hour: 65,
      body: '这次我们修复了玩家们反馈的部分已知问题。' });
    await syncEvents();
    const id = (await prisma.feedItem.findUniqueOrThrow({ where: { id: launch.id } })).eventId!;
    const reads = await Promise.all([one, two, copy, vague, thirdParty, sameOrigin, generic]
      .map(row => prisma.feedItem.findUniqueOrThrow({ where: { id: row.id } })));
    expect(reads.map(row => [row.eventId, row.eventProgress])).toEqual([
      [id, true], [id, true], [id, false], [id, false], [id, false], [id, false], [id, false]
    ]);
    expect((await eventProjection(id))?.progress.map(item => item.id)).toEqual([two.id, one.id]);
  });

  it('links an explicit official version PV to launch but does not absorb character PV, creator campaigns or another version', async () => {
    const pv = await add({ n: 'version-pv', title: '《星港》1.4 版本前瞻', category: 'pv', hour: 72 });
    const launch = await add({ n: 'version-launch', title: '《星港》1.4 版本正式上线公告', hour: 98 });
    const character = await add({ n: 'character-pv', title: '《星港》1.4 版本角色PV · 涟漪', category: 'pv', hour: 99 });
    const creator = await add({ n: 'version-creator', title: '《星港》1.4 版本创作者征集活动', category: 'event', hour: 100 });
    const otherVersion = await add({ n: 'other-version', title: '《星港》1.5 版本正式上线公告', hour: 101 });
    const unofficial = await add({ n: 'unofficial-version-pv', title: '《星港》1.4 版本PV二次解析',
      category: 'pv', source: secondSourceId, itemKind: 'creator_video', hour: 102 });
    const vague = await add({ n: 'vague-pv', title: '终末地 · 特别PV', category: 'pv', hour: 103 });
    const otherCampaign = await add({ n: 'other-campaign', title: '《回声》1.4 版本PV', category: 'pv', hour: 104 });
    await syncEvents();
    const id = (await prisma.feedItem.findUniqueOrThrow({ where: { id: pv.id } })).eventId!;
    expect(await prisma.feedItem.findUniqueOrThrow({ where: { id: launch.id } }))
      .toMatchObject({ eventId: id, eventProgress: true });
    const unrelated = await Promise.all([character, creator, otherVersion, unofficial, vague, otherCampaign]
      .map(row => prisma.feedItem.findUniqueOrThrow({ where: { id: row.id } })));
    expect(unrelated.every(row => row.eventId && row.eventId !== id)).toBe(true);
    expect((await eventProjection(id))?.progress.map(item => item.id)).toEqual([launch.id]);
  });


  it('compares concrete repeatable facts rather than date, wording or bulletin URLs', async () => {
    const launch = await add({ n: 'land-anchor', title: '《风洞》4.1 版本更新说明', hour: 109 });
    const notices = await Promise.all([
      add({ n: 'land-refund', title: '《风洞》4.1 版本补偿公告', hour: 110, body: '给受影响玩家补偿 300 嵌晶玉。' }),
      add({ n: 'land-refund-copy', title: '《风洞》4.1 版本补偿同步', hour: 111, body: '发放：嵌晶玉 × 300。' }),
      add({ n: 'land-refund-addition', title: '《风洞》4.1 版本追加补偿', hour: 112, body: '对仍无法登录的玩家发放 500 嵌晶玉。' }),
      add({ n: 'land-delay', title: '《风洞》4.1 版本延期公告', hour: 113, body: '将北门开放延期至11月20日14:00。' }),
      add({ n: 'land-delay-copy', title: '《风洞》4.1 版本延期说明', hour: 114, body: '将北门开放推迟至 11月20日 14：00。' }),
      add({ n: 'land-delay-again', title: '《风洞》4.1 版本延期调整', hour: 115, body: '将北门开放顺延至 11月21日 10:00。' }),
      add({ n: 'land-correct', title: '《风洞》4.1 版本公告更正', hour: 116, body: '将仓库入口改为物资页。' }),
      add({ n: 'land-correct-again', title: '《风洞》4.1 版本更正公告', hour: 117, body: '将故障补偿发放时间更正为11月22日 14:00。' })
    ]);
    await syncEvents();
    const id = (await prisma.feedItem.findUniqueOrThrow({ where: { id: launch.id } })).eventId!;
    const rows = await Promise.all(notices.map(row => prisma.feedItem.findUniqueOrThrow({ where: { id: row.id } })));
    expect(rows.every(row => row.eventId === id)).toBe(true);
    expect(rows.map(row => row.eventProgress)).toEqual([true, false, true, true, false, true, true, true]);
  });

  it('applies the requested visibility when multiple categories are selected', async () => {
    const source = await prisma.source.create({ data: { name: '多分类验收', game, type: 'rss' } });
    const publicItem = await add({ n: 'visibility-open', title: '配乐专辑正式上线', hour: 135,
      source: source.id, category: 'event' });
    const mutedItem = await add({ n: 'visibility-muted', title: '海港版本前瞻发布', hour: 136,
      source: source.id, category: 'version', visibility: 'muted' });
    await add({ n: 'visibility-hidden', title: '沙漠活动彩蛋', hour: 137,
      source: source.id, category: 'event', visibility: 'hidden' });
    await add({ n: 'visibility-other', title: '角色演示短片', hour: 138,
      source: source.id, category: 'pv' });
    const params = new URLSearchParams({ sourceId: source.id });
    params.append('category', 'event');
    params.append('category', 'version');
    for (const [visibility, ids] of [
      ['', [publicItem.id]],
      ['muted', [mutedItem.id]],
      ['all', [publicItem.id, mutedItem.id]]
    ] as const) {
      if (visibility) params.set('visibility', visibility);
      const response = await fetch(`${base}/stories?${params}`);
      expect(response.status).toBe(200);
      const { data } = await response.json();
      const returnedIds = data.flatMap((story: { items: Array<{ id: string }> }) => story.items.map(item => item.id));
      expect(returnedIds.sort()).toEqual([...ids].sort());
    }
  });

  it('finds literal Chinese fragments alongside indexed tokens while keeping public visibility and pagination', async () => {
    const channel = await prisma.source.create({ data: {
      name: '北港通讯编辑部', game, type: 'rss', isOfficial: true
    } });
    const fragment = await add({ n: 'harbor-fragment', title: '《北弦计划》9.2 雾钟码头入口推迟开放',
      body: '计划代号 Pier_17，修复进度达到 95%。', hour: 160, source: channel.id });
    await add({ n: 'harbor-complete', title: '「雾钟码头」灯塔建筑设计稿', hour: 161, source: channel.id });
    const hidden = await add({ n: 'harbor-hide', title: '「雾钟码头」未公开报道', hour: 162, source: channel.id });
    await prisma.feedItem.update({ where: { id: hidden.id }, data: { hidden: true } });
    await ensureFTS5();
    expect(await isFTS5Ready()).toBe(true);
    const request = async (path: string, q: string, page = 1) => {
      const params = new URLSearchParams({ sourceId: channel.id, q, limit: '1', page: String(page) });
      const response = await fetch(`${base}/${path}?${params}`);
      expect(response.status).toBe(200);
      return response.json();
    };
    for (const path of ['items', 'stories']) {
      const first = await request(path, '雾钟码头');
      const second = await request(path, '雾钟码头', 2);
      expect(first.pagination).toMatchObject({ total: 2, totalPages: 2 });
      expect(second.data[0].title ?? second.data[0].canonicalTitle).toBe(fragment.title);
      expect(first.data[0].id).not.toBe(second.data[0].id);
      expect((await request(path, '通讯编辑')).pagination.total).toBe(2);
      expect((await request(path, fragment.title)).pagination.total).toBe(1);
      expect((await request(path, '%')).pagination.total).toBe(1);
      expect((await request(path, '_')).pagination.total).toBe(1);
    }
  });

  it('groups distinctive syndicated reports without a model, retaining both sources and the original event ID', async () => {
    const title = '「云泽图册」北门观测站迁入港区';
    const body = '云泽图册中的北门观测站本周迁入新港区，已兑换的通行证仍然有效。旅行者可以从新渡口直接前往观测站，与驻场研究员交谈并查看新的潮汐记录。';
    const original = await add({ n: 'atlas-origin', title, body, hour: 250 });
    const wrapped = await add({ n: 'atlas-copy', title: `【转载】【${game}】${title}`, body, hour: 251, source: secondSourceId });
    const third = await prisma.source.create({ data: { name: '第三方周刊', game, type: 'rss' } });
    const subtitled = await add({ n: 'atlas-subtitle', title: title + '｜附渡口交通信息', body, hour: 252, source: third.id });
    await prisma.analysis.deleteMany({ where: { feedItemId: { in: [original.id, wrapped.id, subtitled.id] } } });
    await syncEvents();
    const id = (await prisma.feedItem.findUniqueOrThrow({ where: { id: original.id } })).eventId!;
    await Promise.all([syncEvents(), syncEvents()]);
    const response = await (await fetch(`${base}/stories/${id}`)).json();
    expect(response.data).toMatchObject({ id, itemCount: 3, sourceCount: 3, progress: [] });
    expect(response.data.sources.map((entry: { url: string }) => entry.url).sort())
      .toEqual([original.url, wrapped.url, subtitled.url].sort());
  });

  it('keeps recurring posts, conflicting versions and media kinds distinct and declines ambiguous coverage', async () => {
    const title = '港区本期补给兑换中心开放';
    const copy = await add({ n: 'repeat-mirror', title, hour: 270, source: secondSourceId });
    const first = await add({ n: 'repeat-first', title, hour: 271 });
    const next = await add({ n: 'repeat-next', title, hour: 272 });
    const third = await prisma.source.create({ data: { name: '港口通讯', game, type: 'rss' } });
    const ambiguous = await add({ n: 'repeat-ambiguous', title, hour: 273, source: third.id });
    const wrongKind = await add({ n: 'repeat-video', title, hour: 274, itemKind: 'creator_video', source: third.id });
    const a = await add({ n: 'punctuation-a', title: '1.23版本航海日志汇编', hour: 275 });
    const b = await add({ n: 'punctuation-b', title: '12.3版本航海日志汇编', hour: 276, source: secondSourceId });
    const root = 'https://portal.example/';
    const portalA = await add({ n: 'portal-a', title: '盐田展示馆展品说明', url: root, hour: 277 });
    const portalB = await add({ n: 'portal-b', title: '港口乐队航海音乐会', url: root, hour: 278, source: secondSourceId });
    await syncEvents();
    const ids = await Promise.all([copy, first, next, ambiguous, wrongKind, a, b, portalA, portalB].map(async item =>
      (await prisma.feedItem.findUniqueOrThrow({ where: { id: item.id } })).eventId));
    expect(ids.every(Boolean)).toBe(true);
    expect(ids[0]).toBe(ids[1]);
    expect(new Set(ids).size).toBe(ids.length - 1);
  });

  it('recognizes alternate URLs for the same platform article only within its work and preserves manual splits', async () => {
    const title = '雾谷夜航技术演示实录';
    const original = await add({ n: 'platform-origin', title, hour: 300, url: 'https://www.bilibili.com/video/BV161Tr6ME6E/' });
    const copy = await add({ n: 'platform-copy', title: '本周演示视频', hour: 301, source: secondSourceId,
      url: 'https://m.bilibili.com/video/BV161Tr6ME6E?share_source=copy' });
    const other = await add({ n: 'another-work', game: '其他作品', title, hour: 302, url: original.url });
    await syncEvents();
    const id = (await prisma.feedItem.findUniqueOrThrow({ where: { id: original.id } })).eventId!;
    expect(await prisma.feedItem.findUniqueOrThrow({ where: { id: copy.id } })).toMatchObject({ eventId: id, eventProgress: false });
    expect((await prisma.feedItem.findUniqueOrThrow({ where: { id: other.id } })).eventId).not.toBe(id);
    const third = await prisma.source.create({ data: { name: '雾谷新闻', game, type: 'rss' } });
    const independent = await add({ n: 'manual-member', title, hour: 303, source: third.id });
    await syncEvents();
    expect((await prisma.feedItem.findUniqueOrThrow({ where: { id: independent.id } })).eventId).toBe(id);
    const splitId = await splitEventItem(independent.id);
    const fourth = await prisma.source.create({ data: { name: '晚报', game, type: 'rss' } });
    const unresolved = await add({ n: 'manual-ambiguous', title, hour: 304, source: fourth.id });
    const exact = await add({ n: 'manual-repost', title: '单篇转发', url: independent.url, hour: 305, source: secondSourceId });
    await syncEvents();
    const unresolvedId = (await prisma.feedItem.findUniqueOrThrow({ where: { id: unresolved.id } })).eventId;
    expect([id, splitId]).not.toContain(unresolvedId);
    expect((await prisma.feedItem.findUniqueOrThrow({ where: { id: exact.id } })).eventId).toBe(splitId);
    expect((await eventProjection(id))?.id).toBe(id);
  });

  it('matches late exact originals but never rolls a two-week campaign forward through another member', async () => {
    const title = '《潮涌之路》8.1 版本';
    const first = await add({ n: 'horizon-anchor', title: title + '前瞻', hour: 600 });
    await syncEvents();
    const id = (await prisma.feedItem.findUniqueOrThrow({ where: { id: first.id } })).eventId!;
    const launch = await add({ n: 'horizon-launch', title: title + '更新公告', hour: 600 + 13 * 24 });
    await syncEvents();
    expect((await prisma.feedItem.findUniqueOrThrow({ where: { id: launch.id } })).eventId).toBe(id);
    const lateAnnouncement = await add({ n: 'horizon-wrapped', title: title + '维护公告', hour: 600 + 25 * 24 });
    await syncEvents(); // No other input in the batch brings the original anchor back into the time window.
    expect((await prisma.feedItem.findUniqueOrThrow({ where: { id: lateAnnouncement.id } })).eventId).not.toBe(id);
    const sameUrl = await add({ n: 'horizon-exact', title: '原文归档', url: first.url, source: secondSourceId, hour: 1800 });
    await syncEvents();
    expect((await prisma.feedItem.findUniqueOrThrow({ where: { id: sameUrl.id } })).eventId).toBe(id);
    // New collector rows also have a comparable persisted article key even when the URLs differ.
    const otherUrl = await add({ n: 'horizon-tracking', title: '索引中的原文', url: first.url + '?utm_source=reader',
      source: secondSourceId, hour: 2400 });
    const identityKey = buildFeedItemIdentityKey(first);
    await prisma.feedItem.updateMany({ where: { id: { in: [first.id, otherUrl.id] } }, data: { identityKey } });
    await syncEvents();
    expect((await prisma.feedItem.findUniqueOrThrow({ where: { id: otherUrl.id } })).eventId).toBe(id);
  });

  it('keeps news roundups out of a named release while preserving exact copies of the digest', async () => {
    const preview = await add({ n: 'roundup-preview', title: '「边境巡航」3.1 版本前瞻', hour: 2600 });
    await syncEvents();
    const id = (await prisma.feedItem.findUniqueOrThrow({ where: { id: preview.id } })).eventId!;
    const digest = await add({ n: 'roundup-report', title: '本周游戏资讯汇总｜「边境巡航」3.1 版本正式上线、配乐会与画展',
      source: secondSourceId, hour: 2601 });
    const copy = await add({ n: 'roundup-copy', title: '本周新闻回顾', url: digest.url + '?utm_source=copy', hour: 2602 });
    const launch = await add({ n: 'roundup-launch', title: '「边境巡航」3.1 版本正式上线', hour: 2603 });
    await syncEvents();
    const digestId = (await prisma.feedItem.findUniqueOrThrow({ where: { id: digest.id } })).eventId!;
    expect(digestId).not.toBe(id);
    expect(await prisma.feedItem.findUniqueOrThrow({ where: { id: copy.id } })).toMatchObject({ eventId: digestId, eventProgress: false });
    expect(await prisma.feedItem.findUniqueOrThrow({ where: { id: launch.id } })).toMatchObject({ eventId: id, eventProgress: true });
    expect((await eventProjection(id))?.progress.map(item => item.id)).toEqual([launch.id]);
  });

  it('uses official publication times and identical named character trailers to resolve category drift', async () => {
    const outlet = await prisma.source.create({ data: { name: '港区官方视频', game, type: 'rss', isOfficial: true } });
    const title = '角色预告-「云帆：第一阵晨风」';
    const first = await add({ n: 'character-premiere', title, hour: 2700, category: 'pv' });
    const mirror = await add({ n: 'character-mirror', title, hour: 2700.25, source: outlet.id, category: 'character' });
    await prisma.feedItem.update({ where: { id: mirror.id }, data: { createdAt: at(2772) } });
    await syncEvents();
    const unofficial = await add({ n: 'character-unofficial', title, hour: 2700.5, source: secondSourceId, category: 'character' });
    const late = await add({ n: 'character-late', title, hour: 2706, source: outlet.id, category: 'character' });
    const other = await add({ n: 'character-another', title: '角色预告-「云帆：风暴之后」', hour: 2700.4, source: outlet.id, category: 'character' });
    await syncEvents();
    const id = (await prisma.feedItem.findUniqueOrThrow({ where: { id: first.id } })).eventId!;
    expect(await prisma.feedItem.findUniqueOrThrow({ where: { id: mirror.id } })).toMatchObject({ eventId: id, eventProgress: false });
    for (const item of [unofficial, late, other]) {
      expect((await prisma.feedItem.findUniqueOrThrow({ where: { id: item.id } })).eventId).not.toBe(id);
    }
  });

  it('links an official program recap only to the same named version, without treating a recap as new progress', async () => {
    const title = 'V9.8「山间邮局」特别节目丨内容回顾';
    const recap = await add({ n: 'broadcast-recap', title, hour: 2900 });
    const launch = await add({ n: 'broadcast-launch', title: '「山间邮局」9.8版本更新公告', hour: 2980 });
    const duplicate = await add({ n: 'broadcast-repeat', title, hour: 2990 });
    const noVersion = await add({ n: 'broadcast-missing-version', title: '「山间邮局」更新说明', hour: 2994 });
    const otherVersion = await add({ n: 'broadcast-other-version', title: '「山间邮局」9.9版本更新公告', hour: 2995 });
    const unofficial = await add({ n: 'broadcast-fan', title: '「山间邮局」9.8版本预下载', source: secondSourceId, hour: 2996 });
    await syncEvents();
    const id = (await prisma.feedItem.findUniqueOrThrow({ where: { id: recap.id } })).eventId!;
    expect(await prisma.feedItem.findUniqueOrThrow({ where: { id: duplicate.id } })).toMatchObject({ eventId: id, eventProgress: false });
    expect((await eventProjection(id))?.progress.map(item => item.id)).toEqual([launch.id]);
    for (const item of [noVersion, otherVersion, unofficial]) {
      expect((await prisma.feedItem.findUniqueOrThrow({ where: { id: item.id } })).eventId).not.toBe(id);
    }
  });

  it('distinguishes brief showcase recaps from a single title or version overview', () => {
    expect(isEventRoundup({ title: '15分钟带你看完春季游戏展示会' })).toBe(true);
    expect(isEventRoundup({ title: '8分钟速览夏季 State of Play 发布会' })).toBe(true);
    expect(isEventRoundup({ title: '「山间邮局」9.8版本活动一览' })).toBe(false);
    expect(isEventRoundup({ title: '10分钟看完《晨风信号》角色预告 | 游戏展示会' })).toBe(false);
  });

});
