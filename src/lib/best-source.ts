/* eslint-disable no-console */
/**
 * 服务端择优取址（Source Auto-Selection）
 *
 * 需求背景：
 * - 客户端不再展示多条播放源，也不在端上做测速择优；
 * - 客户端只向服务端索取「这一个影片的最优播放地址」；
 * - 服务端负责：源汇聚 → 各源解析详情 → 测速 → 选出最优线路 → 返回单条；
 * - 点「线路刷新」时客户端再次请求（refresh=1），服务端重新测速选最优。
 *
 * 本模块把原本散落在 Web 播放页（已归档）和客户端的择优逻辑统一收敛到服务端，
 * 三端共用同一套口径，避免各自实现导致体验不一致。
 *
 * 不缓存「择优结果」：用户要求每次进入、每次刷新都重新测速，保证拿到当前最优。
 * 但源汇聚与详情解析仍可复用底层数据缓存（downstream / api-cache），不影响实时性主体。
 */

import { resolveAdultFilter } from './adult-filter';
import {
  generateContentKey,
  normalizeTitle,
} from './content-key';
import {
  getAvailableApiSites,
  getConfig,
  ApiSite,
} from './config';
import { getDetailFromApi, searchFromApi } from './downstream';
import {
  benchmarkSources,
  BenchmarkCandidate,
  BenchmarkResult,
} from './source-benchmark';
import { rankSearchResults } from './search-ranking';
import { SearchResult } from './types';
import { yellowWords } from './yellow';

const SEARCH_TIMEOUT_MS = 8000;
const DETAIL_TIMEOUT_MS = 8000;
/** 单次最多汇聚多少个源参与测速，避免影片源过多拖慢响应 */
const MAX_CANDIDATES = 12;
/** 测速并发数 */
const BENCH_CONCURRENCY = 3;

export interface BestSourceOptions {
  /** 精确标题 */
  q: string;
  year?: string;
  type?: string; // movie | tv
  /** 用第几集做测速（默认 0），避免恰好抽到坏集 */
  episodeIndex?: number;
  /** 是否启用成人过滤 */
  filterAdult?: boolean;
  /** 指定用户名（取该用户可用的资源站） */
  username?: string;
  /** 来自请求的查询参数，用于解析成人过滤开关 */
  searchParams?: URLSearchParams;
}

export interface SourceProbeReport {
  source: string;
  source_name: string;
  status: BenchmarkResult['status'];
  quality: string;
  speedKBps?: number;
  startupTimeMs?: number;
  pingTime: number;
  playable: boolean;
  message?: string;
}

export interface BestSourceResult {
  /** 最优线路的完整详情（episodes 为上游原始地址，调用方再做代理改写） */
  best: SearchResult;
  /** 选中的源 key / id */
  source: string;
  id: string;
  content_key: string;
  /** 参与测速的线路数量 */
  candidateCount: number;
  /** 全部线路测速报告（按择优顺序） */
  probes: SourceProbeReport[];
  /** 用时（毫秒） */
  durationMs: number;
  /** 是否走了降级（所有测速失败，回退到第一个有地址的源） */
  fallback: boolean;
}

/** 年份匹配：允许 ±1 容差（与 /api/lines 保持一致） */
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
 * 汇聚 + 测速 + 择优，返回单条最优线路。
 * 若找不到任何可用线路，抛出错误由调用方转成 404/502。
 */
export async function pickBestSource(
  options: BestSourceOptions,
): Promise<BestSourceResult> {
  const startedAt = performance.now();
  const q = (options.q || '').trim();
  if (!q) throw new Error('缺少影片标题 q');

  const config = await getConfig();
  const shouldFilterAdult = options.filterAdult ?? resolveAdultFilter(
    options.searchParams || new URLSearchParams(),
    config.SiteConfig.DisableYellowFilter,
  );

  let apiSites: ApiSite[] = await getAvailableApiSites(options.username || '__local__');
  if (shouldFilterAdult) apiSites = apiSites.filter((s) => !s.is_adult);
  if (apiSites.length === 0) throw new Error('当前账号没有可用的资源站');

  // ---- 1) 源汇聚：并发搜索所有资源站，精确匹配同一部影片 ----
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
    if (shouldFilterAdult) {
      if (yellowWords.some((w) => (r.type_name || '').includes(w))) return false;
    }
    return true;
  });

  // 同一 source+id 去重 + 相关性排序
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

  // ---- 2) 各源拉详情，拿第 N 集的原始 m3u8 作为测速地址 ----
  const idx = Math.max(0, options.episodeIndex ?? 0);
  const siteByKey = new Map(apiSites.map((s) => [s.key, s]));
  const candidates: BenchmarkCandidate[] = [];
  const detailById = new Map<string, SearchResult>();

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
      const probeUrl = detail.episodes[Math.min(idx, detail.episodes.length - 1)];
      if (!probeUrl) return;
      detailById.set(`${item.source}+${item.id}`, detail);
      candidates.push({
        source: item.source,
        id: item.id,
        name: item.source_name,
        url: probeUrl,
        // referer 不显式指定：source-benchmark 会用上游同源 address，
        // 与 /api/detail 的代理 referer 策略一致。
      });
    } catch (error) {
      console.warn('[BestSource] 详情解析失败', item.source, item.id, (error as Error).message);
    }
  });
  await Promise.all(detailTasks);

  if (candidates.length === 0) throw new Error('所有线路都没有可用的播放地址');

  // ---- 3) 服务端测速择优 ----
  const rankedResults = await benchmarkSources(candidates, { concurrency: BENCH_CONCURRENCY });
  const probes: SourceProbeReport[] = rankedResults.map((r) => ({
    source: r.source,
    source_name: candidates.find((c) => c.source === r.source && c.id === r.id)?.name || r.source,
    status: r.status,
    quality: r.quality,
    speedKBps: r.speedKBps,
    startupTimeMs: r.startupTimeMs,
    pingTime: r.pingTime,
    playable: r.playable,
    message: r.message,
  }));

  const winner = rankedResults[0];
  const bestDetail = detailById.get(`${winner.source}+${winner.id}`);
  if (!bestDetail) throw new Error('择优结果详情丢失');

  const durationMs = Math.round(performance.now() - startedAt);
  return {
    best: bestDetail,
    source: winner.source,
    id: winner.id,
    content_key: generateContentKey(bestDetail) || generateContentKey({ title: q, year: options.year }),
    candidateCount: candidates.length,
    probes,
    durationMs,
    fallback: false,
  };
}
