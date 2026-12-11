/* eslint-disable no-console */
import { NextRequest, NextResponse } from 'next/server';

import { verifyApiAuth } from '@/lib/auth';
import {
  benchmarkSources,
  BenchmarkCandidate,
} from '@/lib/source-benchmark';

export const runtime = 'nodejs';

function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Cookie',
  };
}

const MAX_CANDIDATES = 30;

/**
 * POST /api/source/benchmark
 * body: { candidates: [{ source, id, name?, url, referer? }], concurrency? }
 *
 * 服务端并发探测各线路首片速度，返回按"最快可播"优先排序的结果。
 * 三端据此选择最优线路；失败时按返回顺序降级下一条。
 */
export async function POST(request: NextRequest) {
  const auth = verifyApiAuth(request);
  if (!auth.isValid) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = (await request.json()) as {
      candidates?: BenchmarkCandidate[];
      concurrency?: number;
    };
    const candidates = Array.isArray(body.candidates) ? body.candidates : [];

    if (candidates.length === 0) {
      return NextResponse.json(
        { error: 'candidates 不能为空' },
        { status: 400, headers: corsHeaders() },
      );
    }
    if (candidates.length > MAX_CANDIDATES) {
      return NextResponse.json(
        { error: `candidates 最多 ${MAX_CANDIDATES} 条` },
        { status: 400, headers: corsHeaders() },
      );
    }

    // 基础校验：必须有 source/id/url
    const invalid = candidates.find(
      (c) =>
        !c ||
        typeof c.source !== 'string' ||
        typeof c.id !== 'string' ||
        typeof c.url !== 'string' ||
        !c.url,
    );
    if (invalid) {
      return NextResponse.json(
        { error: 'candidate 缺少 source/id/url' },
        { status: 400, headers: corsHeaders() },
      );
    }

    const concurrency =
      typeof body.concurrency === 'number' && body.concurrency > 0
        ? body.concurrency
        : 3;

    const ranked = await benchmarkSources(candidates, { concurrency });

    return NextResponse.json(
      {
        results: ranked,
        best: ranked[0] || null,
        count: ranked.length,
      },
      { status: 200, headers: corsHeaders() },
    );
  } catch (error) {
    console.error('source benchmark failed', error);
    return NextResponse.json(
      { error: '测速失败', details: (error as Error).message },
      { status: 500, headers: corsHeaders() },
    );
  }
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: { ...corsHeaders(), 'Access-Control-Max-Age': '86400' },
  });
}
