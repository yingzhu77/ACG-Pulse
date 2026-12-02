import axios from 'axios';
import { afterEach, expect, test, vi } from 'vitest';
import { readCoverThumbnail, thumbnailUrl } from '../services/coverThumbnail.js';

const original = (n: number) => 'https://i2.hdslb.com/bfs/archive/' + n.toString(16).padStart(40, '0') + '.jpg';
// A 320x180 solid-color WebP fixture.
const webp = Buffer.from('UklGRiQAAABXRUJQVlA4TBgAAAAvP8EsAAdQzeKVt/8BAEX6/58i+p/6/wM=', 'base64');
const success = { status: 200, data: webp, headers: { 'content-type': 'image/webp' } };
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

test('only transforms recognized original CDN paths', () => {
  const mihoyo = 'https://upload-bbs.miyoushe.com/upload/2026/12/02/1000/' + 'a'.repeat(32) + '_123.png';
  expect(thumbnailUrl(mihoyo)).toBe(mihoyo + '?x-oss-process=image/resize,w_320/format,webp');
  expect(thumbnailUrl(original(1))).toBe(original(1) + '@320w.webp');
  for (const url of [original(1) + '?sig=private', original(1) + '#fragment', original(1) + '@320w.webp',
    original(1).replace('i2.', 'other.'), mihoyo.replace('https:', 'http:'), mihoyo.replace('/upload/', '/upload/../'),
    mihoyo.replace('.com/', '.com:443/'), mihoyo.replace('upload-bbs', 'user@upload-bbs'), mihoyo.replace('.com/', '.com.example/'),
    mihoyo.replace('1000', '%2F1000'), mihoyo.replace('2026/12', 'elsewhere')]) {
    expect(thumbnailUrl(url)).toBeNull();
  }
});

test('rejects upstream errors, non-WebP and oversized payloads without caching failures', async () => {
  const upstream = vi.spyOn(axios, 'get');
  const url = original(2);
  const wide = Buffer.from(webp);
  wide.writeUInt32LE(999, 21); // VP8L stores width minus one in the low 14 bits.
  for (const invalid of [{ ...success, status: 302 }, { ...success, headers: { 'content-type': 'text/html' } },
    { ...success, data: Buffer.from('<html>') }, { ...success, data: webp.subarray(0, -1) },
    { ...success, data: wide }, { ...success, data: Buffer.alloc(256 * 1024 + 1) }]) {
    upstream.mockResolvedValueOnce(invalid);
    expect(await readCoverThumbnail(url)).toEqual({ status: 503 });
  }
  upstream.mockResolvedValueOnce(success);
  expect(await readCoverThumbnail(url)).toEqual({ status: 200, bytes: webp });
  expect(upstream).toHaveBeenLastCalledWith(url + '@320w.webp', expect.objectContaining({
    maxRedirects: 0, maxContentLength: 256 * 1024, signal: expect.any(AbortSignal)
  }));
  vi.stubEnv('ACG_PULSE_OFFLINE', '1');
  expect(await readCoverThumbnail(original(3))).toEqual({ status: 503 });
  expect(upstream).toHaveBeenCalledTimes(7);
});

test('shares in-flight images and bounds active downloads and the burst queue', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const upstream = vi.spyOn(axios, 'get').mockImplementation(async () => { await gate; return success; });
  const requests = Array.from({ length: 24 }, (_, i) => readCoverThumbnail(original(100 + i)));
  requests.push(readCoverThumbnail(original(100)));
  try {
    expect(upstream).toHaveBeenCalledTimes(8);
    expect(await readCoverThumbnail(original(124))).toEqual({ status: 503 });
  } finally {
    release();
  }
  expect((await Promise.all(requests)).every(result => result.status === 200)).toBe(true);
  expect(upstream).toHaveBeenCalledTimes(24);
});
