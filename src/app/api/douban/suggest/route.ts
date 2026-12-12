import { NextRequest, NextResponse } from 'next/server';

import { refreshChannels } from '@/lib/douban-feed';
import { buildSuggestIndex, matchIndex } from '@/lib/pinyin-index';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * 首字母联想搜索（给电视遥控器 / 鸿蒙用）
 *
 * GET /api/douban/suggest?q=xn&limit=20
 *
 * 豆瓣自身的搜索不支持拼音（q=xn 返回 0 条），所以这里用服务端索引：
 * 把 feed 缓存里所有影视标题转成拼音首字母（仙逆 → xn），按前缀/包含匹配。
 *
 * 返回的每一条都是豆瓣条目（带 douban id），点进去就是详情页，
 * 真正点「播放」时才去 /api/play/candidates 拉线路，与手机端一致。
 */
export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const q = (searchParams.get('q') || '').trim();
  const rawLimit = parseInt(searchParams.get('limit') || '30', 10);
  const limit = Math.min(50, Math.max(1, Number.isFinite(rawLimit) ? rawLimit : 30));

  if (!q) {
    return NextResponse.json({ error: '缺少搜索关键词 q' }, { status: 400 });
  }

  try {
    let items = await buildSuggestIndex();
    let warmed = false;

    // 冷启动（还没人刷过首页）：当场把 5 个频道抓一遍再建索引。
    // 必须串行（refreshChannels 内部串行），并发写同一个 feed.json 会互相覆盖。
    if (items.length === 0) {
      warmed = true;
      await refreshChannels(undefined, request);
      items = await buildSuggestIndex(true);
    }

    const hits = matchIndex(items, q).slice(0, limit);
    const latin = /^[a-z0-9]+$/.test(q.toLowerCase().replace(/[^a-z0-9]/g, ''));

    return NextResponse.json(
      {
        code: 200,
        q,
        mode: latin ? 'initials' : 'title',
        /** 索引里一共多少条影视，方便判断「没搜到」是索引太小还是真没有 */
        indexSize: items.length,
        warmed,
        total: hits.length,
        list: hits.map((h) => ({
          id: h.item.id,
          title: h.item.title,
          poster: h.item.poster,
          rate: h.item.rate,
          year: h.item.year,
          kind: h.item.kind,
          initials: h.item.initials,
          score: h.score,
        })),
      },
      {
        headers: {
          // 联想结果随索引变化，不交给任何中间层缓存
          'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
        },
      },
    );
  } catch (error) {
    console.warn(
      '[Suggest] 索引构建失败:',
      error instanceof Error ? error.message : error,
    );
    return NextResponse.json(
      { error: '联想索引暂时不可用，请稍后再试' },
      { status: 502 },
    );
  }
}
