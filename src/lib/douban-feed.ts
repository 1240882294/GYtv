/* eslint-disable no-console, @typescript-eslint/no-explicit-any */
import fs from 'node:fs/promises';
import path from 'node:path';

import {
  type DoubanProxyConfig,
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
const FEED_FETCH_PAGES = 5; // 每频道缓存 100 条（5 页），客户端 20 条一页最多翻 5 页
const FEED_MIN_ITEMS = FEED_PAGE_SIZE * 3; // 少于 3 页视为没抓全，下次访问会补齐
const FEED_RETRY_MS = 10 * 60 * 1000; // 抓取不完整时，10 分钟内不重复回源，避免打爆豆瓣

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
  /** 目标页数已抓完，或上游数据已经到底 */
  complete?: boolean;
  /** 上游返回不足一页，说明确实没有更多了 */
  eof?: boolean;
  /** 最近一次回源尝试时间（失败也记），用于失败退避 */
  attemptedAt?: string;
  /** 最近一次成功抓到的页数；旧版本缓存没有这个字段 */
  pages?: number;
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
  complete: boolean;
  eof: boolean;
  /** 最近一次成功抓到的页数（0 表示旧缓存或未抓到） */
  pages: number;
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

interface FetchOutcome {
  items: FeedItem[];
  /** 目标页数抓满，或上游已经到底 */
  complete: boolean;
  /** 上游没有更多数据（返回不足一页） */
  eof: boolean;
  /** 本次成功抓到的页数；旧缓存没有这个字段 */
  pages: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 抓一页并重试一次。
 * 豆瓣偶发 403/超时，之前一次失败就让整个频道只剩一页，
 * 客户端因此永远翻不到第二页，所以这里必须重试再决定是否放弃。
 */
async function fetchPage<T>(
  url: string,
  proxyConfig: DoubanProxyConfig,
  label: string,
): Promise<T | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const result = await fetchDoubanJson<T>(url, proxyConfig);
      return result.data as T;
    } catch (error) {
      if (attempt === 1) {
        console.warn(
          `[DoubanFeed] ${label} 拉取失败:`,
          error instanceof Error ? error.message : error,
        );
        return null;
      }
      await sleep(400);
    }
  }
  return null;
}

async function fetchRexxarChannel(
  kind: 'movie' | 'tv',
  options: {
    sort?: string;
    categories?: Record<string, string>;
    tags?: string;
    request?: Request;
    /** rexxar 结果不足 100 条时，用「选电影/选剧集」按这个 tag 补量 */
    fallbackTag?: string;
  },
): Promise<FetchOutcome> {
  const proxyConfig = await resolveServerDoubanProxyConfig(options.request);

  // 5 页并发抓（每页错开 120ms），单频道从 6 秒降到 1 秒出头。
  // 之前串行 + 失败即 break，既慢又容易只抓到第一页。
  const pages = await Promise.all(
    Array.from({ length: FEED_FETCH_PAGES }, async (_, page) => {
      if (page > 0) await sleep(page * 120);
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
      const data = await fetchPage<{ items?: RexxarItem[] }>(
        url,
        proxyConfig,
        `${kind} 第 ${page + 1} 页`,
      );
      return data ? data.items || [] : null;
    }),
  );

  const collected: FeedItem[] = [];
  let eof = false;
  let failed = false;
  let pagesDone = 0;
  pages.forEach((raw) => {
    if (raw === null) {
      failed = true;
      return;
    }
    // 用「原始条数」判断是否还有下一页：过滤掉非影视条目后可能不足 20，
    // 但上游其实还有数据，不能因此提前结束。
    if (raw.length < FEED_PAGE_SIZE) eof = true;
    pagesDone += 1;
    collected.push(...normalizeRexxar(raw));
  });

  const max = FEED_PAGE_SIZE * FEED_FETCH_PAGES;
  let items = dedupeById(collected).slice(0, max);

  // rexxar 的 movie/recommend?sort=U 只给正在热映的十来部，客户端翻两下就到底。
  // 不足 100 条时用「选电影/选剧集」接口按同一 tag 补量，保证首页能翻页。
  if (items.length < max && options.fallbackTag) {
    const extra = await fetchSearchSubjects(
      kind,
      options.fallbackTag,
      options.request,
      max - items.length,
    );
    if (extra.length > 0) {
      items = dedupeById([...items, ...extra]).slice(0, max);
      // 补到数据了，就不能再对客户端说「没有更多」
      if (items.length > FEED_PAGE_SIZE) eof = false;
    }
  }

  return {
    items,
    complete: !failed,
    eof,
    pages: pagesDone,
  };
}

/**
 * 用豆瓣「选电影 / 选剧集」接口补量（movie.douban.com/j/search_subjects）。
 * 按 tag 分页很稳定，一页 20 条可以一直翻；用于补齐 rexxar 推荐位不足的频道。
 */
async function fetchSearchSubjects(
  type: 'movie' | 'tv',
  tag: string,
  request: Request | undefined,
  want: number,
): Promise<FeedItem[]> {
  const proxyConfig = await resolveServerDoubanProxyConfig(request);
  const out: FeedItem[] = [];
  for (let page = 0; page < FEED_FETCH_PAGES && out.length < want; page += 1) {
    const url =
      `https://movie.douban.com/j/search_subjects?type=${type}` +
      `&tag=${encodeURIComponent(tag)}&sort=recommend` +
      `&page_limit=${FEED_PAGE_SIZE}&page_start=${page * FEED_PAGE_SIZE}`;
    const data = await fetchPage<{
      subjects?: Array<{ id: string; title: string; rate?: string; cover?: string }>;
    }>(url, proxyConfig, `${tag} 补充第 ${page + 1} 页`);
    if (!data) break;
    const list = data.subjects || [];
    out.push(
      ...list
        .map((subject) => ({
          id: String(subject.id || ''),
          title: subject.title || '',
          poster: subject.cover || '',
          rate: subject.rate || '',
          year: '',
          kind: type === 'movie' ? ('movie' as const) : ('tv' as const),
        }))
        .filter((item) => item.id && item.title),
    );
    if (list.length < FEED_PAGE_SIZE) break;
  }
  return out;
}

async function fetchTop250(request?: Request): Promise<FetchOutcome> {
  const proxyConfig = await resolveServerDoubanProxyConfig(request);
  const collected: FeedItem[] = [];
  let eof = false;
  let failed = false;
  let pagesDone = 0;

  for (let page = 0; page < FEED_FETCH_PAGES; page += 1) {
    const url =
      'https://movie.douban.com/j/search_subjects?type=movie&tag=top250' +
      `&sort=recommend&page_limit=${FEED_PAGE_SIZE}&page_start=${page * FEED_PAGE_SIZE}`;
    const data = await fetchPage<{
      subjects?: Array<{ id: string; title: string; rate?: string; cover?: string }>;
    }>(url, proxyConfig, `Top250 第 ${page + 1} 页`);
    if (!data) {
      failed = true;
      break;
    }
    const list = data.subjects || [];
    collected.push(
      ...list
        .map((subject) => ({
          id: String(subject.id || ''),
          title: subject.title || '',
          poster: subject.cover || '',
          rate: subject.rate || '',
          year: '',
          kind: 'movie' as const,
        }))
        .filter((item) => item.id && item.title),
    );
    pagesDone += 1;
    if (list.length < FEED_PAGE_SIZE) {
      eof = true;
      break;
    }
  }

  return {
    items: dedupeById(collected).slice(0, FEED_PAGE_SIZE * FEED_FETCH_PAGES),
    complete: !failed && (eof || pagesDone >= FEED_FETCH_PAGES),
    eof,
    pages: pagesDone,
  };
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

export async function fetchChannelOutcome(
  channel: FeedChannel,
  request?: Request,
): Promise<FetchOutcome> {
  switch (channel) {
    case 'hot_tv':
      return fetchRexxarChannel('tv', { sort: 'U', request, fallbackTag: '热门' });
    case 'hot_movie':
      return fetchRexxarChannel('movie', { sort: 'U', request, fallbackTag: '热门' });
    case 'variety':
      return fetchRexxarChannel('tv', {
        sort: 'U',
        categories: { 类型: '综艺' },
        tags: '综艺',
        request,
        fallbackTag: '综艺',
      });
    case 'anime':
      return fetchRexxarChannel('tv', {
        sort: 'U',
        categories: { 类型: '动画' },
        tags: '动画',
        request,
        fallbackTag: '动画',
      });
    case 'top250':
      return fetchTop250(request);
    default:
      return { items: [], complete: false, eof: true, pages: 0 };
  }
}

export async function fetchChannelItems(
  channel: FeedChannel,
  request?: Request,
): Promise<FeedItem[]> {
  const { items } = await fetchChannelOutcome(channel, request);
  return items;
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
      const { items, complete, eof } = await fetchChannelOutcome(channel, request);
      if (items.length > 0) {
        file.channels[channel] = {
          fetchedAt: new Date().toISOString(),
          items,
          complete,
          eof,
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
  /** 客户端这次要读到的起始下标；超出缓存时立即补抓，不等退避 */
  needStart = 0,
): Promise<ChannelData> {
  const file = await readFeedFile();
  const entry = file.channels[channel];
  const expired = isExpired(entry?.fetchedAt);

  // 缓存是否「可能不完整」：
  // 1. 没有 complete 标记（旧版本缓存）
  // 2. complete=false（上次抓取中途失败）
  // 3. 条数不到 3 页且没有 eof 标记（旧版把「抓失败」当成了 complete，
  //    结果缓存里只有一页 20 条，客户端永远翻不到第二页）
  const shortWithoutEof =
    (entry?.items.length ?? 0) < FEED_MIN_ITEMS && entry?.eof !== true;
  // 4. 旧版本写的缓存没有 pages 字段，且不足 3 页：那会儿 eof 是按过滤后条数
  //    判的，可能把「只抓到一页」误标成 eof，不能信，直接当不完整补抓一次。
  //    补抓成功后会写上 pages，之后按新逻辑判断，不会反复回源。
  const legacyShort =
    entry !== undefined &&
    entry.pages === undefined &&
    entry.items.length < FEED_MIN_ITEMS;
  const incomplete = entry?.complete !== true || shortWithoutEof || legacyShort;
  // 刚试过且失败了就先别再打豆瓣，10 分钟后再补；但如果客户端要翻的页
  // 已经超出缓存（needStart >= 现有条数），说明不补就没内容，必须立即补。
  const recentlyTried =
    !!entry?.attemptedAt &&
    Date.now() - Date.parse(entry.attemptedAt) < FEED_RETRY_MS;
  const needMore =
    needStart > 0 &&
    entry !== undefined &&
    needStart + FEED_PAGE_SIZE > entry.items.length &&
    entry.eof !== true;

  if (
    entry &&
    entry.items.length > 0 &&
    !expired &&
    !((incomplete && !recentlyTried) || needMore)
  ) {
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
    const { items, complete, eof, pages } = await fetchChannelOutcome(channel, request);
    if (items.length > 0) {
      const fetchedAt = new Date().toISOString();
      file.channels[channel] = { fetchedAt, items, complete, eof, pages, attemptedAt: fetchedAt };
      file.updatedAt = fetchedAt;
      // 写盘失败（挂载只读/磁盘满）不能把刚抓到的数据扔掉，
      // 否则用户会一直看到旧的一页缓存。
      try {
        await writeFeedFile(file);
      } catch (writeError) {
        console.warn(
          `[DoubanFeed] ${channel} 缓存写盘失败，本次仍返回新数据:`,
          writeError instanceof Error ? writeError.message : writeError,
        );
      }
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

  // 记下这次尝试，避免上游异常时每个请求都回源（成功分支已提前 return）
  if (entry) {
    file.channels[channel] = { ...entry, attemptedAt: new Date().toISOString() };
    await writeFeedFile(file).catch(() => undefined);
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
      complete: entry?.complete === true,
      eof: entry?.eof === true,
      pages: entry?.pages ?? 0,
    };
  });
}

export function isFeedChannel(value: string | null): value is FeedChannel {
  return !!value && (FEED_CHANNELS as string[]).includes(value);
}
