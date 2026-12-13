// Ported from MediaCenter Data/MediaInfoStore.cs (KnownTags, TagName).

/** Chinese names of well-known tags, in display order; other tags show their own key. */
export const KNOWN_TAGS: readonly (readonly [key: string, name: string])[] = [
  ['title', '标题'], ['publisher', '发行商'], ['comment', '注释'], ['description', '描述'], ['artist', '艺术家'],
  ['album_artist', '专辑艺术家'], ['album', '专辑'], ['date', '日期'], ['genre', '类型'], ['copyright', '版权'],
  ['encoder', '封装工具'], ['creation_time', '创建时间'],
];

/** Name shown for a tag key. */
export function tagName(key: string): string {
  const k = key.toLowerCase();
  return KNOWN_TAGS.find(t => t[0].toLowerCase() === k)?.[1] ?? key;
}
