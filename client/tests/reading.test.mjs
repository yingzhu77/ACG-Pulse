import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';

// Use the project's compiler so this suite also runs on the Node 20 CI image.
async function loadSource(name, folder = '../src/lib') {
  const source = await readFile(new URL(`${folder}/${name}.ts`, import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
  });
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`);
}

const { FEATURED_GAME_KEY, readFeaturedGame, writeFeaturedGame, resolveFeaturedGame } = await loadSource('featuredPreference');
const { readingCopy } = await loadSource('readingCopy', '../../server/src/shared');
const { createEventReadState } = await loadSource('eventReadState');
const { createFavoriteStore, LEGACY_FAVORITES_KEY } = await loadSource('favoriteStore');
const { storedValue } = await loadSource('storedValue');
const { coverThumbnail } = await loadSource('coverThumbnail');

test('request small card images from supported CDNs without altering other image URLs', () => {
  const mihoyo = 'https://upload-bbs.miyoushe.com/upload/2026/12/02/123/' + 'a'.repeat(32) + '_123.png';
  const bilibili = 'https://i2.hdslb.com/bfs/archive/' + 'a'.repeat(40) + '.jpg';
  assert.equal(coverThumbnail(mihoyo), mihoyo + '?x-oss-process=image/resize,w_320/format,webp');
  assert.equal(coverThumbnail(bilibili), bilibili + '@320w.webp');
  for (const url of [mihoyo + '?signature=sample', bilibili + '@160w.webp', mihoyo.replace('.png', '.gif'),
    mihoyo.replace('miyoushe.com', 'miyoushe.com.example'), '/local-cover.jpg', 'https://other.example/a.jpg']) {
    assert.equal(coverThumbnail(url), url);
  }
});

function memoryStorage() {
  const values = new Map();
  const storage = () => ({
    get length() { return values.size; },
    key: index => [...values.keys()][index] ?? null,
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key)
  });
  return { storage, values };
}

test('favorites from open tabs merge, with legacy IDs, removal and canonical aliases preserved on reopen', () => {
  const { storage, values } = memoryStorage();
  values.set(LEGACY_FAVORITES_KEY, JSON.stringify(['legacy', 'first', 'legacy']));
  const a = createFavoriteStore(storage), b = createFavoriteStore(storage);
  assert.deepEqual(a.list(), ['legacy', 'first']);
  assert.deepEqual(b.list(), a.list());
  a.save('a', true);
  b.save('b', true);
  b.resolveAliases(new Map([['legacy', 'canonical']]));
  a.save('first', false);
  assert.deepEqual(createFavoriteStore(storage).list(), ['canonical', 'a', 'b']);
  b.save('b', false);
  assert.deepEqual(a.list(), ['canonical', 'a']);
});

test('denied storage keeps tab preferences, session changes and bookmarks usable', () => {
  const denied = () => { throw new Error('blocked'); };
  const tab = storedValue('test', denied);
  assert.equal(tab.get(), null);
  tab.set('local');
  assert.equal(tab.get(), 'local');
  tab.clear();
  assert.equal(tab.get(), null);
  const bookmarks = createFavoriteStore(denied);
  bookmarks.save('article', true);
  assert.deepEqual(bookmarks.list(), ['article']);
  bookmarks.save('article', false);
  assert.deepEqual(bookmarks.list(), []);
});

test('a full store cannot remove a legacy bookmark before its replacement is durable', () => {
  const { storage, values } = memoryStorage();
  values.set(LEGACY_FAVORITES_KEY, JSON.stringify(['old']));
  const full = () => ({ ...storage(), setItem() { throw new Error('full'); } });
  const tab = createFavoriteStore(full);
  assert.equal(tab.resolveAliases(new Map([['old', 'canonical']])), false);
  assert.deepEqual(tab.list(), ['old']);
  assert.deepEqual(createFavoriteStore(storage).list(), ['old']);
});

test('read events reopen only for unseen substantive reports, including simultaneous updates', () => {
  const { storage } = memoryStorage();
  const tab = createEventReadState(storage);
  const other = createEventReadState(storage);
  assert.equal(tab.hasRead('evt-a', []), false);
  tab.markRead('evt-a', []);
  assert.equal(other.hasRead('evt-a', []), true);
  assert.equal(other.hasRead('evt-b', []), false);
  assert.equal(other.hasRead('evt-a', ['progress-1']), false);
  other.markRead('evt-a', ['progress-1', 'progress-2']);
  tab.markRead('evt-a', ['progress-1']); // A delayed tab cannot overwrite the newer view.
  assert.equal(tab.hasRead('evt-a', ['progress-2', 'progress-1']), true);
  assert.equal(tab.hasRead('evt-a', ['progress-2']), true); // Withdrawing an old report adds no news.
  assert.equal(tab.hasRead('evt-a', ['progress-2', 'progress-3']), false);
  assert.equal(other.onlyUnread(), false);
  tab.setOnlyUnread(true);
  assert.equal(other.onlyUnread(), true);
});

test('blocked local storage still supports reading and filtering for this session', () => {
  const state = createEventReadState(() => { throw new Error('Storage unavailable'); });
  state.markRead('evt-a', ['progress']);
  state.setOnlyUnread(true);
  assert.equal(state.hasRead('evt-a', ['progress']), true);
  assert.equal(state.hasRead('evt-a', ['additional']), false);
  assert.equal(state.onlyUnread(), true);
  state.setOnlyUnread(false);
  assert.equal(state.onlyUnread(), false);
});

test('saved work is recovered after reload and clear persists all works', () => {
  const { storage, values } = memoryStorage();
  assert.equal(readFeaturedGame(storage), '');
  writeFeaturedGame('鸣砂邮局', storage);
  assert.equal(readFeaturedGame(storage), '鸣砂邮局');
  assert.equal(resolveFeaturedGame(readFeaturedGame(storage), ['雾港纪行', '鸣砂邮局']), '鸣砂邮局');
  writeFeaturedGame('', storage);
  assert.equal(readFeaturedGame(storage), '');
  assert.equal(values.has(FEATURED_GAME_KEY), false);
});

test('malformed preferences, removed sources and storage denial fall back safely', () => {
  const { storage, values } = memoryStorage();
  for (const stored of ['broken', '[]', '{"game":"鸣砂邮局"}', JSON.stringify('a\u0000b'), JSON.stringify('a'.repeat(101))]) {
    values.set(FEATURED_GAME_KEY, stored);
    assert.equal(readFeaturedGame(storage), '');
  }
  assert.equal(resolveFeaturedGame('已移除作品', null), '已移除作品', 'configuration is not yet known');
  assert.equal(resolveFeaturedGame('已移除作品', ['鸣砂邮局']), '');
  assert.equal(resolveFeaturedGame('已移除作品', []), '');
  const blocked = () => { throw new Error('SecurityError'); };
  assert.equal(readFeaturedGame(blocked), '');
  assert.doesNotThrow(() => writeFeaturedGame('鸣砂邮局', blocked));
  assert.doesNotThrow(() => writeFeaturedGame('', blocked));
});

test('only show an impact sentence that adds information beyond title and summary', () => {
  const title = '鸣砂邮局宣布 2.0 更新';
  const summary = '鸣砂邮局将于 11 月 20 日发布更新，加入可探索的北站区域。';
  const displayedImpact = impact => readingCopy({ canonicalTitle: title, summary, editorial: { summaryStatus: 'available', impact } }).impact;
  assert.equal(displayedImpact('鸣砂邮局宣布2.0更新。'), null);
  assert.equal(displayedImpact('加入可探索的北站区域！'), null);
  assert.equal(displayedImpact('建议关注。'), null);
  assert.equal(displayedImpact('已经预约的账号可以直接进入公开测试。'), '已经预约的账号可以直接进入公开测试。');
});

test('an absent or unusable summary never shows a stale impact sentence', () => {
  for (const summaryStatus of ['available', 'insufficient', 'failed', 'pending', 'unavailable']) {
    const copy = readingCopy({
      canonicalTitle: '公告', summary: summaryStatus === 'available' ? '  ' : '旧摘要',
      editorial: { summaryStatus, impact: '旧版活动仅限预约用户参加。' }
    });
    assert.equal(copy.hasSummary, false);
    assert.equal(copy.impact, null);
    assert.match(copy.text, /请查看原文/);
  }
});
