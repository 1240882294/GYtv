/* eslint-disable no-console */
/**
 * 运维总览接口（Web 瘦身后管理后台专用）
 *  GET    —— 总览：服务状态 + 线路/用户数 + 接口开关 + 最近系统日志
 *  POST   —— 更新接口开关 { toggles: { search?: bool, ... } }
 *  DELETE —— 清空系统日志（?what=logs）
 */
import { NextRequest, NextResponse } from 'next/server';

import { verifyApiAuth } from '@/lib/auth';
import { getConfig } from '@/lib/config';
import { getLongCacheStats, enforceLongCacheLimit } from '@/lib/long-cache';
import {
  API_FEATURES,
  getToggles,
  readLogs,
  setToggles,
  clearLogs,
  type ApiFeature,
  type LogLevel,
} from '@/lib/ops-config';
import { CURRENT_VERSION } from '@/lib/version';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function noStore() {
  return { 'Cache-Control': 'no-store' };
}

export async function GET(request: NextRequest) {
  const auth = verifyApiAuth(request);
  if (!auth.isValid) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const sp = request.nextUrl.searchParams;
    const level = (sp.get('level') || 'ALL') as LogLevel | 'ALL';
    const limit = Number(sp.get('limit') || 200);

    const config = await getConfig();
    const [toggles, logs, cacheStats] = await Promise.all([
      getToggles(),
      readLogs({ level, limit }),
      getLongCacheStats(),
    ]);

    const sources = config.SourceConfig || [];
    const users = config.UserConfig?.Users || [];

    return NextResponse.json(
      {
        success: true,
        overview: {
          version: CURRENT_VERSION,
          uptimeSeconds: Math.floor(process.uptime()),
          nodeVersion: process.version,
          platform: process.platform,
          storageType: process.env.NEXT_PUBLIC_STORAGE_TYPE || 'localstorage',
          sourceCount: sources.length,
          enabledSourceCount: sources.filter((s) => !s.disabled).length,
          userCount: users.length,
          adminCount: users.filter(
            (u) => u.role === 'admin' || u.role === 'owner',
          ).length,
          publicMode: process.env.NEXT_PUBLIC_SITE_MODE === 'public',
        },
        features: API_FEATURES,
        toggles,
        logs,
        cache: {
          ...cacheStats,
          maxMB: Math.round(cacheStats.maxBytes / 1024 / 1024),
          totalMB: Number((cacheStats.totalBytes / 1024 / 1024).toFixed(2)),
        },
      },
      { headers: noStore() },
    );
  } catch (error) {
    return NextResponse.json(
      { error: '读取运维信息失败', details: (error as Error).message },
      { status: 500, headers: noStore() },
    );
  }
}

export async function POST(request: NextRequest) {
  const auth = verifyApiAuth(request);
  if (!auth.isValid) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = (await request.json()) as {
      toggles?: Partial<Record<ApiFeature, boolean>>;
    };
    if (!body.toggles || typeof body.toggles !== 'object') {
      return NextResponse.json(
        { error: '缺少 toggles 参数' },
        { status: 400 },
      );
    }
    const next = await setToggles(body.toggles);
    return NextResponse.json({ success: true, toggles: next }, { headers: noStore() });
  } catch (error) {
    return NextResponse.json(
      { error: '更新开关失败', details: (error as Error).message },
      { status: 500, headers: noStore() },
    );
  }
}

export async function DELETE(request: NextRequest) {
  const auth = verifyApiAuth(request);
  if (!auth.isValid) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const what = request.nextUrl.searchParams.get('what');
  if (what === 'logs') {
    await clearLogs();
    return NextResponse.json({ success: true, message: '日志已清空' }, { headers: noStore() });
  }
  if (what === 'cache') {
    const result = await enforceLongCacheLimit();
    const stats = await getLongCacheStats();
    return NextResponse.json(
      {
        success: true,
        message: `已按 LRU 淘汰 ${result.removed} 条`,
        cache: {
          ...stats,
          totalMB: Number((stats.totalBytes / 1024 / 1024).toFixed(2)),
          maxMB: Math.round(stats.maxBytes / 1024 / 1024),
        },
      },
      { headers: noStore() },
    );
  }
  return NextResponse.json({ error: '未知的清理目标' }, { status: 400 });
}
