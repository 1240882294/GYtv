import { NextRequest, NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 豆瓣搜索（服务端代理 + 10 分钟内存缓存）
 *
 * GET /api/douban/search?q=仙逆
 *
 * 只返回豆瓣的影视条目（movie / tv），不碰任何资源站：
 * 手机端搜索页先用它出海报墙，用户点海报进详情页看豆瓣信息，
 * 真正点「播放」时才去 /api/play/candidates 拉线路并端上测速。
 */

interface DoubanSearchItem {
  id: string;
  title: string;
  poster: string;
  rate: string;
  year: string;
  subtitle: string;
  kind: 'movie' | 'tv';
}

interface CacheEntry {
  at: number;
  list: DoubanSearchItem[];
}

const TTL_MS = 10 * 60 * 1000;
// 搜索词数量有限，进程内缓存足够；重启后自然失效
const cache = new Map<string, CacheEntry>();

const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';

interface RexxarSearchTarget {
  id?: string;
  title?: string;
  year?: string;
  card_subtitle?: string;
  cover_url?: string;
  rating?: { value?: number };
}

interface RexxarSearchItem {
  layout?: string;
  target?: RexxarSearchTarget;
  target_type?: string;
}

interface RexxarSearchResponse {
  subjects?: { items?: RexxarSearchItem[] };
  contents?: { items?: RexxarSearchItem[] };
}

function normalize(items: RexxarSearchItem[]): DoubanSearchItem[] {
  const out: DoubanSearchItem[] = [];
  const seen = new Set<string>();
  for (const it of items) {
    const t = it?.target;
    if (!t?.id || !t.title) continue;
    const kind = it.target_type === 'movie' ? 'movie' : it.target_type === 'tv' ? 'tv' : null;
    // 只要影视，书 / 音乐 / 小组帖一律丢掉
    if (!kind) continue;
    if (seen.has(t.id)) continue;
    seen.add(t.id);
    const rating = Number(t.rating?.value) || 0;
    out.push({
      id: String(t.id),
      title: String(t.title),
      poster: String(t.cover_url || ''),
      rate: rating > 0 ? rating.toFixed(1) : '',
      year: String(t.year || ''),
      subtitle: String(t.card_subtitle || ''),
      kind,
    });
  }
  return out;
}

async function fetchDoubanSearch(q: string): Promise<DoubanSearchItem[]> {
  const url =
    'https://m.douban.com/rexxar/api/v2/search?q=' +
    encodeURIComponent(q) +
    '&start=0&count=20&type=movie,tv';
  const res = await fetch(url, {
    headers: {
      'User-Agent': UA,
      Referer: 'https://m.douban.com/search/',
      Accept: 'application/json',
    },
    signal: AbortSignal.timeout(8000),
    cache: 'no-store',
  });
  if (!res.ok) throw new Error('豆瓣搜索返回 ' + res.status);

  const data = (await res.json()) as RexxarSearchResponse;
  const subjects = data.subjects?.items || [];
  // 有些词只命中「内容」而没有「影视」，兜底从 contents 里再捞一遍
  const contents = data.contents?.items || [];
  const merged = normalize(subjects);
  if (merged.length === 0) merged.push(...normalize(contents));
  return merged;
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const q = (searchParams.get('q') || '').trim();
  if (!q) {
    return NextResponse.json({ error: '缺少搜索关键词 q' }, { status: 400 });
  }

  const cached = cache.get(q);
  if (cached && Date.now() - cached.at < TTL_MS) {
    return NextResponse.json({
      code: 200,
      q,
      total: cached.list.length,
      source: 'cache',
      list: cached.list,
    });
  }

  try {
    const list = await fetchDoubanSearch(q);
    cache.set(q, { at: Date.now(), list });
    return NextResponse.json({ code: 200, q, total: list.length, source: 'douban', list });
  } catch (error) {
    console.warn(
      '[DoubanSearch] 回源失败:',
      q,
      error instanceof Error ? error.message : error,
    );
    // 回源失败但有旧缓存（哪怕过期）也比空列表好
    if (cached) {
      return NextResponse.json({
        code: 200,
        q,
        total: cached.list.length,
        source: 'stale',
        list: cached.list,
      });
    }
    return NextResponse.json(
      { error: '豆瓣搜索暂时不可用，请稍后再试' },
      { status: 502 },
    );
  }
}
