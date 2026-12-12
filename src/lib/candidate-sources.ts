/* eslint-disable no-console */
/**
 * 候选线路汇聚（Candidate Sources）——服务端只给「数据」，不测速。
 *
 * 设计背景（2026-12-12 方向修正）：
 * - 服务端与客户端常不在同一网络（如服务端联通、客户端移动/外网），
 *   服务端测速结果对客户端不准。测速择优必须放到客户端执行。
 * - 因此服务端退回到原始 Web 端角色：只做「源汇聚 → 各源解析详情 →
 *   给出每条候选线路的原始 m3u8 地址」，由客户端在自己网络下测速选最优。
 * - 不再调用 benchmarkSources，不做任何测速/排序择优。
 *
 * 返回给客户端的 episodes 是上游原始地址（未做广告过滤代理改写），
 * 专供客户端测速；客户端选定线路后，再用 /api/detail（默认代理）拿
 * 过滤后的可播放地址。
 */

import { resolveAdultFilter } from './adult-filter';
import { generateContentKey, normalizeTitle } from './content-key';
import { ApiSite, getAvailableApiSites, getConfig } from './config';
import { getDetailFromApi, searchFromApi } from './downstream';
import { rankSearchResults } from './search-ranking';
import { SearchResult } from './types';
import { yellowWords } from './yellow';

const SEARCH_TIMEOUT_MS = 8000;
const DETAIL_TIMEOUT_MS = 8000;
/** 单次最多汇聚多少个候选线路 */
const MAX_CANDIDATES = 12;

export interface CandidateSourceOptions {
  /** 精确标题 */
  q: string;
  year?: string;
  type?: string; // movie | tv
  /** 指定用户名（取该用户可用的资源站） */
  username?: string;
  /** 是否过滤成人资源；不传则按 searchParams + 后台配置解析 */
  filterAdult?: boolean;
  /** 来自请求的查询参数，用于解析成人过滤开关 */
  searchParams?: URLSearchParams;
}

/** 单条候选线路：带原始 m3u8 地址，供客户端测速 */
export interface CandidateSource {
  source: string;
  id: string;
  source_name: string;
  content_key: string;
  title: string;
  year: string;
  type_name: string;
  douban_id?: number;
  tmdb_id?: number;
  /** 上游原始播放地址（未代理），供客户端在自己网络测速 */
  episodes: string[];
  episodes_titles: string[];
}

export interface CandidateSourcesResult {
  q: string;
  content_key: string;
  candidates: CandidateSource[];
  count: number;
  durationMs: number;
}

function yearMatches(a: string, b: string): boolean {
  const na = Number(a);
  const nb = Number(b);
  if (!Number.isFinite(na) || na <= 0) return true;
  if (!Number.isFinite(nb) || nb <= 0) return true;
  return Math.abs(na - nb) <= 1;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timeout`)), ms),
    ),
  ]);
}

/**
 * 汇聚所有资源站，返回同一部影片的多条候选线路（每条带原始 m3u8）。
 * 不做测速、不排序择优——这是客户端的职责。
 */
export async function collectCandidateSources(
  options: CandidateSourceOptions,
): Promise<CandidateSourcesResult> {
  const startedAt = performance.now();
  const q = (options.q || '').trim();
  if (!q) throw new Error('缺少影片标题 q');

  const config = await getConfig();
  const shouldFilterAdult =
    options.filterAdult ??
    resolveAdultFilter(
      options.searchParams || new URLSearchParams(),
      config.SiteConfig.DisableYellowFilter,
    );

  let apiSites: ApiSite[] = await getAvailableApiSites(options.username || '__local__');
  if (shouldFilterAdult) apiSites = apiSites.filter((s) => !s.is_adult);
  if (apiSites.length === 0) throw new Error('当前账号没有可用的资源站');

  // ---- 1) 并发搜索所有资源站，精确匹配同一部影片 ----
  const searchPromises = apiSites.map((site) =>
    withTimeout(searchFromApi(site, q), SEARCH_TIMEOUT_MS, `search:${site.key}`).catch(
      () => [] as SearchResult[],
    ),
  );
  const settled = await Promise.allSettled(searchPromises);
  let results = settled
    .filter((r) => r.status === 'fulfilled')
    .flatMap((r) => (r as PromiseFulfilledResult<SearchResult[]>).value);

  const normQ = normalizeTitle(q);
  results = results.filter((r) => {
    if (!r || !r.title) return false;
    if (normalizeTitle(r.title) !== normQ) return false;
    if (options.year && !yearMatches(r.year || '', options.year)) return false;
    if (options.type === 'movie' && (r.episodes?.length || 0) > 1) return false;
    if (options.type === 'tv' && (r.episodes?.length || 0) <= 1) return false;
    if (shouldFilterAdult && yellowWords.some((w) => (r.type_name || '').includes(w))) return false;
    return true;
  });

  const seen = new Set<string>();
  const unique: SearchResult[] = [];
  for (const r of results) {
    const key = `${r.source}+${r.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(r);
  }
  const ranked = rankSearchResults(unique, q).slice(0, MAX_CANDIDATES);
  if (ranked.length === 0) throw new Error('未找到匹配的影片');

  // ---- 2) 各源拉详情，拿到完整原始 episodes（不做测速、不做代理改写） ----
  const siteByKey = new Map(apiSites.map((s) => [s.key, s]));
  const candidates: CandidateSource[] = [];

  const detailTasks = ranked.map(async (item) => {
    try {
      const site = siteByKey.get(item.source);
      if (!site) return;
      const detail = await withTimeout(
        getDetailFromApi(site, item.id),
        DETAIL_TIMEOUT_MS,
        `detail:${item.source}`,
      );
      if (!detail || !Array.isArray(detail.episodes) || detail.episodes.length === 0) return;
      candidates.push({
        source: item.source,
        id: item.id,
        source_name: item.source_name || item.source,
        content_key: generateContentKey(detail) || generateContentKey({ title: q, year: options.year }),
        title: detail.title || item.title,
        year: detail.year || item.year || '',
        type_name: detail.type_name || '',
        douban_id: detail.douban_id,
        tmdb_id: detail.tmdb_id,
        // 原始上游地址，供客户端测速；绝不在此处做广告过滤代理改写
        episodes: detail.episodes,
        episodes_titles: Array.isArray(detail.episodes_titles) ? detail.episodes_titles : [],
      });
    } catch (error) {
      console.warn('[CandidateSources] 详情解析失败', item.source, item.id, (error as Error).message);
    }
  });
  await Promise.all(detailTasks);

  if (candidates.length === 0) throw new Error('所有线路都没有可用的播放地址');

  // 保持 rankSearchResults 的相关性顺序（非测速顺序），客户端会自己重排
  const durationMs = Math.round(performance.now() - startedAt);
  return {
    q,
    content_key: candidates[0]?.content_key || generateContentKey({ title: q, year: options.year }),
    candidates,
    count: candidates.length,
    durationMs,
  };
}
