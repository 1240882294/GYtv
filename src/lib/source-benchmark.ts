/* eslint-disable no-console */
/**
 * 服务端播放线路测速择优
 *
 * 把原先只在浏览器（hls.js）里做的"首播验证 + 测速"下沉到服务端，
 * 供手机/TV/鸿蒙三端统一调用，避免三端各自重复实现、口径不一致。
 *
 * 算法：
 *   1. 拉取 m3u8 manifest（含重定向安全校验）
 *   2. 取第一个媒体分片 URL（跳过 #EXT-X-KEY / #EXT-X-MAP 的属性 URI）
 *   3. 带 Range 拉取该分片，计量：连接/首字节耗时(startupTimeMs)、吞吐(speedKBps)
 *   4. 用 comparePlaybackMetrics 统一排序，返回按优先级排列的线路
 *
 * 注意：只做"只读探测"，不改写、不缓存上游内容；所有 URL 走 SSRF 校验。
 */

import { comparePlaybackMetrics, isVerifiedPlaybackResult } from './player/source-ranking';
import {
  fetchWithValidatedRedirects,
  validateProxyTargetUrl,
} from './proxy-security';

export interface BenchmarkCandidate {
  source: string; // 源 key
  id: string; // 源内 id
  name?: string; // 源显示名
  url: string; // m3u8 地址（上游直连地址，非本服务代理地址）
  referer?: string;
}

export interface BenchmarkResult {
  source: string;
  id: string;
  name?: string;
  status: 'ok' | 'partial' | 'failed';
  quality: string;
  pingTime: number;
  speedKBps?: number;
  startupTimeMs?: number;
  playable: boolean;
  message?: string;
  testedAt: number;
}

const DEFAULT_UA =
  'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const MANIFEST_TIMEOUT_MS = 6000;
const SEGMENT_TIMEOUT_MS = 7000;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_PROBE_BYTES = 512 * 1024; // 最多读 512KB 用于测速，避免拉完整分片

function qualityFromWidth(width: number): string {
  if (!width || width <= 0) return '未知';
  if (width >= 3840) return '4K';
  if (width >= 2560) return '2K';
  if (width >= 1920) return '1080p';
  if (width >= 1280) return '720p';
  if (width >= 854) return '480p';
  return 'SD';
}

/** 从变体播放列表推断最高清晰度：优先 RESOLUTION，其次 BANDWIDTH 粗判 */
function detectQuality(manifest: string): string {
  let maxWidth = 0;
  const resRegex = /RESOLUTION=(\d+)x(\d+)/gi;
  let match: RegExpExecArray | null;
  while ((match = resRegex.exec(manifest)) !== null) {
    const w = Number(match[1]);
    const h = Number(match[2]);
    maxWidth = Math.max(maxWidth, w, h); // 横竖屏兼容
  }
  if (maxWidth > 0) return qualityFromWidth(maxWidth);
  return '未知';
}

function resolveUrl(base: string, ref: string): string {
  try {
    return new URL(ref, base).toString();
  } catch {
    return ref;
  }
}

/** 从 m3u8 文本中提取可用于测速的第一个分片 URL */
function pickFirstSegment(manifest: string, finalUrl: string): string {
  // master playlist：递归跟进第一个变体（限制在服务端本地，最多 2 层）
  if (manifest.includes('#EXT-X-STREAM-INF')) {
    const lines = manifest.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].trim().startsWith('#EXT-X-STREAM-INF')) {
        for (let j = i + 1; j < lines.length; j++) {
          const next = lines[j].trim();
          if (next && !next.startsWith('#')) return resolveUrl(finalUrl, next);
        }
      }
    }
    return '';
  }

  const lines = manifest.split('\n');
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#')) continue; // 跳过 #EXTINF / #EXT-X-KEY(URI=) / #EXT-X-MAP(URI=)
    return resolveUrl(finalUrl, line);
  }
  return '';
}

async function readTextLimited(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel();
      break;
    }
    text += decoder.decode(value, { stream: true });
  }
  text += decoder.decode();
  return text;
}

function buildHeaders(referer?: string): Record<string, string> {
  const headers: Record<string, string> = { 'User-Agent': DEFAULT_UA };
  if (referer) {
    try {
      headers['Referer'] = referer;
      headers['Origin'] = new URL(referer).origin;
    } catch {
      // ignore invalid referer
    }
  }
  return headers;
}

export async function benchmarkSource(
  candidate: BenchmarkCandidate,
): Promise<BenchmarkResult> {
  const base: BenchmarkResult = {
    source: candidate.source,
    id: candidate.id,
    name: candidate.name,
    status: 'failed',
    quality: '未知',
    pingTime: 0,
    playable: false,
    testedAt: Date.now(),
    message: '',
  };

  if (!candidate.url) {
    return { ...base, message: '播放地址为空' };
  }

  try {
    await validateProxyTargetUrl(candidate.url);
  } catch (e) {
    return { ...base, message: `URL 校验失败: ${(e as Error).message}` };
  }

  const startedAt = performance.now();

  try {
    // 1) 拉取 manifest
    const manifestResp = await fetchWithValidatedRedirects(
      candidate.url,
      { cache: 'no-store', headers: buildHeaders(candidate.referer) },
      { timeoutMs: MANIFEST_TIMEOUT_MS, maxRedirects: 3 },
    );
    if (!manifestResp.ok) {
      return { ...base, pingTime: Math.round(performance.now() - startedAt), message: `manifest HTTP ${manifestResp.status}` };
    }

    const manifest = await readTextLimited(manifestResp, MAX_MANIFEST_BYTES);
    const finalUrl = manifestResp.url || candidate.url;
    const quality = detectQuality(manifest);
    const manifestMs = performance.now() - startedAt;

    if (!manifest.trimStart().startsWith('#EXTM3U')) {
      return { ...base, pingTime: Math.round(manifestMs), quality, message: '非 m3u8 内容' };
    }

    const segmentUrl = pickFirstSegment(manifest, finalUrl);
    if (!segmentUrl) {
      // 没有可探测分片：至少确认 manifest 可达
      return {
        ...base,
        status: 'partial',
        quality,
        pingTime: Math.round(manifestMs),
        startupTimeMs: Math.round(manifestMs),
        playable: false,
        message: '仅 manifest 可达，无分片样本',
      };
    }

    // 2) 拉取首个分片测速（Range 限制读取量）
    const segResp = await fetchWithValidatedRedirects(
      segmentUrl,
      {
        cache: 'no-store',
        headers: { ...buildHeaders(candidate.referer), Range: `bytes=0-${MAX_PROBE_BYTES - 1}` },
      },
      { timeoutMs: SEGMENT_TIMEOUT_MS, maxRedirects: 3 },
    );

    const startupTimeMs = Math.round(performance.now() - startedAt);
    if (!segResp.ok && segResp.status !== 206) {
      return { ...base, status: 'partial', quality, pingTime: Math.round(manifestMs), startupTimeMs, message: `分片 HTTP ${segResp.status}` };
    }

    let bytes = 0;
    if (segResp.body) {
      const reader = segResp.body.getReader();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes >= MAX_PROBE_BYTES) {
          await reader.cancel();
          break;
        }
      }
    }

    const totalMs = Math.max(1, performance.now() - startedAt);
    const speedKBps = bytes > 0 ? Math.round((bytes / 1024) / (totalMs / 1000)) : 0;
    const playable = bytes > 0;

    return {
      ...base,
      status: playable ? 'ok' : 'partial',
      quality,
      pingTime: Math.round(manifestMs),
      startupTimeMs,
      speedKBps: speedKBps || undefined,
      playable,
      message: playable ? '首片测速完成' : '未获取到分片数据',
    };
  } catch (e) {
    return { ...base, pingTime: Math.round(performance.now() - startedAt), message: `测速失败: ${(e as Error).message}` };
  }
}

/** 转成排序库可识别的结构（复用既有 comparePlaybackMetrics 证据分级） */
function toSortable(result: BenchmarkResult) {
  return {
    source: result.source,
    id: result.id,
    videoInfo: {
      quality: result.quality,
      loadSpeed: result.speedKBps ? `${result.speedKBps} KB/s` : '未知',
      pingTime: result.pingTime,
      speedKBps: result.speedKBps,
      startupTimeMs: result.startupTimeMs,
      status: result.status,
      playable: result.playable,
      hasError: result.status === 'failed',
      testedAt: result.testedAt,
    },
  };
}

/** 并发测速并按"最快可播"优先排序 */
export async function benchmarkSources(
  candidates: BenchmarkCandidate[],
  options: { concurrency?: number } = {},
): Promise<BenchmarkResult[]> {
  if (candidates.length === 0) return [];
  const concurrency = Math.max(1, Math.min(6, options.concurrency || 3));

  // 带并发上限的 worker 池，保持结果顺序无关，最后统一排序
  const results: BenchmarkResult[] = [];
  let cursor = 0;
  const worker = async () => {
    while (cursor < candidates.length) {
      const idx = cursor++;
      results.push(await benchmarkSource(candidates[idx]));
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, candidates.length) }, () => worker()));

  // 用既有证据分级排序：可播 + 首帧快 + 吞吐高者优先
  const sortable = results.map((r) => ({ r, s: toSortable(r) }));
  sortable.sort((a, b) => {
    const aVerified = isVerifiedPlaybackResult(a.s.videoInfo as never);
    const bVerified = isVerifiedPlaybackResult(b.s.videoInfo as never);
    if (aVerified !== bVerified) return aVerified ? -1 : 1;
    return comparePlaybackMetrics(a.s.videoInfo as never, b.s.videoInfo as never);
  });

  return sortable.map((x) => x.r);
}
