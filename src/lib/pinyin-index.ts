import { pinyin } from 'pinyin-pro';
import {
  FEED_CHANNELS,
  readFeedFile,
  type FeedChannel,
  type FeedItem,
} from './douban-feed';

/**
 * 首字母联想索引
 *
 * 豆瓣接口本身不支持拼音（`q=xn` 返回 0 条），电视遥控器又打不出汉字，
 * 所以由服务端把 feed 缓存里所有条目的标题转成拼音，建一份「首字母 → 条目」的索引。
 *
 * 例：仙逆 → xn / xianni；两京十五日 → ljswr / liangjingshiwuri
 */

export interface SuggestItem extends FeedItem {
  /** 每个字的首字母，如 xn */
  initials: string;
  /** 全拼，如 xianni */
  full: string;
}

interface IndexCache {
  at: number;
  items: SuggestItem[];
}

const INDEX_TTL_MS = 10 * 60 * 1000;
let cache: IndexCache | null = null;

/** 只保留 a-z0-9，去掉空格、标点、季数符号 */
function norm(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function initialsOf(title: string): string {
  const arr = pinyin(title, {
    pattern: 'first',
    toneType: 'none',
    type: 'array',
    nonZh: 'consecutive',
  }) as string[];
  return norm(arr.join(''));
}

export function fullPinyinOf(title: string): string {
  const arr = pinyin(title, {
    toneType: 'none',
    type: 'array',
    nonZh: 'consecutive',
  }) as string[];
  return norm(arr.join(''));
}

/** 读取 feed 缓存并建索引；缓存为空时返回空数组，由调用方决定是否回源 */
export async function buildSuggestIndex(force = false): Promise<SuggestItem[]> {
  if (!force && cache && Date.now() - cache.at < INDEX_TTL_MS) return cache.items;

  const file = await readFeedFile();
  const seen = new Set<string>();
  const items: SuggestItem[] = [];

  for (const channel of FEED_CHANNELS as FeedChannel[]) {
    const entry = file.channels[channel];
    if (!entry?.items?.length) continue;
    for (const it of entry.items) {
      if (!it?.id || !it.title || seen.has(it.id)) continue;
      seen.add(it.id);
      items.push({
        ...it,
        initials: initialsOf(it.title),
        full: fullPinyinOf(it.title),
      });
    }
  }

  cache = { at: Date.now(), items };
  return items;
}

export function invalidateSuggestIndex(): void {
  cache = null;
}

export interface SuggestHit {
  item: SuggestItem;
  score: number;
}

/**
 * 在索引里匹配。纯字母按首字母/全拼打分，中文按标题包含。
 * 排序：精确 > 首字母前缀 > 全拼前缀 > 首字母包含 > 全拼包含，同分按评分高者优先。
 */
export function matchIndex(items: SuggestItem[], rawQuery: string): SuggestHit[] {
  const q = String(rawQuery || '').trim();
  if (!q) return [];

  const latin = /^[a-z0-9]+$/.test(norm(q));
  const ql = norm(q);
  const hits: SuggestHit[] = [];

  for (const item of items) {
    let score = 0;
    if (latin) {
      if (!ql) continue;
      if (item.initials === ql) score = 100;
      else if (item.initials.startsWith(ql)) score = 92 - Math.min(8, item.initials.length - ql.length);
      else if (item.full.startsWith(ql)) score = 84;
      else if (item.initials.includes(ql)) score = 72;
      else if (item.full.includes(ql)) score = 62;
    } else {
      if (item.title === q) score = 100;
      else if (item.title.startsWith(q)) score = 90;
      else if (item.title.includes(q)) score = 80;
      // 中文查询也允许顺带命中拼音（用户可能中英混输）
      else if (ql && item.full.includes(ql)) score = 55;
    }
    if (score > 0) hits.push({ item, score });
  }

  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const ra = Number(a.item.rate) || 0;
    const rb = Number(b.item.rate) || 0;
    if (rb !== ra) return rb - ra;
    return a.item.title.localeCompare(b.item.title, 'zh');
  });

  return hits;
}
