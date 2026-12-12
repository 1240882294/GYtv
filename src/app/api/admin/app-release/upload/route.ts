/* eslint-disable no-console */
import { NextRequest, NextResponse } from 'next/server';

import {
  countNotes,
  formatBytes,
  isReleasePlatform,
  saveRelease,
} from '@/lib/app-release';
import { verifyApiAuth } from '@/lib/auth';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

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
      message: `已发布 ${versionName}（${versionCode}），大小 ${formatBytes(record.size)}`,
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
