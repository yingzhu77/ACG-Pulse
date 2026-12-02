import { describe, expect, test } from 'vitest';
import { articleUrlKey, buildFeedItemIdentityKey, canonicalizeIdentityUrl, platformArticleKey } from '../itemIdentity.js';

describe('feed item identity', () => {
  test('normalizes Bilibili direct and RSSHub external IDs to the same BV identity', () => {
    const direct = buildFeedItemIdentityKey({
      externalId: 'BV1JEjt6QEuN',
      url: 'https://www.bilibili.com/video/BV1JEjt6QEuN'
    });
    const rss = buildFeedItemIdentityKey({
      externalId: 'https://www.bilibili.com/video/BV1JEjt6QEuN',
      url: 'http://bilibili.com/video/BV1JEjt6QEuN/'
    });

    expect(direct).toBe('v2:bilibili:BV1JEjt6QEuN');
    expect(rss).toBe(direct);
  });

  test('normalizes MiHoYo numeric and URL external IDs from the article URL', () => {
    expect(buildFeedItemIdentityKey({
      externalId: '76088177',
      url: 'https://www.miyoushe.com/ys/article/76088177'
    })).toBe('v2:miyoushe:ys:76088177');
    expect(buildFeedItemIdentityKey({
      externalId: 'https://www.miyoushe.com/ys/article/76088177',
      url: 'https://miyoushe.com/ys/article/76088177'
    })).toBe('v2:miyoushe:ys:76088177');
  });

  test('removes protocol, www, fragments and tracking parameters from generic URLs', () => {
    expect(canonicalizeIdentityUrl(
      'http://www.example.com/post/1/?utm_source=test&b=2&a=1#comments'
    )).toBe('example.com/post/1?a=1&b=2');
  });

  test('keeps stable non-URL external IDs for generic sources', () => {
    expect(buildFeedItemIdentityKey({ externalId: 'POST-ABC', url: 'https://example.com/post' }))
      .toBe('v2:guid:POST-ABC');
  });

  test('requires a recognized platform article host and route, retaining opaque ID case', () => {
    expect(platformArticleKey('https://example.org/read.php?tid=22')).toBeNull();
    expect(platformArticleKey('https://news.example/video/BV1JEjt6QEuN')).toBeNull();
    expect(platformArticleKey('https://news.example/?ref=https://miyoushe.com/ys/article/1')).toBeNull();
    expect(platformArticleKey('https://bbs.nga.cn/read.php?tid=220&page=3')).toBe('nga:220');
    expect(platformArticleKey('https://bilibili.com/video/BV1JEjt6QEuN')).not.toBe(platformArticleKey('https://bilibili.com/video/BV1JEJT6QEUN'));
    expect(articleUrlKey('https://space.bilibili.com/12345')).toBeNull();
    expect(articleUrlKey('https://www.miyoushe.com/ys/')).toBeNull();
    expect(articleUrlKey('https://nga.178.com/thread.php?fid=650')).toBeNull();
    expect(articleUrlKey('https://example.test/?utm_source=feed')).toBeNull();
    expect(articleUrlKey('https://example.test/#/article/4')).not.toBe(articleUrlKey('https://example.test/#/article/5'));
    expect(articleUrlKey('https://example.test:8443/story?timestamp=2')).not.toBe(articleUrlKey('https://example.test/story?timestamp=1'));
  });
});
