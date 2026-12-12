/* eslint-disable no-console */
import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import { cachedJson } from '@/lib/api-cache';
import { ApiSite, getAvailableApiSites, getCacheTime } from '@/lib/config';
import { featureGuard } from '@/lib/feature-guard';
import { getDetailFromApi } from '@/lib/downstream';
import { rewriteEpisodesForAdFilter } from '@/lib/episode-rewriter';
import { SearchResult } from '@/lib/types';

export const runtime = 'nodejs';

/**
 * 详情抓取带一次重试。
 * 资源站偶发 5xx / 连接被掐很常见（尤其是刚被并发拉过一轮详情之后），
 * 重试一次基本都能过，比直接把 500 抛给客户端体验好得多。
 */
async function fetchDetailWithRetry(apiSite: ApiSite, id: string) {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      return await getDetailFromApi(apiSite, id);
    } catch (error) {
      lastError = error;
      console.warn(
        `[Detail] 第 ${attempt} 次抓取失败`,
        apiSite.key,
        id,
        error instanceof Error ? error.message : error,
      );
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 350));
    }
  }
  throw lastError;
}

export async function GET(request: NextRequest) {
  const disabled = featureGuard('detail');
  if (disabled) return disabled;

  const authResult = verifyApiAuth(request);
  if (!authResult.isValid) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const authInfo = getAuthInfoFromCookie(request);
  const username =
    authInfo?.username || (authResult.isLocalMode ? '__local__' : '');

  const { searchParams } = new URL(request.url);
  const id = (searchParams.get('id') || '').trim();
  const sourceCode = (searchParams.get('source') || '').trim();

  if (!id || !sourceCode) {
    return NextResponse.json(
      { error: 'id 和 source 不能为空' },
      { status: 400 },
    );
  }

  if (!/^[\w-]+$/.test(id)) {
    return NextResponse.json(
      { error: '资源站详情 id 格式无效' },
      { status: 400 },
    );
  }

  try {
    const apiSites = await getAvailableApiSites(username);
    const apiSite = apiSites.find((site) => site.key === sourceCode);

    if (!apiSite) {
      return NextResponse.json(
        { error: '未找到对应的资源站配置' },
        { status: 400 },
      );
    }

    // 详情页数据 30 分钟内直接复用，过期后 12 小时内返回旧数据并后台刷新。
    // 资源站响应普遍 1~3 秒，缓存后二次进入详情页基本是瞬开。
    const cacheTime = await getCacheTime();
    const { data: result, meta } = await cachedJson(
      `detail:${sourceCode}:${id}`,
      { ttl: 1800, stale: 12 * 3600 },
      () => fetchDetailWithRetry(apiSite, id),
    );

    const finalResult = await rewriteEpisodesForAdFilter(result, request);

    return NextResponse.json(finalResult, {
      headers: {
        'Cache-Control': `public, max-age=${Math.min(cacheTime, 600)}, s-maxage=${cacheTime}`,
        'CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
        'Vercel-CDN-Cache-Control': `public, s-maxage=${cacheTime}`,
        'Netlify-Vary': 'query',
        'X-GYTV-Cache': meta.hit,
        'X-GYTV-Cache-Age': meta.ageSeconds.toString(),
      },
    });
  } catch (error) {
    const details = error instanceof Error ? error.message : 'unknown error';
    console.error('[Detail] 读取详情失败', sourceCode, id, details);
    return NextResponse.json(
      {
        error: '读取详情失败',
        details,
        source: sourceCode,
        id,
        retryable: true,
      },
      { status: 502 },
    );
  }
}
