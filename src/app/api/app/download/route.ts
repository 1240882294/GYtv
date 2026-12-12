/* eslint-disable no-console */
import { createReadStream } from 'node:fs';
import fsp from 'node:fs/promises';
import { Readable } from 'node:stream';
import { NextRequest, NextResponse } from 'next/server';

import {
  isReleasePlatform,
  packageStat,
  readReleaseConfig,
  releaseFilePath,
} from '@/lib/app-release';
import { ensureLocalPackage } from '@/lib/github-release';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const CHUNK_HEADERS = {
  'Accept-Ranges': 'bytes',
  'Cache-Control': 'private, max-age=0, must-revalidate',
};

async function resolvePackage(platform: string | null) {
  if (!platform || !isReleasePlatform(platform)) return null;
  const config = await readReleaseConfig();
  const record = config.releases[platform];
  if (!record) return null;
  const stat = await packageStat(record);
  if (!stat.exists || stat.size <= 0) return null;
  return { record, size: stat.size };
}

type Resolved =
  | { status: 'ready'; record: NonNullable<Awaited<ReturnType<typeof resolvePackage>>>['record']; size: number }
  | { status: 'pending' }
  | { status: 'missing' };

/**
 * 本地还没有包时，尝试从 GitHub Release 同步下来。
 *
 * 同步有等待上限：超过就回 503（而不是让前面的反向代理 504），
 * 后台继续下载，客户端十几秒后重试即可命中本地文件。
 */
async function resolveWithSync(platform: string | null): Promise<Resolved> {
  const local = await resolvePackage(platform);
  if (local) return { status: 'ready', ...local };
  if (!platform || !isReleasePlatform(platform)) return { status: 'missing' };

  const result = await ensureLocalPackage(platform);
  if (result === 'pending') return { status: 'pending' };

  const synced = await resolvePackage(platform);
  if (synced) return { status: 'ready', ...synced };
  return { status: 'missing' };
}

const PREPARING_BODY = {
  success: false,
  error: '安装包正在从发布源同步，请稍后重试',
  retryAfter: 15,
};

function preparingResponse() {
  return NextResponse.json(PREPARING_BODY, {
    status: 503,
    headers: {
      'Cache-Control': 'no-store',
      'Retry-After': '15',
    },
  });
}

function contentTypeFor(fileName: string): string {
  if (fileName.endsWith('.apk')) return 'application/vnd.android.package-archive';
  return 'application/octet-stream';
}

/**
 * 安装包下载（支持断点续传）
 * GET /api/app/download?platform=android-phone
 */
export async function GET(request: NextRequest) {
  const platform = request.nextUrl.searchParams.get('platform');
  const resolved = await resolveWithSync(platform);

  if (resolved.status === 'pending') return preparingResponse();

  if (resolved.status !== 'ready') {
    return NextResponse.json(
      { success: false, error: '该端暂无可用安装包' },
      { status: 404, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const { record, size } = resolved;
  const filePath = releaseFilePath(record);
  const contentType = contentTypeFor(record.fileName);
  const etag = `"${record.sha256.slice(0, 32) || `${size}`}"`;
  const baseHeaders: Record<string, string> = {
    ...CHUNK_HEADERS,
    'Content-Type': contentType,
    'Content-Disposition': `attachment; filename="${record.fileName}"`,
    ETag: etag,
    'X-Package-Version': `${record.versionName} (${record.versionCode})`,
    'X-Package-Sha256': record.sha256,
  };

  // 客户端已下载完整文件时直接命中 ETag，省流量
  if (request.headers.get('if-none-match') === etag) {
    return new NextResponse(null, { status: 304, headers: baseHeaders });
  }

  const range = request.headers.get('range');
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (!match) {
      return new NextResponse(null, {
        status: 416,
        headers: { ...baseHeaders, 'Content-Range': `bytes */${size}` },
      });
    }

    let start = match[1] ? Number.parseInt(match[1], 10) : NaN;
    let end = match[2] ? Number.parseInt(match[2], 10) : NaN;

    if (Number.isNaN(start) && Number.isNaN(end)) {
      return new NextResponse(null, {
        status: 416,
        headers: { ...baseHeaders, 'Content-Range': `bytes */${size}` },
      });
    }

    if (Number.isNaN(start)) {
      // bytes=-N 取末尾 N 字节
      start = Math.max(0, size - end);
      end = size - 1;
    } else if (Number.isNaN(end) || end >= size) {
      end = size - 1;
    }

    if (start > end || start >= size) {
      return new NextResponse(null, {
        status: 416,
        headers: { ...baseHeaders, 'Content-Range': `bytes */${size}` },
      });
    }

    const stream = createReadStream(filePath, { start, end });
    return new NextResponse(Readable.toWeb(stream) as unknown as ReadableStream, {
      status: 206,
      headers: {
        ...baseHeaders,
        'Content-Length': String(end - start + 1),
        'Content-Range': `bytes ${start}-${end}/${size}`,
      },
    });
  }

  try {
    await fsp.access(filePath);
  } catch {
    return NextResponse.json(
      { success: false, error: '安装包文件已丢失，请重新上传' },
      { status: 404, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const stream = createReadStream(filePath);
  return new NextResponse(Readable.toWeb(stream) as unknown as ReadableStream, {
    status: 200,
    headers: { ...baseHeaders, 'Content-Length': String(size) },
  });
}

/** 供下载器探测文件大小与是否支持续传 */
export async function HEAD(request: NextRequest) {
  const platform = request.nextUrl.searchParams.get('platform');
  const resolved = await resolveWithSync(platform);

  if (resolved.status === 'pending') {
    return new NextResponse(null, {
      status: 503,
      headers: { 'Cache-Control': 'no-store', 'Retry-After': '15' },
    });
  }

  if (resolved.status !== 'ready') {
    return new NextResponse(null, { status: 404 });
  }

  const { record, size } = resolved;
  return new NextResponse(null, {
    status: 200,
    headers: {
      ...CHUNK_HEADERS,
      'Content-Type': contentTypeFor(record.fileName),
      'Content-Length': String(size),
      ETag: `"${record.sha256.slice(0, 32) || `${size}`}"`,
      'X-Package-Version': `${record.versionName} (${record.versionCode})`,
    },
  });
}
