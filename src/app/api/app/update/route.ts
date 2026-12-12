/* eslint-disable no-console */
import { NextRequest, NextResponse } from 'next/server';

import {
  PLATFORM_LABELS,
  readReleaseConfig,
  type ReleasePlatform,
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
/**
 * 老客户端 / 手写脚本常用简写，统一归一化，避免因为一个参数写法不同就收不到更新。
 */
const PLATFORM_ALIASES: Record<string, ReleasePlatform> = {
  android: 'android-phone',
  'android-phone': 'android-phone',
  phone: 'android-phone',
  androidtv: 'android-tv',
  'android-tv': 'android-tv',
  tv: 'android-tv',
  harmony: 'harmony-phone',
  harmonyos: 'harmony-phone',
  'harmony-phone': 'harmony-phone',
};

function normalizePlatform(raw: string): ReleasePlatform | null {
  return PLATFORM_ALIASES[raw.trim().toLowerCase()] ?? null;
}

export async function GET(request: NextRequest) {
  const rawPlatform = request.nextUrl.searchParams.get('platform') || '';
  const versionCodeRaw = request.nextUrl.searchParams.get('versionCode') || '0';
  const versionCode = Number.parseInt(versionCodeRaw, 10);
  const platform = normalizePlatform(rawPlatform);

  if (!platform) {
    return NextResponse.json(
      {
        success: false,
        error: 'platform 参数无效',
        received: rawPlatform,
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
      // 这个平台没传包：把「已经传了哪些平台」一起返回，
      // 客户端就能直接告诉用户「你只传了手机端，TV 端漏了」。
      const published = Object.values(config.releases).filter(Boolean);
      const availableText = published
        .map(
          (r) =>
            `${PLATFORM_LABELS[r!.platform]} v${r!.versionName}（${r!.versionCode}）`,
        )
        .join('、');
      return NextResponse.json({
        success: true,
        enabled: config.enabled,
        platform,
        platformLabel: PLATFORM_LABELS[platform],
        hasUpdate: false,
        reason: 'not-published',
        serverVersion: CURRENT_VERSION,
        currentVersionCode: versionCode,
        available: published.map((r) => ({
          platform: r!.platform,
          label: PLATFORM_LABELS[r!.platform],
          versionName: r!.versionName,
          versionCode: r!.versionCode,
        })),
        availableText: availableText || '（一个平台都没有发布）',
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
        reason: !config.enabled
          ? 'disabled'
          : hasUpdate
            ? 'update'
            : 'up-to-date',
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
