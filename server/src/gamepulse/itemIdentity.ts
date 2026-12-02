interface FeedIdentityInput {
  externalId?: string | null;
  url: string;
}

function webUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

const biliHost = /^(?:(?:www|m)\.)?bilibili\.com$/i;
const miyousheHost = /^(?:(?:www|m)\.)?miyoushe\.com$/i;
const ngaHosts = new Set(['nga.178.com', 'bbs.nga.cn', 'ngabbs.com', 'www.ngabbs.com']);
const platformTracking = new Set(['from', 'spm_id_from', 'share_source', 'share_medium', 'timestamp', 'vd_source']);

function platformKey(url: URL): string | null {
  if (url.port) return null;
  if (biliHost.test(url.hostname)) {
    const video = url.pathname.match(/^\/video\/(BV[0-9a-zA-Z]{10})\/?$/);
    if (video) return 'bilibili:' + video[1];
  }
  if (miyousheHost.test(url.hostname)) {
    const post = url.pathname.match(/^\/(\w+)\/article\/(\d+)\/?$/i);
    if (post) return 'miyoushe:' + post[1].toLowerCase() + ':' + post[2];
  }
  if (ngaHosts.has(url.hostname) && url.pathname === '/read.php') {
    const tids = url.searchParams.getAll('tid');
    if (tids.length === 1 && /^\d+$/.test(tids[0])) return 'nga:' + tids[0];
  }
  return null;
}

export function platformArticleKey(value: string): string | null {
  const url = webUrl(value);
  return url && platformKey(url);
}

function canonicalWebUrl(url: URL): string {
  const platform = biliHost.test(url.hostname) || miyousheHost.test(url.hostname) || ngaHosts.has(url.hostname);
  for (const key of [...url.searchParams.keys()]) {
    const lower = key.toLowerCase();
    if (lower.startsWith('utm_') || ['gclid', 'fbclid'].includes(lower) || (platform && platformTracking.has(lower))) {
      url.searchParams.delete(key);
    }
  }
  url.searchParams.sort();
  // Common section anchors describe a position; fragment-based app routes can identify different articles.
  const route = /^#!?\//.test(url.hash) ? url.hash : '';
  return url.host.replace(/^www\./, '') + (url.pathname.replace(/\/+$/, '') || '/') + url.search + route;
}

export function canonicalizeIdentityUrl(value: string): string {
  const url = webUrl(value);
  return url ? canonicalWebUrl(url) : value.trim();
}

/** A page shared by many posts (home, profile, section, search) cannot identify one original. */
export function articleUrlKey(value: string): string | null {
  const url = webUrl(value);
  if (!url) return null;
  const platform = platformKey(url);
  if (platform) return platform;
  const canonical = canonicalWebUrl(url);
  if (url.hostname === 'space.bilibili.com'
      || (miyousheHost.test(url.hostname) && /^\/(?:ys|sr|zzz|bh3|bh2|dby)\/?$/i.test(url.pathname))
      || (ngaHosts.has(url.hostname) && url.pathname === '/thread.php')
      || /^\/(?:search|tags?|categor(?:y|ies)|channels?|author|users?|profile)(?:\/[^/]+)?\/?$/i.test(url.pathname)) return null;
  if (/^\/(?:index\.(?:html?|php)|news|posts?|articles?|feed|list)?\/?$/i.test(url.pathname)
      && !/^#!?\/.+/.test(url.hash) && ![...url.searchParams.keys()].some(key => /^(?:id|p|post_id|article_id|story_id|tid)$/i.test(key))) return null;
  return 'url:' + canonical;
}

export function feedIdentity(item: FeedIdentityInput): { article: string | null; guid: string | null } {
  const external = item.externalId?.trim();
  const guid = external && !webUrl(external) ? external : null;
  return { article: articleUrlKey(item.url) || (external && articleUrlKey(external)) || null, guid };
}

export function buildFeedItemIdentityKey(item: FeedIdentityInput): string {
  const { article, guid } = feedIdentity(item);
  if (article) return 'v2:' + article;
  if (guid) return 'v2:guid:' + guid;
  throw new Error('Feed entry has neither a specific article URL nor a stable GUID');
}
