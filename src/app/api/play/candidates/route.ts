/* eslint-disable no-console */
/**
 * GET /api/play/candidates?q=<标题>&year=&type=
 *
 * 服务端「给数据和方法」：汇聚同一影片的所有线路，返回每条线路的
 * **原始上游 m3u8 地址**（未做广告过滤代理改写），由客户端在自己网络下
 * 测速择优（对齐原始 Web 播放页方案）。服务端本身不测速、不排序择优。
 *
 * 客户端流程：
 *   1) 调本接口拿候选线路（每条含 episodes 原始地址）
 *   2) 客户端并发测速（拉 m3u8 + 首片），按证据分级选最优
 *   3) 用选中线路的 source/id 调 /api/detail（默认代理）拿过滤后的播放地址
 *   4) 点「换线路」时重复 1~3，重新测速
 */
import { NextRequest, NextResponse } from 'next/server';

import { verifyApiAuth } from '@/lib/auth';
import { collectCandidateSources } from '@/lib/candidate-sources';
import { buildProxyEpisodes } from '@/lib/episode-rewriter';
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

  const username =
    authResult.username ||
    (authResult.isLocalMode ? '__local__' : '');

  try {
    const result = await collectCandidateSources({
      q,
      year,
      type,
      username,
      searchParams,
    });

    // 每条候选同时给两种地址：
    // - episodes：上游原始 m3u8，供客户端在自己网络下测速
    // - episodes_proxied：广告过滤代理地址，客户端可直接播放
    //   有了它，客户端选中最优线路后不必再调 /api/detail（少一次上游请求，
    //   避免资源站限流导致的「读取详情失败」）
    const candidates = await Promise.all(
      result.candidates.map(async (item) => ({
        ...item,
        episodes_proxied: await buildProxyEpisodes(
          item.episodes,
          item.source,
          request,
        ),
      })),
    );

    return NextResponse.json(
      {
        success: true,
        q: result.q,
        content_key: result.content_key,
        candidates,
        count: result.count,
        duration_ms: result.durationMs,
        // 明确告诉客户端：测速择优由客户端执行，服务端不测速
        benchmark_by: 'client',
      },
      {
        status: 200,
        headers: {
          ...corsHeaders(),
          'Cache-Control': 'no-store',
          'X-GYTV-Candidates': String(result.count),
          'X-GYTV-Benchmark-By': 'client',
        },
      },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : '汇聚失败';
    const status = message.includes('未找到') || message.includes('没有可用') ? 404 : 502;
    console.error('[PlayCandidates] 汇聚失败:', message);
    return NextResponse.json(
      { error: '候选线路汇聚失败', details: message },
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
