/* eslint-disable no-console */
import { NextRequest, NextResponse } from 'next/server';

import {
  PLATFORM_LABELS,
  readReleaseConfig,
  type ReleasePlatform,
} from '@/lib/app-release';
import {
  peekRemotePackages,
  prewarmMissingReleases,
  resolveRemotePackage,
  syncRemotePackage,
} from '@/lib/github-release';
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
    // 只要有客户端来查更新，就顺手把「GitHub 上有、本地还没有」的平台的包
    // 在后台拉下来。用户真正点下载时多半已经就绪，不用现等网络。
    void prewarmMissingReleases();

    const config = await readReleaseConfig();
    const local = config.releases[platform];

    // GitHub Release 作为第二发布源：管理员只在 GitHub 发版，已装的老 App 也能收到更新。
    // 本地没有包时阻塞等一次结果；本地已有包时只读 5 分钟缓存，miss 就后台预热，
    // 避免每次检查更新都被 GitHub 的网络延迟拖住。
    let remote = peekRemotePackages()?.get(platform) ?? null;
    if (!local) {
      remote = remote ?? (await resolveRemotePackage(platform));
    } else if (!remote) {
      void resolveRemotePackage(platform);
    }

    const remoteNewer = Boolean(
      remote && (!local || remote.versionCode > local.versionCode),
    );

    if (remote && remoteNewer) {
      const downloadPath = `/api/app/download?platform=${platform}`;
      const origin = resolveOrigin(request);
      const hasUpdate = remote.versionCode > versionCode;
      // 只看本端开关：某端被单独关掉时，不因为 GitHub 有包就强行推送它，
      // 但其他端完全不受影响。
      const enabled = local ? local.enabled : true;

      if (hasUpdate && enabled) void syncRemotePackage(remote);

      return NextResponse.json(
        {
          success: true,
          enabled,
          platform,
          platformLabel: PLATFORM_LABELS[platform],
          hasUpdate: hasUpdate && enabled,
          mustUpdate: false,
          reason: !enabled ? 'disabled' : hasUpdate ? 'update' : 'up-to-date',
          serverVersion: CURRENT_VERSION,
          currentVersionCode: versionCode,
          source: 'github',
          latest: {
            versionName: remote.versionName,
            versionCode: remote.versionCode,
            notes: remote.notes,
            size: remote.size,
            sha256: '',
            force: false,
            minSupportedCode: 0,
            publishedAt: remote.publishedAt,
            downloadPath,
            downloadUrl: origin ? `${origin}${downloadPath}` : downloadPath,
          },
          serverTime: Date.now(),
        },
        { headers: { 'Cache-Control': 'no-store' } },
      );
    }

    const latest = local;

    if (!latest) {
      // 这个平台没传包：把「已经发布了哪些端」一起返回，
      // 客户端就能直接告诉用户「你只传了手机端，TV 端漏了」。
      const localList = Object.values(config.releases)
        .filter(Boolean)
        .map((r) => ({
          platform: r!.platform,
          label: PLATFORM_LABELS[r!.platform],
          versionName: r!.versionName,
          versionCode: r!.versionCode,
        }));
      const remoteOnly = Array.from(peekRemotePackages()?.values() ?? [])
        .filter((r) => !config.releases[r.platform])
        .map((r) => ({
          platform: r.platform,
          label: PLATFORM_LABELS[r.platform],
          versionName: r.versionName,
          versionCode: r.versionCode,
        }));
      const available = [...localList, ...remoteOnly];
      const availableText = available
        .map((a) => `${a.label} v${a.versionName}（${a.versionCode}）`)
        .join('、');

      return NextResponse.json({
        success: true,
        enabled: false,
        platform,
        platformLabel: PLATFORM_LABELS[platform],
        hasUpdate: false,
        reason: 'not-published',
        serverVersion: CURRENT_VERSION,
        currentVersionCode: versionCode,
        available,
        availableText: availableText || '（一个平台都没有发布）',
        githubRepo: process.env.GYTV_GITHUB_REPO || '1240882294/GYtv',
        latest: null,
        serverTime: Date.now(),
      });
    }

    // 三端完全独立：hasUpdate / mustUpdate / enabled 只看本端记录，
    // 任何一端的开关、强制更新、最低版本都不会影响其他端。
    const hasUpdate = latest.enabled && versionCode < latest.versionCode;
    const mustUpdate =
      latest.enabled &&
      (latest.force ||
        (latest.minSupportedCode > 0 && versionCode < latest.minSupportedCode));

    const downloadPath = `/api/app/download?platform=${platform}`;
    const origin = resolveOrigin(request);

    return NextResponse.json(
      {
        success: true,
        enabled: latest.enabled,
        platform,
        platformLabel: PLATFORM_LABELS[platform],
        hasUpdate,
        mustUpdate,
        reason: !latest.enabled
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
