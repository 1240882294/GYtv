/* eslint-disable no-console */
/**
 * GET /api/play/best?q=<标题>&year=&type=movie|tv&episode=0&refresh=1
 *
 * 服务端择优取址：客户端不再展示多条播放源、也不在端上测速。
 * 本接口内部完成「源汇聚 → 各源解析详情 → 服务端测速 → 选最优线路」，
 * 只把最优线路的一条完整播放地址返回给客户端。
 *
 * - 每次请求（含「线路刷新」按钮触发的 refresh=1）都重新测速，保证拿到当前最优。
 * - 源汇聚能力仍在服务端（/api/lines 保留），本接口复用同一套汇聚口径。
 * - 视频流的实时缓冲由客户端播放器负责，本接口只提供地址，不做流缓冲。
 */
import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import { pickBestSource } from '@/lib/best-source';
import { rewriteEpisodesForAdFilter } from '@/lib/episode-rewriter';
import { featureGuard } from '@/lib/feature-guard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Cookie',
  };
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
    authResult.username ||
    authInfo?.username ||
    (authResult.isLocalMode ? '__local__' : '');

  const { searchParams } = new URL(request.url);
  const q = (searchParams.get('q') || '').trim();
  const year = (searchParams.get('year') || '').trim();
  const type = (searchParams.get('type') || '').trim();
  const episode = Number(searchParams.get('episode') || '0');
  // refresh=1 语义：线路刷新按钮触发，强制重新测速选最优。
  // 本接口本就不缓存择优结果，refresh 参数用于显式表达意图并写入诊断头。
  const refresh = searchParams.get('refresh') === '1';

  if (!q) {
    return NextResponse.json(
      { error: '缺少必要参数 q' },
      { status: 400, headers: corsHeaders() },
    );
  }

  const startedAt = performance.now();
  try {
    const result = await pickBestSource({
      q,
      year,
      type,
      episodeIndex: Number.isFinite(episode) && episode >= 0 ? episode : 0,
      username,
      searchParams,
    });

    // 把最优线路的 episodes 改写成服务端代理地址（广告过滤 / Referer 由服务端处理）。
    const bestWithProxy = await rewriteEpisodesForAdFilter(result.best, request);

    const totalMs = Math.round(performance.now() - startedAt);
    return NextResponse.json(
      {
        success: true,
        // 单一线路：不再返回多条播放源列表
        source: result.source,
        id: result.id,
        source_name: bestWithProxy.source_name,
        content_key: result.content_key,
        title: bestWithProxy.title,
        year: bestWithProxy.year,
        poster: bestWithProxy.poster,
        desc: bestWithProxy.desc,
        type_name: bestWithProxy.type_name,
        // 与客户端 parseItem 对齐：remarks 用于集数/评分提示，缺省时端上有「共 N 集」兜底
        remarks: bestWithProxy.remarks || '',
        douban_id: bestWithProxy.douban_id,
        tmdb_id: bestWithProxy.tmdb_id,
        episodes: bestWithProxy.episodes,
        episodes_titles: bestWithProxy.episodes_titles,
        // 诊断信息：端上可用于「线路刷新」后提示用户换到了哪条线
        candidate_count: result.candidateCount,
        benchmark: result.probes,
        fallback: result.fallback,
        refreshed: refresh,
        duration_ms: totalMs,
      },
      {
        status: 200,
        headers: {
          ...corsHeaders(),
          'Cache-Control': 'no-store',
          'X-GYTV-Best-Source': result.source,
          'X-GYTV-Benchmark-Count': String(result.candidateCount),
          'X-GYTV-Best-DurationMs': String(totalMs),
          'X-GYTV-Best-Refreshed': refresh ? '1' : '0',
        },
      },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : '择优失败';
    const status = message.includes('未找到') || message.includes('没有可用') ? 404 : 502;
    console.error('[PlayBest] 择优失败:', message);
    return NextResponse.json(
      { error: '服务端择优失败', details: message },
      { status, headers: corsHeaders() },
    );
  }
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: { ...corsHeaders(), 'Access-Control-Max-Age': '86400' },
  });
}
