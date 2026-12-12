/* eslint-disable no-console */
import { NextRequest, NextResponse } from 'next/server';

import {
  deleteRelease,
  formatBytes,
  isReleasePlatform,
  packageStat,
  readReleaseConfig,
  setReleaseEnabled,
  updateReleaseMeta,
  type ReleaseConfig,
} from '@/lib/app-release';
import { verifyApiAuth } from '@/lib/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function denied() {
  return NextResponse.json(
    { success: false, error: '无权限操作发布中心' },
    { status: 401 },
  );
}

function guard(request: NextRequest): boolean {
  const auth = verifyApiAuth(request);
  if (!auth.isValid) return false;
  if (auth.isLocalMode) return true;
  return auth.isOwner || auth.role === 'owner' || auth.role === 'admin';
}

async function withFileState(config: ReleaseConfig) {
  const platforms = await Promise.all(
    Object.values(config.releases).map(async (record) => {
      if (!record) return null;
      const stat = await packageStat(record);
      return {
        ...record,
        fileExists: stat.exists,
        sizeText: formatBytes(record.size),
      };
    }),
  );

  const records = platforms.filter(Boolean);
  return {
    // enabled 为兼容旧前端保留的汇总值：任意一端开启即为 true。
    // 真正的开关以每个 release 记录上的 enabled 为准。
    enabled: records.some((r) => r && r.enabled),
    updatedAt: config.updatedAt,
    releases: records,
  };
}

/** GET /api/admin/app-release —— 发布中心当前状态 */
export async function GET(request: NextRequest) {
  if (!guard(request)) return denied();
  const config = await readReleaseConfig();
  return NextResponse.json({ success: true, data: await withFileState(config) });
}

/**
 * PATCH /api/admin/app-release
 * { platform, enabled: boolean } —— 切换某一端推送开关（只影响该端）
 * { platform, meta: { versionName?, notes?, force?, minSupportedCode? } }
 */
export async function PATCH(request: NextRequest) {
  if (!guard(request)) return denied();

  try {
    const body = (await request.json()) as {
      enabled?: boolean;
      platform?: string;
      meta?: {
        versionName?: string;
        notes?: string[];
        force?: boolean;
        minSupportedCode?: number;
      };
    };

    if (body.platform) {
      if (!isReleasePlatform(body.platform)) {
        return NextResponse.json(
          { success: false, error: 'platform 参数无效' },
          { status: 400 },
        );
      }

      // 单端推送开关：只改这一端，其他端不受影响
      if (typeof body.enabled === 'boolean') {
        const config = await setReleaseEnabled(body.platform, body.enabled);
        return NextResponse.json({
          success: true,
          data: await withFileState(config),
        });
      }

      const meta = body.meta || {};
      const config = await updateReleaseMeta(body.platform, {
        versionName: meta.versionName,
        notes: Array.isArray(meta.notes) ? meta.notes : undefined,
        force: typeof meta.force === 'boolean' ? meta.force : undefined,
        minSupportedCode:
          typeof meta.minSupportedCode === 'number'
            ? meta.minSupportedCode
            : undefined,
      });
      return NextResponse.json({
        success: true,
        data: await withFileState(config),
      });
    }

    return NextResponse.json(
      { success: false, error: '没有需要更新的字段' },
      { status: 400 },
    );
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : '保存失败',
      },
      { status: 400 },
    );
  }
}

/** DELETE /api/admin/app-release?platform=android-phone —— 下架某端版本 */
export async function DELETE(request: NextRequest) {
  if (!guard(request)) return denied();

  const platform = request.nextUrl.searchParams.get('platform') || '';
  if (!isReleasePlatform(platform)) {
    return NextResponse.json(
      { success: false, error: 'platform 参数无效' },
      { status: 400 },
    );
  }

  const config = await deleteRelease(platform);
  return NextResponse.json({ success: true, data: await withFileState(config) });
}
