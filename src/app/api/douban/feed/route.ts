import { NextRequest, NextResponse } from 'next/server';

import {
  ensureWeeklyRefresh,
  feedStatus,
  FEED_MAX_AGE_MS,
  FEED_PAGE_SIZE,
  getChannelData,
  isFeedChannel,
} from '@/lib/douban-feed';
import { featureGuard } from '@/lib/feature-guard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 豆瓣首页数据（服务端缓存一周）
 *
 * GET /api/douban/feed?channel=hot_tv&start=0&limit=20
 * GET /api/douban/feed?status=1               查看各频道缓存状态
 *
 * 客户端只读这里，不再直连豆瓣；未命中或过期由服务端回源并回填。
 */
export async function GET(request: NextRequest) {
  const disabled = featureGuard('douban');
  if (disabled) return disabled;

  const { searchParams } = new URL(request.url);

  // 状态查询（管理后台/排障用）
  if (searchParams.get('status') === '1') {
    const channels = await feedStatus();
    return NextResponse.json({
      code: 200,
      maxAgeMs: FEED_MAX_AGE_MS,
      channels,
    });
  }

  const channel = searchParams.get('channel');
  if (!isFeedChannel(channel)) {
    return NextResponse.json(
      {
        error: 'channel 参数无效',
        allowed: ['hot_tv', 'hot_movie', 'variety', 'anime', 'top250'],
      },
      { status: 400 },
    );
  }

  const start = Math.max(0, parseInt(searchParams.get('start') || '0', 10) || 0);
  const limitRaw = parseInt(
    searchParams.get('limit') || String(FEED_PAGE_SIZE),
    10,
  );
  const limit = Math.min(60, Math.max(1, Number.isFinite(limitRaw) ? limitRaw : FEED_PAGE_SIZE));

  // 懒触发：超过 7 天就在后台刷新，不阻塞本次请求
  ensureWeeklyRefresh(request);

  try {
    const data = await getChannelData(channel, request, start);
    const list = data.items.slice(start, start + limit);
    return NextResponse.json(
      {
        code: 200,
        message: '获取成功',
        channel: data.channel,
        label: data.label,
        list,
        total: data.items.length,
        start,
        limit,
        hasMore: start + list.length < data.items.length,
        cachedAt: data.fetchedAt,
        expiresAt: data.expiresAt,
        stale: data.stale,
        source: data.source,
        maxAgeMs: FEED_MAX_AGE_MS,
      },
      {
        headers: {
          // 分页数据绝不能进任何中间缓存：Lucky/Nginx/CDN/OkHttp 只要缓存了
          // 一次「只有一页」的旧响应，服务端修好客户端也还是翻不出第二页。
          'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
          Pragma: 'no-cache',
          'X-GYTV-Feed-Source': data.source,
          'X-GYTV-Feed-Stale': String(data.stale),
        },
      },
    );
  } catch (error) {
    return NextResponse.json(
      {
        error: '读取豆瓣数据失败',
        details: error instanceof Error ? error.message : 'unknown error',
      },
      { status: 502 },
    );
  }
}
