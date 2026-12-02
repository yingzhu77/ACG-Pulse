import axios from 'axios';

const MAX_BYTES = 256 * 1024;
const MAX_CONCURRENT = 8;
const MAX_WAITING = 16;
const MAX_CACHED = 64;
const CACHE_MS = 10 * 60_000;
const cache = new Map<string, { bytes: Buffer; expires: number }>();
const inFlight = new Map<string, Promise<Buffer>>();
const waiting: Array<() => void> = [];
let active = 0;

// Match the entire public original, including authority. Credentials, query
// strings, ports, escaped path separators and previously transformed images fail.
export function thumbnailUrl(source?: string | null): string | null {
  if (!source || source.length > 512) return null;
  if (/^https:\/\/upload-bbs\.miyoushe\.com\/upload\/\d{4}\/\d{2}\/\d{2}\/\d+\/[a-f\d]{32}_\d+\.(?:jpe?g|png)$/i.test(source)) {
    return source + '?x-oss-process=image/resize,w_320/format,webp';
  }
  if (/^https:\/\/i[012]\.hdslb\.com\/bfs\/archive\/[a-f\d]{40}\.jpe?g$/i.test(source)) {
    return source + '@320w.webp';
  }
  return null;
}

function isStaticWebp(bytes: Buffer): boolean {
  if (bytes.length < 20 || bytes.toString('latin1', 0, 4) !== 'RIFF'
      || bytes.toString('latin1', 8, 12) !== 'WEBP' || bytes.readUInt32LE(4) !== bytes.length - 8) return false;
  let offset = 12;
  let hasImage = false;
  while (offset + 8 <= bytes.length) {
    const tag = bytes.toString('latin1', offset, offset + 4);
    const length = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    offset = start + length + (length & 1);
    if (offset > bytes.length || tag === 'ANIM' || tag === 'ANMF') return false;
    if (tag === 'VP8X' && (length !== 10 || (bytes[start] & 0x02) !== 0
        || bytes.readUIntLE(start + 4, 3) >= 320 || bytes.readUIntLE(start + 7, 3) >= 4096)) return false;
    if (tag === 'VP8 ' || tag === 'VP8L') {
      if (hasImage) return false;
      let width: number;
      let height: number;
      if (tag === 'VP8 ') {
        if (length < 10 || bytes.readUIntBE(start + 3, 3) !== 0x9d012a) return false;
        width = bytes.readUInt16LE(start + 6) & 0x3fff;
        height = bytes.readUInt16LE(start + 8) & 0x3fff;
      } else {
        if (length < 5 || bytes[start] !== 0x2f) return false;
        const size = bytes.readUInt32LE(start + 1);
        width = (size & 0x3fff) + 1;
        height = ((size >>> 14) & 0x3fff) + 1;
      }
      if (!width || width > 320 || !height || height > 4096) return false;
      hasImage = true;
    }
  }
  return offset === bytes.length && hasImage;
}

async function download(url: string): Promise<Buffer> {
  const response = await axios.get<Buffer>(url, {
    responseType: 'arraybuffer',
    headers: { Accept: 'image/webp' },
    proxy: false,
    maxRedirects: 0,
    maxContentLength: MAX_BYTES,
    signal: AbortSignal.timeout(5000)
  });
  const bytes = response.data;
  const type = response.headers['content-type'];
  if (response.status !== 200 || typeof type !== 'string' || type.split(';')[0].trim().toLowerCase() !== 'image/webp'
      || !Buffer.isBuffer(bytes) || bytes.length > MAX_BYTES || !isStaticWebp(bytes)) {
    throw new Error('Invalid thumbnail response');
  }
  if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
  cache.set(url, { bytes, expires: Date.now() + CACHE_MS });
  return bytes;
}

async function scheduledDownload(url: string): Promise<Buffer> {
  if (active === MAX_CONCURRENT) {
    await new Promise<void>(resolve => waiting.push(resolve));
  } else {
    active++;
  }
  try {
    return await download(url);
  } finally {
    const next = waiting.shift();
    if (next) next(); // Transfer this slot directly to the next request.
    else active--;
  }
}

/** Each caller has already resolved the current public cover for this event. */
export async function readCoverThumbnail(source?: string | null): Promise<{ status: 404 | 503 } | { status: 200; bytes: Buffer }> {
  const url = thumbnailUrl(source);
  if (!url) return { status: 404 };
  const cached = cache.get(url);
  if (cached && cached.expires > Date.now()) return { status: 200, bytes: cached.bytes };
  cache.delete(url);
  if (process.env.ACG_PULSE_OFFLINE === '1') return { status: 503 };
  let request = inFlight.get(url);
  if (!request) {
    if (inFlight.size >= MAX_CONCURRENT + MAX_WAITING) return { status: 503 };
    request = scheduledDownload(url).finally(() => inFlight.delete(url));
    inFlight.set(url, request);
  }
  // Never expose the CDN's URL/response or memoize a failed fetch.
  try {
    return { status: 200, bytes: await request };
  } catch {
    return { status: 503 };
  }
}
