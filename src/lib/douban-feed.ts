/* eslint-disable no-console, @typescript-eslint/no-explicit-any */
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  fetchDoubanJson,
  resolveServerDoubanProxyConfig,
} from '@/lib/douban-proxy';

/**
 * 豆瓣首页数据源（服务端缓存）
 *
 * 目的：手机端/TV/鸿蒙首页不再各自去豆瓣拉数据，统一由服务端拉一次、缓存一周，
 * 各端只读本地（服务端）缓存；缓存缺失或过期时才回源豆瓣。
 *
 * 频道（与客户端 tab 一一对应）：
 *   hot_tv    热播剧集   rexxar tv/recommend  sort=U（近期热度）
 *   hot_movie 热播电影   rexxar movie/recommend sort=U
 *   variety   综艺       rexxar tv/recommend  类型=综艺
 *   anime     动漫       rexxar tv/recommend  类型=动画
 *   top250    豆瓣 Top250 movie.douban.com/j/search_subjects tag=top250
 *
 * 存储：data/douban-feed/feed.json（容器挂载持久化），结构见 FeedFile。
 * 缓存期：7 天。管理后台「立即拉取」可随时强制刷新；没有手动刷新时，
 *        任意一次接口访问发现超过 7 天会在后台自动刷新（懒触发，等价每周一次）。
 */

export const FEED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const FEED_PAGE_SIZE = 20;
const FEED_FETCH_PAGES = 3; // 每频道缓存 60 条，客户端分页从缓存切片
const FEED_MIN_ITEMS = FEED_PAGE_SIZE * FEED_FETCH_PAGES; // 低于这个数视为缓存不完整，需要补齐

export type FeedChannel =
  | 'hot_tv'
  | 'hot_movie'
  | 'variety'
  | 'anime'
  | 'top250';

export const FEED_CHANNELS: FeedChannel[] = [
  'hot_tv',
  'hot_movie',
  'variety',
  'anime',
  'top250',
];

export const FEED_CHANNEL_LABELS: Record<FeedChannel, string> = {
  hot_tv: '热播剧集',
  hot_movie: '热播电影',
  variety: '综艺',
  anime: '动漫',
  top250: '豆瓣 Top250',
};

export interface FeedItem {
  id: string;
  title: string;
  poster: string;
  rate: string;
  year: string;
  kind: 'movie' | 'tv';
}

interface FeedChannelEntry {
  fetchedAt: string;
  items: FeedItem[];
  /** 是否已经按 3 页尝试过；旧缓存没有该字段，需要补拉一次 */
  complete?: boolean;
}

export interface FeedFile {
  version: 1;
  updatedAt: string;
  channels: Partial<Record<FeedChannel, FeedChannelEntry>>;
}

export interface FeedChannelStatus {
  channel: FeedChannel;
  label: string;
  count: number;
  fetchedAt: string | null;
  expiresAt: string | null;
  expired: boolean;
}

function feedFilePath(): string {
  const dir =
    process.env.GYTV_DOUBAN_FEED_DIR ||
    path.join(process.cwd(), 'data', 'douban-feed');
  return path.join(dir, 'feed.json');
}

export async function readFeedFile(): Promise<FeedFile> {
  try {
    const raw = await fs.readFile(feedFilePath(), 'utf8');
    const data = JSON.parse(raw) as FeedFile;
    if (!data || typeof data !== 'object' || !data.channels) {
      return { version: 1, updatedAt: '', channels: {} };
    }
    return {
      version: 1,
      updatedAt: data.updatedAt || '',
      channels: data.channels || {},
    };
  } catch {
    return { version: 1, updatedAt: '', channels: {} };
  }
}

async function writeFeedFile(data: FeedFile): Promise<void> {
  const file = feedFilePath();
  await fs.mkdir(path.dirname(file), { recursive: true });
  // 先写临时文件再 rename，避免并发读到半截 JSON
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(tmp, file);
}

function isExpired(fetchedAt: string | undefined): boolean {
  if (!fetchedAt) return true;
  const t = Date.parse(fetchedAt);
  if (!Number.isFinite(t)) return true;
  return Date.now() - t > FEED_MAX_AGE_MS;
}

// ---------------- 从豆瓣拉取 ----------------

interface RexxarItem {
  id: string;
  title: string;
  year?: string;
  type?: string;
  pic?: { normal?: string; large?: string };
  rating?: { value?: number };
}

function normalizeRexxar(items: RexxarItem[]): FeedItem[] {
  return items
    .filter((item) => item.type === 'movie' || item.type === 'tv')
    .map((item) => ({
      id: String(item.id || ''),
      title: item.title || '',
      poster: item.pic?.large || item.pic?.normal || '',
      rate:
        item.rating?.value && item.rating.value > 0
          ? item.rating.value.toFixed(1)
          : '',
      year: item.year || '',
      kind: item.type === 'movie' ? ('movie' as const) : ('tv' as const),
    }))
    .filter((item) => item.id && item.title);
}

async function fetchRexxarChannel(
  kind: 'movie' | 'tv',
  options: {
    sort?: string;
    categories?: Record<string, string>;
    tags?: string;
    request?: Request;
  },
): Promise<FeedItem[]> {
  const proxyConfig = await resolveServerDoubanProxyConfig(options.request);
  const collected: FeedItem[] = [];
  for (let page = 0; page < FEED_FETCH_PAGES; page += 1) {
    const params = new URLSearchParams();
    params.set('refresh', '0');
    params.set('start', String(page * FEED_PAGE_SIZE));
    params.set('count', String(FEED_PAGE_SIZE));
    params.set('uncollect', 'false');
    params.set('score_range', '0,10');
    if (options.categories) {
      params.set('selected_categories', JSON.stringify(options.categories));
    }
    if (options.tags) params.set('tags', options.tags);
    if (options.sort) params.set('sort', options.sort);

    const url = `https://m.douban.com/rexxar/api/v2/${kind}/recommend?${params.toString()}`;
    try {
      const result = await fetchDoubanJson<{ items?: RexxarItem[] }>(
        url,
        proxyConfig,
      );
      const raw = result.data?.items || [];
      collected.push(...normalizeRexxar(raw));
      // 用「原始条数」判断是否还有下一页：过滤掉非影视条目后可能不足 20，
      // 但上游其实还有数据，不能因此提前结束（否则首页只能翻一页）。
      if (raw.length < FEED_PAGE_SIZE) break;
    } catch (error) {
      console.warn(
        `[DoubanFeed] ${kind} 第 ${page + 1} 页拉取失败，停止翻页:`,
        error instanceof Error ? error.message : error,
      );
      break;
    }
  }
  return dedupeById(collected).slice(0, FEED_MIN_ITEMS);
}

async function fetchTop250(request?: Request): Promise<FeedItem[]> {
  const proxyConfig = await resolveServerDoubanProxyConfig(request);
  const collected: FeedItem[] = [];
  for (let page = 0; page < FEED_FETCH_PAGES; page += 1) {
    const url =
      'https://movie.douban.com/j/search_subjects?type=movie&tag=top250' +
      `&sort=recommend&page_limit=${FEED_PAGE_SIZE}&page_start=${page * FEED_PAGE_SIZE}`;
    try {
      const result = await fetchDoubanJson<{
        subjects?: Array<{
          id: string;
          title: string;
          rate?: string;
          cover?: string;
        }>;
      }>(url, proxyConfig);
      const list = result.data?.subjects || [];
      collected.push(
        ...list
          .map((s) => ({
            id: String(s.id || ''),
            title: s.title || '',
            poster: s.cover || '',
            rate: s.rate || '',
            year: '',
            kind: 'movie' as const,
          }))
          .filter((item) => item.id && item.title),
      );
      if (list.length < FEED_PAGE_SIZE) break;
    } catch (error) {
      console.warn(
        `[DoubanFeed] Top250 第 ${page + 1} 页拉取失败，停止翻页:`,
        error instanceof Error ? error.message : error,
      );
      break;
    }
  }
  return dedupeById(collected).slice(0, FEED_MIN_ITEMS);
}

function dedupeById(items: FeedItem[]): FeedItem[] {
  const seen = new Set<string>();
  const out: FeedItem[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

export async function fetchChannelItems(
  channel: FeedChannel,
  request?: Request,
): Promise<FeedItem[]> {
  switch (channel) {
    case 'hot_tv':
      return fetchRexxarChannel('tv', { sort: 'U', request });
    case 'hot_movie':
      return fetchRexxarChannel('movie', { sort: 'U', request });
    case 'variety':
      return fetchRexxarChannel('tv', {
        sort: 'U',
        categories: { 类型: '综艺' },
        tags: '综艺',
        request,
      });
    case 'anime':
      return fetchRexxarChannel('tv', {
        sort: 'U',
        categories: { 类型: '动画' },
        tags: '动画',
        request,
      });
    case 'top250':
      return fetchTop250(request);
    default:
      return [];
  }
}

// ---------------- 刷新 / 读取 ----------------

let refreshing = false;

export interface RefreshResult {
  channel: FeedChannel;
  label: string;
  count: number;
  ok: boolean;
  error?: string;
  durationMs: number;
}

/** 强制拉取指定频道（默认全部），串行执行避免触发豆瓣限流 */
export async function refreshChannels(
  channels: FeedChannel[] = FEED_CHANNELS,
  request?: Request,
): Promise<{ results: RefreshResult[]; updatedAt: string }> {
  const file = await readFeedFile();
  const results: RefreshResult[] = [];
  for (const channel of channels) {
    const startedAt = Date.now();
    try {
      const items = await fetchChannelItems(channel, request);
      if (items.length > 0) {
        file.channels[channel] = {
          fetchedAt: new Date().toISOString(),
          items,
          complete: true,
        };
      }
      results.push({
        channel,
        label: FEED_CHANNEL_LABELS[channel],
        count: items.length,
        ok: items.length > 0,
        durationMs: Date.now() - startedAt,
      });
    } catch (error) {
      console.warn(
        `[DoubanFeed] ${channel} 拉取失败:`,
        error instanceof Error ? error.message : error,
      );
      results.push({
        channel,
        label: FEED_CHANNEL_LABELS[channel],
        count: 0,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startedAt,
      });
    }
  }
  file.updatedAt = new Date().toISOString();
  await writeFeedFile(file);
  return { results, updatedAt: file.updatedAt };
}

/**
 * 懒触发每周更新：任何一次访问发现数据超过 7 天，就在后台刷新一次。
 * 不阻塞当前请求，也不与手动刷新并发。
 */
export function ensureWeeklyRefresh(request?: Request): void {
  void (async () => {
    if (refreshing) return;
    const file = await readFeedFile();
    const stale =
      !file.updatedAt ||
      FEED_CHANNELS.some((channel) => isExpired(file.channels[channel]?.fetchedAt));
    if (!stale) return;
    refreshing = true;
    try {
      console.log('[DoubanFeed] 缓存超过 7 天，开始自动刷新');
      const { results } = await refreshChannels(FEED_CHANNELS, request);
      const okCount = results.filter((r) => r.ok).length;
      console.log(`[DoubanFeed] 自动刷新完成 ${okCount}/${results.length}`);
    } catch (error) {
      console.warn('[DoubanFeed] 自动刷新失败:', error);
    } finally {
      refreshing = false;
    }
  })();
}

export interface ChannelData {
  channel: FeedChannel;
  label: string;
  items: FeedItem[];
  fetchedAt: string | null;
  expiresAt: string | null;
  stale: boolean;
  source: 'cache' | 'douban';
}

/**
 * 读取频道数据：命中缓存直接返回；缺失/过期则同步回源豆瓣并回填。
 * 回源失败但有旧数据时返回旧数据（stale=true），保证客户端至少能显示内容。
 */
export async function getChannelData(
  channel: FeedChannel,
  request?: Request,
): Promise<ChannelData> {
  const file = await readFeedFile();
  const entry = file.channels[channel];
  const expired = isExpired(entry?.fetchedAt);

  // 旧缓存可能只有一页（20 条），此时即使没过期也回源补齐到 60 条，
  // 否则客户端滚到底就再也翻不出下一页。
  // complete 未标记时，只有条数不足才补拉；补拉一次后即便上游本来就不足 60 条
  // 也会标记 complete，避免每次请求都回源。
  const incomplete =
    entry?.complete === undefined
      ? (entry?.items.length ?? 0) < FEED_MIN_ITEMS
      : !entry.complete;
  if (entry && entry.items.length > 0 && !expired && !incomplete) {
    return {
      channel,
      label: FEED_CHANNEL_LABELS[channel],
      items: entry.items,
      fetchedAt: entry.fetchedAt,
      expiresAt: new Date(
        Date.parse(entry.fetchedAt) + FEED_MAX_AGE_MS,
      ).toISOString(),
      stale: false,
      source: 'cache',
    };
  }

  try {
    const items = await fetchChannelItems(channel, request);
    if (items.length > 0) {
      const fetchedAt = new Date().toISOString();
      file.channels[channel] = { fetchedAt, items, complete: true };
      file.updatedAt = fetchedAt;
      await writeFeedFile(file);
      return {
        channel,
        label: FEED_CHANNEL_LABELS[channel],
        items,
        fetchedAt,
        expiresAt: new Date(Date.now() + FEED_MAX_AGE_MS).toISOString(),
        stale: false,
        source: 'douban',
      };
    }
  } catch (error) {
    console.warn(
      `[DoubanFeed] ${channel} 回源失败:`,
      error instanceof Error ? error.message : error,
    );
  }

  if (entry && entry.items.length > 0) {
    return {
      channel,
      label: FEED_CHANNEL_LABELS[channel],
      items: entry.items,
      fetchedAt: entry.fetchedAt,
      expiresAt: entry.fetchedAt
        ? new Date(Date.parse(entry.fetchedAt) + FEED_MAX_AGE_MS).toISOString()
        : null,
      stale: true,
      source: 'cache',
    };
  }

  return {
    channel,
    label: FEED_CHANNEL_LABELS[channel],
    items: [],
    fetchedAt: null,
    expiresAt: null,
    stale: true,
    source: 'douban',
  };
}

export async function feedStatus(): Promise<FeedChannelStatus[]> {
  const file = await readFeedFile();
  return FEED_CHANNELS.map((channel) => {
    const entry = file.channels[channel];
    return {
      channel,
      label: FEED_CHANNEL_LABELS[channel],
      count: entry?.items.length || 0,
      fetchedAt: entry?.fetchedAt || null,
      expiresAt: entry?.fetchedAt
        ? new Date(Date.parse(entry.fetchedAt) + FEED_MAX_AGE_MS).toISOString()
        : null,
      expired: isExpired(entry?.fetchedAt),
    };
  });
}

export function isFeedChannel(value: string | null): value is FeedChannel {
  return !!value && (FEED_CHANNELS as string[]).includes(value);
}
