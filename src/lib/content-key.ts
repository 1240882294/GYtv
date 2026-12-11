/**
 * 内容主键生成器
 *
 * 目的：同一部电影/剧集在不同采集源（线路）下拥有不同的 source+id，
 * 但历史记录只应保留一条。这里把"内容身份"归一化为一个稳定的 contentKey：
 *   1. 优先 tmdb_id   -> tmdb:{id}
 *   2. 其次 douban_id -> douban:{id}
 *   3. 兜底 标题+年份+类型 -> norm:{normalize(title)}|{year}|{type}
 *
 * 三端与服务端共用同一算法（三端只上报身份字段，由服务端生成 key），
 * 保证切换线路时落到同一个存储键，实现"原子覆盖、只留一条"。
 */

export interface ContentIdentity {
  title?: string;
  search_title?: string;
  year?: string | number;
  douban_id?: number | string | null;
  tmdb_id?: number | string | null;
  media_type?: string; // movie | tv | 剧集 | 电影 等
  type_name?: string;
}

/** 标题归一化：NFKC + 去空白 + 去标点 + 小写，尽量抹平各源标题差异 */
export function normalizeTitle(title: string): string {
  return (title || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '')
    .replace(/[《》「」『』()（）\[\]【】·•\-—_:：,，.。!！?？'"“”‘’|/\\]/g, '')
    .trim();
}

function toPositiveId(value: number | string | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  const str = String(value).trim();
  if (!str) return null;
  const num = Number(str);
  if (!Number.isFinite(num) || num <= 0) return null;
  return str;
}

/**
 * 生成内容主键。始终返回非空字符串；无法识别时返回空串（调用方应回退到旧逻辑）。
 */
export function generateContentKey(identity: ContentIdentity): string {
  const tmdbId = toPositiveId(identity.tmdb_id);
  if (tmdbId) return `tmdb:${tmdbId}`;

  const doubanId = toPositiveId(identity.douban_id);
  if (doubanId) return `douban:${doubanId}`;

  const title = normalizeTitle(identity.title || identity.search_title || '');
  if (!title) return '';

  const year = String(identity.year || '').trim() || 'unknown';
  const type = normalizeTitle(identity.media_type || identity.type_name || '') || 'unknown';
  return `norm:${title}|${year}|${type}`;
}

/**
 * 判断两条记录是否属于"同一内容"（用于跨格式迁移去重）。
 * 优先用 id 精确匹配；否则回退到 规范化标题+年份（忽略类型，兼容旧记录无 media_type 的情况）。
 */
export function isSameContent(
  a: ContentIdentity,
  b: ContentIdentity,
): boolean {
  const aTmdb = toPositiveId(a.tmdb_id);
  const bTmdb = toPositiveId(b.tmdb_id);
  if (aTmdb && bTmdb) return aTmdb === bTmdb;

  const aDouban = toPositiveId(a.douban_id);
  const bDouban = toPositiveId(b.douban_id);
  if (aDouban && bDouban) return aDouban === bDouban;

  // 一边有 id 一边没有：仍尝试用标题兜底（旧网页端记录不含 id）
  const aTitle = normalizeTitle(a.title || a.search_title || '');
  const bTitle = normalizeTitle(b.title || b.search_title || '');
  if (!aTitle || !bTitle) return false;
  const aYear = String(a.year || '').trim();
  const bYear = String(b.year || '').trim();
  return aTitle === bTitle && (aYear === bYear || aYear === 'unknown' || bYear === 'unknown');
}

/** content: 存储键前缀（写入 Redis 时拼在 pr: 之后） */
export const CONTENT_KEY_PREFIX = 'content:';

export function toContentStorageKey(contentKey: string): string {
  return `${CONTENT_KEY_PREFIX}${contentKey}`;
}

export function isContentStorageKey(key: string): boolean {
  return typeof key === 'string' && key.startsWith(CONTENT_KEY_PREFIX);
}
