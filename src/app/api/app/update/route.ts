/* eslint-disable no-console */
import { NextRequest, NextResponse } from 'next/server';

import {
  isReleasePlatform,
  PLATFORM_LABELS,
  readReleaseConfig,
} from '@/lib/app-release';
import { CURRENT_VERSION } from '@/lib/version';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function resolveOrigin(request: NextRequest): string {
  const proto =
    request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() || 'http';
  const host =
    request.headers.get('x-forwarded-host')?.split(',')[0]?.trim() ||
    request.headers.get('host') ||
    '';
  return host ? `${proto}://${host}` : '';
}

/**
 * 客户端远程更新检查
 * GET /api/app/update?platform=android-phone&versionCode=2
 *
 * 无需登录：只返回版本号、更新说明和下载地址，不含任何用户数据。
 */
export async function GET(request: NextRequest) {
  const platform = request.nextUrl.searchParams.get('platform') || '';
  const versionCodeRaw = request.nextUrl.searchParams.get('versionCode') || '0';
  const versionCode = Number.parseInt(versionCodeRaw, 10);

  if (!isReleasePlatform(platform)) {
    return NextResponse.json(
      {
        success: false,
        error: 'platform 参数无效',
        allowed: ['android-phone', 'android-tv', 'harmony-phone'],
      },
      { status: 400 },
    );
  }

  if (!Number.isFinite(versionCode) || versionCode < 0) {
    return NextResponse.json(
      { success: false, error: 'versionCode 参数无效' },
      { status: 400 },
    );
  }

  try {
    const config = await readReleaseConfig();
    const latest = config.releases[platform];

    if (!latest) {
      return NextResponse.json({
        success: true,
        enabled: config.enabled,
        platform,
        platformLabel: PLATFORM_LABELS[platform],
        hasUpdate: false,
        reason: 'not-published',
        serverVersion: CURRENT_VERSION,
        currentVersionCode: versionCode,
        latest: null,
        serverTime: Date.now(),
      });
    }

    const hasUpdate = config.enabled && versionCode < latest.versionCode;
    const mustUpdate =
      config.enabled &&
      (latest.force ||
        (latest.minSupportedCode > 0 && versionCode < latest.minSupportedCode));

    const downloadPath = `/api/app/download?platform=${platform}`;
    const origin = resolveOrigin(request);

    return NextResponse.json(
      {
        success: true,
        enabled: config.enabled,
        platform,
        platformLabel: PLATFORM_LABELS[platform],
        hasUpdate,
        mustUpdate,
        serverVersion: CURRENT_VERSION,
        currentVersionCode: versionCode,
        latest: {
          versionName: latest.versionName,
          versionCode: latest.versionCode,
          notes: latest.notes,
          size: latest.size,
          sha256: latest.sha256,
          force: latest.force,
          minSupportedCode: latest.minSupportedCode,
          publishedAt: latest.publishedAt,
          downloadPath,
          downloadUrl: origin ? `${origin}${downloadPath}` : downloadPath,
        },
        serverTime: Date.now(),
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (error) {
    console.error('客户端更新检查失败', error);
    return NextResponse.json(
      { success: false, error: '更新服务暂时不可用' },
      { status: 500 },
    );
  }
}
