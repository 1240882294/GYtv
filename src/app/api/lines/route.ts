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
import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import {
  generateContentKey,
  normalizeTitle,
} from '@/lib/content-key';
import { getAvailableApiSites, getCacheTime, getConfig } from '@/lib/config';
import { searchFromApi } from '@/lib/downstream';
import { rewriteEpisodesForAdFilterMany } from '@/lib/episode-rewriter';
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
    const searchPromises = apiSites.map((site) =>
      Promise.race([
        searchFromApi(site, q),
        new Promise<SearchResult[]>((_, reject) =>
          setTimeout(() => reject(new Error('timeout')), 20000),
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
    const rewritten = await rewriteEpisodesForAdFilterMany(results, request);

    // 去重：同一 source+id 保留一条
    const seen = new Set<string>();
    const lines: LineItem[] = [];
    for (const r of rewritten) {
      const lineKey = `${r.source}+${r.id}`;
      if (seen.has(lineKey)) continue;
      seen.add(lineKey);
      lines.push({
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

    const cacheTime = await getCacheTime();
    return NextResponse.json(
      {
        q,
        content_key: lines[0]?.content_key || generateContentKey({ title: q, year }),
        lines,
        count: lines.length,
      },
      { status: 200, headers: { ...corsHeaders(), 'Cache-Control': `public, max-age=${Math.min(cacheTime, 300)}` } },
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
