/* eslint-disable @typescript-eslint/no-explicit-any */

import { NextResponse } from 'next/server';

import { getConfig } from '@/lib/config';
import {
  readSegmentCache,
  writeSegmentCache,
  type CacheableResponse,
} from '@/lib/proxy-segment-cache';

export const runtime = 'nodejs';

function withCorsHeaders(headers: Headers) {
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Access-Control-Allow-Methods', 'GET, OPTIONS');
  headers.set(
    'Access-Control-Allow-Headers',
    'Content-Type, Range, Origin, Accept',
  );
  headers.set(
    'Access-Control-Expose-Headers',
    'Content-Length, Content-Range, Accept-Ranges, Content-Type, X-GYTV-Cache',
  );
}

function jsonError(error: string, status: number) {
  const headers = new Headers();
  withCorsHeaders(headers);
  return NextResponse.json({ error }, { status, headers });
}

function decodeUpstreamUrl(rawUrl: string) {
  try {
    return decodeURIComponent(rawUrl);
  } catch {
    return rawUrl;
  }
}

function copyHeader(
  from: Headers,
  to: Headers,
  sourceKey: string,
  targetKey = sourceKey,
) {
  const value = from.get(sourceKey);
  if (value) {
    to.set(targetKey, value);
  }
}

function inferContentType(decodedUrl: string) {
  const pathname = (() => {
    try {
      return new URL(decodedUrl).pathname.toLowerCase();
    } catch {
      return decodedUrl.toLowerCase();
    }
  })();

  if (pathname.endsWith('.m4s') || pathname.endsWith('.m4v')) {
    return 'video/iso.segment';
  }
  if (pathname.endsWith('.mp4')) {
    return 'video/mp4';
  }
  if (pathname.endsWith('.aac')) {
    return 'audio/aac';
  }
  if (pathname.endsWith('.vtt')) {
    return 'text/vtt; charset=utf-8';
  }
  return 'video/mp2t';
}

function buildResponse(
  cached: CacheableResponse,
  cacheState: 'HIT' | 'MISS' | 'STALE',
  ageSeconds: number,
): Response {
  const headers = new Headers();
  withCorsHeaders(headers);
  // 分片内容稳定，允许浏览器/CDN 长缓存；服务端磁盘层为真正的加速主力。
  headers.set('Cache-Control', 'public, max-age=86400');
  for (const [name, value] of Object.entries(cached.headers)) {
    headers.set(name, value);
  }
  if (!headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/octet-stream');
  }
  if (!headers.has('Accept-Ranges')) {
    headers.set('Accept-Ranges', 'bytes');
  }
  headers.set('X-GYTV-Cache', cacheState);
  headers.set('X-GYTV-Cache-Age', String(ageSeconds));
  return new Response(new Uint8Array(cached.body), {
    status: cached.status,
    headers,
  });
}

export async function OPTIONS() {
  const headers = new Headers();
  withCorsHeaders(headers);
  return new Response(null, { status: 204, headers });
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const url = searchParams.get('url');
  const source = searchParams.get('decotv-source');
  if (!url) {
    return jsonError('Missing url', 400);
  }

  const config = await getConfig();
  const liveSource = config.LiveConfig?.find((s: any) => s.key === source);
  if (!liveSource) {
    return jsonError('Source not found', 404);
  }
  const ua = liveSource.ua || 'AptvPlayer/1.4.10';
  const decodedUrl = decodeUpstreamUrl(url);
  const range = request.headers.get('range');

  // ---- 读取长久缓存 ----
  const cacheParams = {
    url: decodedUrl,
    range,
    ua,
    referer: source,
  };
  const cached = await readSegmentCache(cacheParams);
  if (cached) {
    return buildResponse(cached.response, 'HIT', cached.ageSeconds);
  }

  try {
    const targetUrl = new URL(decodedUrl);
    const requestHeaders = new Headers();
    requestHeaders.set('User-Agent', ua);
    requestHeaders.set('Accept', '*/*');
    requestHeaders.set(
      'Referer',
      `${targetUrl.protocol}//${targetUrl.host}${targetUrl.pathname}`,
    );
    requestHeaders.set('Origin', `${targetUrl.protocol}//${targetUrl.host}`);

    if (range) {
      requestHeaders.set('Range', range);
    }

    const response = await fetch(decodedUrl, {
      cache: 'no-cache',
      redirect: 'follow',
      headers: requestHeaders,
    });

    if (!response.ok && response.status !== 206) {
      return jsonError('Failed to fetch segment', response.status || 502);
    }

    const arrayBuffer = await response.arrayBuffer();
    const body = Buffer.from(arrayBuffer);

    const headersForCache: Record<string, string> = {};
    for (const key of ['content-type', 'content-range', 'accept-ranges', 'content-disposition']) {
      const value = response.headers.get(key);
      if (value) headersForCache[key] = value;
    }
    if (!headersForCache['content-type']) {
      headersForCache['content-type'] = inferContentType(decodedUrl);
    }

    const cacheable: CacheableResponse = {
      status: response.status,
      headers: headersForCache,
      body,
    };
    // 写缓存不阻塞响应
    void writeSegmentCache(cacheParams, cacheable);

    return buildResponse(cacheable, 'MISS', 0);
  } catch {
    return jsonError('Failed to fetch segment', 500);
  }
}
