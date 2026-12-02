/** Request a card-sized image only for known, unmodified CDN originals. */
export function coverThumbnail(source: string): string {
  if (source.length > 512) return source;
  if (/^https:\/\/upload-bbs\.miyoushe\.com\/upload\/\d{4}\/\d{2}\/\d{2}\/\d+\/[a-f\d]{32}_\d+\.(?:jpe?g|png)$/i.test(source)) {
    return source + '?x-oss-process=image/resize,w_320/format,webp';
  }
  if (/^https:\/\/i[012]\.hdslb\.com\/bfs\/archive\/[a-f\d]{40}\.jpe?g$/i.test(source)) {
    return source + '@320w.webp';
  }
  return source;
}
