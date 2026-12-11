import { NextResponse } from 'next/server';

import { getCacheStats, SUBJECT_TTL_MS } from '@/lib/media-cache';

export const runtime = 'nodejs';

/**
 * GET /api/admin/douban-cache
 * 查看豆瓣本地缓存占用情况
 */
export async function GET() {
  const stats = await getCacheStats();
  return NextResponse.json({
    ok: true,
    root: stats.root,
    subjects: stats.subjectCount,
    images: stats.imageCount,
    imageSizeMB: Number((stats.imageBytes / 1024 / 1024).toFixed(2)),
    ttlDays: Math.round(SUBJECT_TTL_MS / 86400000),
  });
}
