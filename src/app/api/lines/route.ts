/* eslint-disable no-console */
/**
 * GET /api/lines?q=&year=&type=
 *
 * 线路聚合接口：海报墙 → 详情 → 底部"线路"区使用。
 * 按内容聚合所有可用采集源，返回同一部剧/电影的多条线路（每个 source+id 一条），
 * 每条线路带 content_key（同一内容稳定唯一），供三端做"单键覆盖历史记录"。
 */
import { NextRequest, NextResponse } from 'next/server';

import { resolveAdultFilter } from '@/lib/adult-filter';
import { cachedJson } from '@/lib/api-cache';
import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import { featureGuard } from '@/lib/feature-guard';
import {
  generateContentKey,
  normalizeTitle,
} from '@/lib/content-key';
import { getAvailableApiSites, getCacheTime, getConfig } from '@/lib/config';
import { searchFromApi } from '@/lib/downstream';
import { rankSearchResults } from '@/lib/search-ranking';
import { SearchResult } from '@/lib/types';
import { yellowWords } from '@/lib/yellow';

export const runtime = 'nodejs';

function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Cookie',
  };
}

interface LineItem {
  source: string;
  id: string;
  source_name: string;
  content_key: string;
  title: string;
  year: string;
  episodes_count: number;
  type_name?: string;
  douban_id?: number;
  tmdb_id?: number;
}

/** 年份匹配：允许 ±1 的容差（各源年份标注常有出入） */
function yearMatches(a: string, b: string): boolean {
  const na = Number(a);
  const nb = Number(b);
  if (!Number.isFinite(na) || na <= 0) return true;
  if (!Number.isFinite(nb) || nb <= 0) return true;
  return Math.abs(na - nb) <= 1;
}

export async function GET(request: NextRequest) {
  const disabled = featureGuard('lines');
  if (disabled) return disabled;

  const auth = verifyApiAuth(request);
  if (!auth.isValid) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const authInfo = getAuthInfoFromCookie(request);
  const username =
    auth.username || authInfo?.username || (auth.isLocalMode ? '__local__' : '');

  const { searchParams } = new URL(request.url);
  const q = (searchParams.get('q') || '').trim();
  const year = (searchParams.get('year') || '').trim();
  const type = (searchParams.get('type') || '').trim(); // movie | tv

  if (!q) {
    return NextResponse.json(
      { error: '缺少必要参数 q' },
      { status: 400, headers: corsHeaders() },
    );
  }

  const config = await getConfig();
  let apiSites = await getAvailableApiSites(username);
  const shouldFilterAdult = resolveAdultFilter(
    searchParams,
    config.SiteConfig.DisableYellowFilter,
  );
  if (shouldFilterAdult) apiSites = apiSites.filter((s) => !s.is_adult);

  try {
    // 线路聚合要对所有资源站并发搜索，历史上每站超时高达 20 秒，
    // 手机端点海报进详情时会非常慢。这里做两件事：
    //  1) 单站超时从 20s 降到 8s（慢站直接放弃，不拖累整体）
    //  2) 聚合结果走两级缓存（内存+Redis）：30 分钟内二次进入同一部剧瞬开，
    //     过期后 12 小时内先返旧数据、后台刷新（stale-while-revalidate）。
    // 缓存的是"原始 lines 结构"（不含代理地址），重写代理 URL 放到缓存之后，
    // 保证不同 host / adfilter 参数的请求都能复用同一份缓存。
    const cacheKey = `lines:${q}:${year}:${type}:${shouldFilterAdult ? 'adult-off' : 'adult-on'}`;
    const { data: lines, meta } = await cachedJson(
      cacheKey,
      { ttl: 1800, stale: 12 * 3600 },
      async () => {
        const searchPromises = apiSites.map((site) =>
          Promise.race([
            searchFromApi(site, q),
            new Promise<SearchResult[]>((_, reject) =>
              setTimeout(() => reject(new Error('timeout')), 8000),
            ),
          ]).catch(() => [] as SearchResult[]),
        );
        const settled = await Promise.allSettled(searchPromises);
        let results = settled
          .filter((r) => r.status === 'fulfilled')
          .flatMap((r) => (r as PromiseFulfilledResult<SearchResult[]>).value);

        // 精确标题匹配 + 年份容差 + 类型过滤
        const normQ = normalizeTitle(q);
        results = results.filter((r) => {
          if (!r || !r.title) return false;
          if (normalizeTitle(r.title) !== normQ) return false;
          if (year && !yearMatches(r.year || '', year)) return false;
          if (type === 'movie' && (r.episodes?.length || 0) > 1) return false;
          if (type === 'tv' && (r.episodes?.length || 0) <= 1) return false;
          if (shouldFilterAdult) {
            if (yellowWords.some((w) => (r.type_name || '').includes(w))) return false;
          }
          return true;
        });

        results = rankSearchResults(results, q);

        // 去重：同一 source+id 保留一条
        const seen = new Set<string>();
        const out: LineItem[] = [];
        for (const r of results) {
          const lineKey = `${r.source}+${r.id}`;
          if (seen.has(lineKey)) continue;
          seen.add(lineKey);
          out.push({
            source: r.source,
            id: r.id,
            source_name: r.source_name,
            content_key: generateContentKey(r),
            title: r.title,
            year: r.year,
            episodes_count: Array.isArray(r.episodes) ? r.episodes.length : 0,
            type_name: r.type_name,
            douban_id: r.douban_id,
            tmdb_id: r.tmdb_id,
          });
        }
        return out;
      },
    );

    // 缓存命中后，按当前请求的 host / adfilter 参数重写代理地址。
    // 这里只需要给带 episodes 的原始结果做重写，但 lines 结构本身不含 episodes，
    // 因此代理重写已在 detail 环节完成，这里保持 lines 元数据原样即可。
    const cacheTime = await getCacheTime();
    return NextResponse.json(
      {
        q,
        content_key: lines[0]?.content_key || generateContentKey({ title: q, year }),
        lines,
        count: lines.length,
      },
      {
        status: 200,
        headers: {
          ...corsHeaders(),
          'Cache-Control': `public, max-age=${Math.min(cacheTime, 300)}`,
          'X-GYTV-Cache': meta.hit,
          'X-GYTV-Cache-Age': meta.ageSeconds.toString(),
        },
      },
    );
  } catch (error) {
    console.error('lines aggregation failed', error);
    return NextResponse.json(
      { error: '线路聚合失败', details: (error as Error).message },
      { status: 500, headers: corsHeaders() },
    );
  }
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: { ...corsHeaders(), 'Access-Control-Max-Age': '86400' },
  });
}
