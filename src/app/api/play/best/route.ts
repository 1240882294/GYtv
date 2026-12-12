/* eslint-disable no-console */
/**
 * GET /api/play/best  —— 已废弃（deprecated），保留为兼容层。
 *
 * 2026-12-12 方向修正：测速择优已移到客户端执行（服务端网络与客户端网络可能不同，
 * 服务端测速对客户端不准）。新客户端请改用 /api/play/candidates 拿候选线路，
 * 在客户端自行测速选最优，再用 /api/detail 拿代理播放地址。
 *
 * 本接口仅为兼容尚未升级的旧客户端：汇聚候选后返回【第一条】作为兜底，
 * 不再做任何服务端测速（benchmark_by=client）。
 */
import { NextRequest, NextResponse } from 'next/server';

import { verifyApiAuth } from '@/lib/auth';
import { collectCandidateSources } from '@/lib/candidate-sources';
import { rewriteEpisodesForAdFilter } from '@/lib/episode-rewriter';
import { featureGuard } from '@/lib/feature-guard';
import { SearchResult } from '@/lib/types';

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

  const { searchParams } = new URL(request.url);
  const q = (searchParams.get('q') || '').trim();
  const year = (searchParams.get('year') || '').trim();
  const type = (searchParams.get('type') || '').trim();

  if (!q) {
    return NextResponse.json(
      { error: '缺少必要参数 q' },
      { status: 400, headers: corsHeaders() },
    );
  }

  const username = authResult.username || (authResult.isLocalMode ? '__local__' : '');

  try {
    const result = await collectCandidateSources({ q, year, type, username, searchParams });
    const first = result.candidates[0];
    // 兼容旧客户端字段：以第一条候选兜底，episodes 走代理改写
    const compatItem = {
      id: first.id,
      source: first.source,
      source_name: first.source_name,
      title: first.title,
      year: first.year,
      poster: '',
      desc: '',
      type_name: first.type_name,
      remarks: '',
      douban_id: first.douban_id,
      tmdb_id: first.tmdb_id,
      episodes: first.episodes,
      episodes_titles: first.episodes_titles,
    } as SearchResult;
    const proxied = await rewriteEpisodesForAdFilter(compatItem, request);

    return NextResponse.json(
      {
        success: true,
        deprecated: true,
        benchmark_by: 'client',
        source: first.source,
        id: first.id,
        source_name: first.source_name,
        content_key: first.content_key,
        title: first.title,
        year: first.year,
        poster: '',
        desc: '',
        type_name: first.type_name,
        remarks: '',
        douban_id: first.douban_id,
        tmdb_id: first.tmdb_id,
        episodes: proxied.episodes,
        episodes_titles: first.episodes_titles,
        candidate_count: result.count,
        fallback: true,
        refreshed: searchParams.get('refresh') === '1',
        duration_ms: result.durationMs,
      },
      {
        status: 200,
        headers: { ...corsHeaders(), 'Cache-Control': 'no-store', 'X-GYTV-Deprecated': '1' },
      },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : '汇聚失败';
    const status = message.includes('未找到') || message.includes('没有可用') ? 404 : 502;
    console.error('[PlayBest-compat] 失败:', message);
    return NextResponse.json(
      { error: '汇聚失败', details: message },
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
