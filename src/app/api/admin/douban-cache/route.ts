import { NextResponse } from 'next/server';

import {
  enforceCacheLimit,
  getCacheStats,
  SUBJECT_TTL_MS,
} from '@/lib/media-cache';

export const runtime = 'nodejs';

/**
 * GET /api/admin/douban-cache
 * 查看豆瓣本地缓存占用情况
 * 加 ?trim=1 可立即触发一次容量检查与 LRU 淘汰
 */
export async function GET(request: Request) {
  const trim = new URL(request.url).searchParams.get('trim') === '1';
  if (trim) {
    await enforceCacheLimit();
  }
  const stats = await getCacheStats();
  return NextResponse.json({
    ok: true,
    root: stats.root,
    subjects: stats.subjectCount,
    images: stats.imageCount,
    imageSizeMB: Number((stats.imageBytes / 1024 / 1024).toFixed(2)),
    totalSizeMB: Number((stats.totalBytes / 1024 / 1024).toFixed(2)),
    limitMB: Math.round(stats.limitBytes / 1024 / 1024),
    usagePercent: stats.usagePercent,
    ttlDays: Math.round(SUBJECT_TTL_MS / 86400000),
  });
}
