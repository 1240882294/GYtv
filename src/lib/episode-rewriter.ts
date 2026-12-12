import { NextRequest } from 'next/server';

import { AdminConfig } from '@/lib/admin.types';
import { getConfig } from '@/lib/config';
import { signM3U8ProxyRequest } from '@/lib/m3u8-proxy';
import { SearchResult } from '@/lib/types';

// Browser playback defaults to the filter proxy so upstream ad segments can be
// removed. Native TV clients stay direct unless explicitly opted in below.
function parseBooleanFlag(value: string | undefined): boolean | null {
  if (value === undefined) return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1' || normalized === 'on') {
    return true;
  }
  if (normalized === 'false' || normalized === '0' || normalized === 'off') {
    return false;
  }
  return null;
}

function getQueryProxyMode(request: NextRequest): boolean | null {
  const value = request.nextUrl.searchParams.get('adfilter');
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (['server', 'proxy', 'true', '1', 'on'].includes(normalized)) {
    return true;
  }
  if (['direct', 'false', '0', 'off'].includes(normalized)) {
    return false;
  }
  return null;
}

export function shouldUseServerSideEpisodeProxy(
  adminConfig: AdminConfig | null,
  request: NextRequest,
): boolean {
  const queryMode = getQueryProxyMode(request);
  if (queryMode !== null) return queryMode;

  // 不再根据 UA / client 参数隐式判定原生 TV 而跳过代理。
  // 所有客户端统一走显式配置：?adfilter 参数 > 环境变量 > 后台开关。
  // 这样手机/TV/鸿蒙三端与网页端行为一致，广告过滤不会被 UA 悄悄绕过。

  const explicitProxyFlag =
    parseBooleanFlag(process.env.M3U8_SERVER_PROXY) ??
    parseBooleanFlag(process.env.ENABLE_M3U8_SERVER_PROXY);
  if (explicitProxyFlag !== null) return explicitProxyFlag;

  const legacyAdFilterFlag = parseBooleanFlag(process.env.ENABLE_AD_FILTER);
  if (legacyAdFilterFlag !== null) return legacyAdFilterFlag;

  const adminFlag = adminConfig?.AdFilterConfig?.enabled;
  if (typeof adminFlag === 'boolean') return adminFlag;

  return true;
}

function buildFilterProxyUrl(
  request: NextRequest,
  upstreamUrl: string,
): string {
  const signature = signM3U8ProxyRequest(upstreamUrl);
  if (!signature) return upstreamUrl;

  const host = request.headers.get('host');
  const protocol =
    request.headers.get('x-forwarded-proto') ||
    request.nextUrl.protocol.replace(':', '') ||
    'http';
  return `${protocol}://${host}/api/proxy/m3u8-filter?url=${encodeURIComponent(
    upstreamUrl,
  )}&sig=${encodeURIComponent(signature)}`;
}

function shouldRewriteEpisode(url: string): boolean {
  if (!url) return false;
  if (!/^https?:\/\//i.test(url)) return false; // 跳过非 http 的内部路径
  if (!/\.m3u8(\?|#|$)/i.test(url)) return false; // 只处理 m3u8
  return true;
}

function isSourceDisabled(
  adminConfig: AdminConfig | null,
  sourceKey: string | undefined,
): boolean {
  if (!adminConfig || !sourceKey) return false;
  const entry = adminConfig.SourceConfig?.find((s) => s.key === sourceKey);
  return !!entry?.disable_ad_filter;
}

/**
 * 把 SearchResult 的 episodes 数组里的 m3u8 URL 包成
 * /api/proxy/m3u8-filter?url=... 形式，过滤上游广告。
 *
 * 跳过条件：
 * - admin 后台关掉了广告过滤（或环境变量 ENABLE_AD_FILTER=false）
 * - 客户端请求带 ?adfilter=false 显式禁用
 * - 该源在后台被标记为 disable_ad_filter
 * - URL 不是 http/https 或不是 m3u8
 */
export async function rewriteEpisodesForAdFilter<
  T extends SearchResult | null | undefined,
>(result: T, request: NextRequest): Promise<T> {
  if (!result) return result;
  const adminConfig = await safeGetConfig();
  if (!shouldUseServerSideEpisodeProxy(adminConfig, request)) return result;
  if (isSourceDisabled(adminConfig, result.source)) return result;
  if (!Array.isArray(result.episodes) || result.episodes.length === 0)
    return result;

  const rewritten = result.episodes.map((ep) =>
    shouldRewriteEpisode(ep) ? buildFilterProxyUrl(request, ep) : ep,
  );

  return { ...result, episodes: rewritten };
}

/**
 * 给「候选线路」生成广告过滤代理地址，口径与 /api/detail 完全一致。
 *
 * 目的：客户端在 /api/play/candidates 里既拿到原始 m3u8（用于自己测速），
 * 也能直接拿到过滤后的可播地址，从而**不必再打一次 /api/detail**。
 * 这一步很重要——candidates 已经拉过一轮上游详情，紧接着再拉一次很容易
 * 触发资源站限流/超时，客户端就会卡在「读取详情失败」。
 */
export async function buildProxyEpisodes(
  episodes: string[],
  sourceKey: string | undefined,
  request: NextRequest,
): Promise<string[]> {
  if (!Array.isArray(episodes) || episodes.length === 0) return episodes;
  const adminConfig = await safeGetConfig();
  if (!shouldUseServerSideEpisodeProxy(adminConfig, request)) return episodes;
  if (isSourceDisabled(adminConfig, sourceKey)) return episodes;
  return episodes.map((ep) =>
    shouldRewriteEpisode(ep) ? buildFilterProxyUrl(request, ep) : ep,
  );
}

export async function rewriteEpisodesForAdFilterMany(
  results: SearchResult[],
  request: NextRequest,
): Promise<SearchResult[]> {
  const adminConfig = await safeGetConfig();
  if (!shouldUseServerSideEpisodeProxy(adminConfig, request)) return results;

  // 对每条结果按"源是否豁免"独立判断
  return results.map((r) => {
    if (isSourceDisabled(adminConfig, r.source)) return r;
    if (!Array.isArray(r.episodes) || r.episodes.length === 0) return r;
    const rewritten = r.episodes.map((ep) =>
      shouldRewriteEpisode(ep) ? buildFilterProxyUrl(request, ep) : ep,
    );
    return { ...r, episodes: rewritten };
  });
}

async function safeGetConfig(): Promise<AdminConfig | null> {
  try {
    return await getConfig();
  } catch {
    return null;
  }
}
