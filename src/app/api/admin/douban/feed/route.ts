/* eslint-disable no-console */
import { NextRequest, NextResponse } from 'next/server';

import { verifyApiAuth } from '@/lib/auth';
import {
  FEED_CHANNELS,
  feedStatus,
  isFeedChannel,
  refreshChannels,
  type FeedChannel,
} from '@/lib/douban-feed';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function guard(request: NextRequest): boolean {
  const auth = verifyApiAuth(request);
  if (!auth.isValid) return false;
  if (auth.isLocalMode) return true;
  return auth.isOwner || auth.role === 'owner' || auth.role === 'admin';
}

function denied() {
  return NextResponse.json(
    { success: false, error: '无权限操作豆瓣数据' },
    { status: 401 },
  );
}

/** 查看各频道缓存状态 */
export async function GET(request: NextRequest) {
  if (!guard(request)) return denied();
  const channels = await feedStatus();
  return NextResponse.json({ success: true, channels });
}

/**
 * 立即拉取（默认全部频道，可传 channels 指定）
 * body: { channels?: ["hot_tv", ...] }
 */
export async function POST(request: NextRequest) {
  if (!guard(request)) return denied();

  let channels: FeedChannel[] = [...FEED_CHANNELS];
  try {
    const body = await request.json().catch(() => ({}));
    const raw = Array.isArray(body?.channels) ? body.channels : [];
    const picked = raw.filter((c: string) => isFeedChannel(c)) as FeedChannel[];
    if (picked.length > 0) channels = picked;
  } catch {
    // 无 body 视为全量
  }

  try {
    const { results, updatedAt } = await refreshChannels(channels, request);
    const okCount = results.filter((r) => r.ok).length;
    return NextResponse.json({
      success: okCount > 0,
      updatedAt,
      okCount,
      total: results.length,
      results,
    });
  } catch (error) {
    console.error('[DoubanFeed] 手动刷新失败', error);
    return NextResponse.json(
      {
        success: false,
        error: '拉取失败',
        details: error instanceof Error ? error.message : 'unknown error',
      },
      { status: 502 },
    );
  }
}
