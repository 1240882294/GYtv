/* eslint-disable no-console */
import { readBinaryCache, writeBinaryCache } from './long-cache';

/**
 * 拉流分片代理的长久缓存。
 *
 * 只用于内容稳定的点播分片：/api/proxy/segment、/api/proxy/m3u8-asset
 * 返回的 .ts / .m4s / .key 等。这类 URL 一个地址对应固定内容，缓存 14 天安全。
 *
 * 直播流（/api/proxy/stream）与会被改写的 m3u8 播放列表不接入本缓存：
 *  - 直播流实时变化，缓存会导致回看错乱；
 *  - 播放列表 rewrite 依赖请求 host，缓存会串站。
 *
 * 缓存 key 纳入所有会影响上游响应的维度：目标 URL、Range、UA、Referer。
 * 这样不同 Range 的分片各自独立，不会串内容。
 */

export interface CacheableResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
}

export interface SegmentCacheResult {
  response: CacheableResponse;
  /** 是否命中缓存 */
  hit: boolean;
  /** 缓存条目年龄（秒），未命中为 0 */
  ageSeconds: number;
}

function buildCacheKey(params: {
  url: string;
  range?: string | null;
  ua?: string | null;
  referer?: string | null;
  kind?: string | null;
}): string {
  return [
    params.kind || 'seg',
    params.url,
    params.range || '-',
    params.ua || '-',
    params.referer || '-',
  ].join('\n');
}

/**
 * 读取已缓存的分片。命中返回完整 HTTP 响应描述；未命中返回 null。
 */
export async function readSegmentCache(params: {
  url: string;
  range?: string | null;
  ua?: string | null;
  referer?: string | null;
  kind?: string | null;
}): Promise<SegmentCacheResult | null> {
  const key = buildCacheKey(params);
  const ns = params.kind === 'key' ? 'asset' : 'seg';
  const rec = await readBinaryCache(ns, key);
  if (!rec || !rec.buffer || rec.buffer.byteLength === 0) return null;
  return {
    response: {
      status: rec.status && rec.status >= 200 && rec.status < 400 ? rec.status : 200,
      headers: { ...(rec.headers || {}) },
      body: rec.buffer,
    },
    hit: true,
    ageSeconds: Math.max(0, Math.round((Date.now() - rec.savedAt) / 1000)),
  };
}

/**
 * 写入分片缓存。仅当响应是成功状态（200/206）且有 body 时缓存。
 */
export async function writeSegmentCache(
  params: {
    url: string;
    range?: string | null;
    ua?: string | null;
    referer?: string | null;
    kind?: string | null;
  },
  response: CacheableResponse,
): Promise<void> {
  if (response.status < 200 || response.status >= 300) return;
  if (!response.body || response.body.byteLength === 0) return;
  const key = buildCacheKey(params);
  const ns = params.kind === 'key' ? 'asset' : 'seg';
  // 只保留对客户端有意义、且不含易变时间戳的响应头
  const headers: Record<string, string> = {};
  for (const name of [
    'content-type',
    'content-range',
    'accept-ranges',
    'content-disposition',
  ]) {
    const value = response.headers[name] ?? response.headers[name.toLowerCase()];
    if (value) headers[name] = value;
  }
  try {
    await writeBinaryCache(ns, key, response.body, {
      contentType: headers['content-type'],
      status: response.status,
      headers,
    });
  } catch (error) {
    console.warn('[SegmentCache] 写入缓存失败:', error instanceof Error ? error.message : error);
  }
}
