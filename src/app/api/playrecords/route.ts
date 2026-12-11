/* eslint-disable no-console */

import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import {
  generateContentKey,
  isContentStorageKey,
  isSameContent,
  toContentStorageKey,
} from '@/lib/content-key';
import { getConfig } from '@/lib/config';
import { db } from '@/lib/db';
import { PlayRecord } from '@/lib/types';

export const runtime = 'nodejs';

/** 防呆阈值：本次会话有效播放不足该秒数，不写也不删旧记录。可用环境变量覆盖。 */
const DEFAULT_MIN_WATCH_SECONDS = 5;

function getMinWatchSeconds(): number {
  const raw = process.env.PLAY_RECORD_MIN_WATCH_SECONDS;
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_MIN_WATCH_SECONDS;
}

function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Cookie',
  };
}

/** 对外可见的播放记录 key：content:xxx（新单键）或 source+id（旧格式） */
function isPublicPlayRecordKey(key: string): boolean {
  if (isContentStorageKey(key)) return true;
  const [source, id] = key.split('+');
  return Boolean(source && id);
}

async function resolveAuthorizedUsername(
  request: NextRequest,
): Promise<{ username: string } | NextResponse> {
  const authResult = verifyApiAuth(request);
  if (!authResult.isValid) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const authInfo = getAuthInfoFromCookie(request);
  const username =
    authResult.username ||
    authInfo?.username ||
    (authResult.isLocalMode ? '__local__' : '');

  if (!username) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  if (!authResult.isLocalMode) {
    const config = await getConfig();
    if (username !== process.env.USERNAME) {
      const user = config.UserConfig.Users.find(
        (item) => item.username === username,
      );
      if (!user || user.banned) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
    }
  }

  return { username };
}

export async function GET(request: NextRequest) {
  try {
    const auth = await resolveAuthorizedUsername(request);
    if (auth instanceof NextResponse) {
      return auth;
    }

    const records = await db.getAllPlayRecords(auth.username);
    const legacyKeys = Object.keys(records).filter(
      (key) => !isPublicPlayRecordKey(key),
    );

    if (legacyKeys.length > 0) {
      await Promise.all(
        legacyKeys.map(async (key) => {
          await db.deletePlayRecordByKey(auth.username, key);
        }),
      );
    }

    const publicRecords = Object.fromEntries(
      Object.entries(records).filter(([key]) => isPublicPlayRecordKey(key)),
    );

    return NextResponse.json(publicRecords, {
      status: 200,
      headers: corsHeaders(),
    });
  } catch (error) {
    console.error('Failed to load play records', error);
    return NextResponse.json(
      { error: 'Internal Server Error' },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await resolveAuthorizedUsername(request);
    if (auth instanceof NextResponse) {
      return auth;
    }

    const body = (await request.json()) as {
      key?: string;
      record?: PlayRecord;
    };
    const { key, record } = body;

    if (!record) {
      return NextResponse.json(
        { error: 'Missing record' },
        { status: 400 },
      );
    }

    if (!record.title || !record.source_name || record.index < 1) {
      return NextResponse.json(
        { error: 'Invalid record data' },
        { status: 400 },
      );
    }

    const normalized: PlayRecord = {
      ...record,
      save_time: record.save_time ?? Date.now(),
    };

    // ---- 新逻辑：内容主键单键覆盖 + 防呆 ----
    // 触发条件（严格）：客户端必须是"新协议"——显式带 content_key / watch_session_id /
    // watch_duration / 有效 douban_id|tmdb_id 之一。三端走此分支；
    // 网页端旧请求只带 title/year/source_name 等，不带上述字段，走 source+id 分支，行为不变。
    const hasNewProtocolMarker =
      (typeof record.content_key === 'string' && record.content_key.length > 0) ||
      (typeof record.watch_session_id === 'string' && record.watch_session_id.length > 0) ||
      typeof record.watch_duration === 'number' ||
      (Number(record.douban_id) > 0) ||
      (Number(record.tmdb_id) > 0);

    const explicitContentKey =
      typeof record.content_key === 'string' && record.content_key
        ? record.content_key
        : '';
    const generatedKey = hasNewProtocolMarker
      ? explicitContentKey || generateContentKey(record)
      : '';

    if (generatedKey) {
      const storageKey = toContentStorageKey(generatedKey);

      // 防呆：本次会话有效播放时长不足阈值 -> 不写、不删，旧记录原样保留。
      // watch_duration 缺失时视为"由客户端自行保证"，不阻断（兼容尚未实现计时的旧客户端）。
      if (
        typeof record.watch_duration === 'number' &&
        record.watch_duration >= 0 &&
        record.watch_duration < getMinWatchSeconds()
      ) {
        return NextResponse.json(
          {
            success: true,
            skipped: true,
            reason: 'watch duration below threshold',
            content_key: generatedKey,
          },
          { status: 200, headers: corsHeaders() },
        );
      }

      normalized.content_key = generatedKey;

      // 原子覆盖：同一内容只有一个键，Redis SET 原子写入，不存在"删了没写"空窗。
      await db.savePlayRecordByKey(auth.username, storageKey, normalized);

      // 迁移/去重：删除"同一内容"名下所有旧格式 source+id 键（可能来自网页端或其他线路），
      // 确保"最近播放"里该内容只出现一条。发生在成功写入之后，且不阻断主流程。
      try {
        const all = await db.getAllPlayRecords(auth.username);
        await Promise.all(
          Object.entries(all).map(async ([rawKey, rec]) => {
            if (isContentStorageKey(rawKey) || rawKey === storageKey) return;
            // 仅处理标准 source+id 旧键（id 内可能含 +，用第一个 + 切分判断即可）
            if (!/^[^+]+\+.+$/.test(rawKey)) return;
            // 按内容身份匹配（id 优先，标题+年份兜底），命中同一内容才删
            if (isSameContent(normalized, rec)) {
              await db.deletePlayRecordByKey(auth.username, rawKey);
            }
          }),
        );
      } catch (err) {
        console.warn('清理同内容旧播放记录失败（不影响新记录）', err);
      }

      return NextResponse.json(
        { success: true, content_key: generatedKey },
        { status: 200, headers: corsHeaders() },
      );
    }

    // ---- 旧逻辑：网页端 source+id 分支（保持向后兼容）----
    if (!key) {
      return NextResponse.json(
        { error: 'Missing key' },
        { status: 400 },
      );
    }
    const [source, id] = key.split('+');
    if (!source || !id) {
      return NextResponse.json(
        { error: 'Invalid key format' },
        { status: 400 },
      );
    }

    await db.savePlayRecord(auth.username, source, id, normalized);

    return NextResponse.json(
      { success: true },
      { status: 200, headers: corsHeaders() },
    );
  } catch (error) {
    console.error('Failed to save play record', error);
    return NextResponse.json(
      { error: 'Internal Server Error' },
      { status: 500 },
    );
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const auth = await resolveAuthorizedUsername(request);
    if (auth instanceof NextResponse) {
      return auth;
    }

    const { searchParams } = new URL(request.url);
    const key = searchParams.get('key');

    if (key) {
      if (key.startsWith('private:progress:') || isContentStorageKey(key)) {
        await db.deletePlayRecordByKey(auth.username, key);
      } else {
        const [source, id] = key.split('+');
        if (!source || !id) {
          return NextResponse.json(
            { error: 'Invalid key format' },
            { status: 400 },
          );
        }

        await db.deletePlayRecord(auth.username, source, id);
      }
    } else {
      const all = await db.getAllPlayRecords(auth.username);
      await Promise.all(
        Object.keys(all).map(async (rawKey) => {
          if (isContentStorageKey(rawKey)) {
            await db.deletePlayRecordByKey(auth.username, rawKey);
            return;
          }
          const [source, id] = rawKey.split('+');
          if (source && id) {
            await db.deletePlayRecord(auth.username, source, id);
            return;
          }

          await db.deletePlayRecordByKey(auth.username, rawKey);
        }),
      );
    }

    return NextResponse.json(
      { success: true },
      { status: 200, headers: corsHeaders() },
    );
  } catch (error) {
    console.error('Failed to delete play record', error);
    return NextResponse.json(
      { error: 'Internal Server Error' },
      { status: 500 },
    );
  }
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: {
      ...corsHeaders(),
      'Access-Control-Max-Age': '86400',
    },
  });
}
