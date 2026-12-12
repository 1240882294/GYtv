/* eslint-disable no-console */
import { NextRequest, NextResponse } from 'next/server';

import {
  countNotes,
  formatBytes,
  isReleasePlatform,
  PLATFORM_LABELS,
  saveRelease,
  type ReleasePlatform,
} from '@/lib/app-release';
import { verifyApiAuth } from '@/lib/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

/**
 * 文件名防呆：最常见的误操作是把 TV 包传成「安卓手机端」（平台上永远没包，
 * 三端都收不到更新）。文件名里带 TV / 电视 / 手机 时直接拦下来。
 */
function assertNameMatches(platform: ReleasePlatform, fileName: string): void {
  const name = fileName.toLowerCase();
  // 注意不能直接判断 "tv"：包名 gytv 本身就含 tv
  const looksTv =
    name.includes('tv端') ||
    name.includes('-tv') ||
    name.includes('电视') ||
    name.includes('television');
  const looksPhone = name.includes('手机') || name.includes('phone');

  if (platform === 'android-tv' && looksPhone && !looksTv) {
    throw new Error(
      `文件名「${fileName}」看起来是手机端安装包，当前平台选的是「${PLATFORM_LABELS[platform]}」。` +
        '传错平台会导致手机端收到 TV 包、TV 端永远收不到更新，请重新选择平台。',
    );
  }
  if (platform === 'android-phone' && looksTv && !looksPhone) {
    throw new Error(
      `文件名「${fileName}」看起来是 TV 端安装包，当前平台选的是「${PLATFORM_LABELS[platform]}」。` +
        '请把平台改成「安卓 TV 端」再上传。',
    );
  }
}

/**
 * POST /api/admin/app-release/upload
 * multipart/form-data:
 *   platform=android-phone
 *   versionName=1.1.1
 *   versionCode=3
 *   notes=第一行\n第二行
 *   force=false
 *   minSupportedCode=0
 *   file=<apk/hap>
 */
export async function POST(request: NextRequest) {
  const auth = verifyApiAuth(request);
  const allowed =
    auth.isValid &&
    (auth.isLocalMode || auth.isOwner || auth.role === 'owner' || auth.role === 'admin');
  if (!allowed) {
    return NextResponse.json(
      { success: false, error: '无权限上传安装包' },
      { status: 401 },
    );
  }

  try {
    const form = await request.formData();
    const platform = String(form.get('platform') || '');
    if (!isReleasePlatform(platform)) {
      return NextResponse.json(
        { success: false, error: 'platform 参数无效' },
        { status: 400 },
      );
    }

    const file = form.get('file');
    if (!(file instanceof File)) {
      return NextResponse.json(
        { success: false, error: '请选择要上传的安装包' },
        { status: 400 },
      );
    }

    const versionName = String(form.get('versionName') || '').trim();
    const versionCode = Number.parseInt(String(form.get('versionCode') || '0'), 10);
    const notes = countNotes(String(form.get('notes') || ''));
    const force = String(form.get('force') || 'false') === 'true';
    const minSupportedCode = Number.parseInt(
      String(form.get('minSupportedCode') || '0'),
      10,
    );

    assertNameMatches(platform, file.name);

    const buffer = Buffer.from(await file.arrayBuffer());
    const record = await saveRelease({
      platform,
      buffer,
      versionName,
      versionCode,
      notes,
      force,
      minSupportedCode,
      originalName: file.name,
    });

    return NextResponse.json({
      success: true,
      data: { ...record, sizeText: formatBytes(record.size) },
      message:
        `已发布到「${PLATFORM_LABELS[platform]}」：${versionName}（${versionCode}），` +
        `大小 ${formatBytes(record.size)}。该平台客户端下次检查即可收到。`,
    });
  } catch (error) {
    console.error('上传安装包失败', error);
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : '上传失败',
      },
      { status: 400 },
    );
  }
}
