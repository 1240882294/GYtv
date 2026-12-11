/* eslint-disable no-console */
/**
 * GET /api/user/profile
 *
 * 用户信息透传接口：三端登录后调用，拿到当前用户身份、角色、可用采集源。
 * 供"用户信息透传到三个端"与"多用户管理/切换"使用。
 */
import { NextRequest, NextResponse } from 'next/server';

import { getAuthInfoFromCookie, verifyApiAuth } from '@/lib/auth';
import { getAvailableApiSites, getConfig } from '@/lib/config';

export const runtime = 'nodejs';

function corsHeaders(): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Cookie',
    'Cache-Control': 'no-store',
  };
}

export async function GET(request: NextRequest) {
  const auth = verifyApiAuth(request);
  if (!auth.isValid) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const authInfo = getAuthInfoFromCookie(request);
  const username =
    auth.username ||
    authInfo?.username ||
    (auth.isLocalMode ? '__local__' : '');

  const role = auth.role || (auth.isOwner ? 'owner' : 'user');
  const config = await getConfig();
  const userEntry = config.UserConfig.Users.find((u) => u.username === username);

  // 可用采集源（服务端按用户 enabledApis / tags 过滤）
  let availableSources: Array<{ key: string; name: string; is_adult?: boolean }> = [];
  try {
    const sites = await getAvailableApiSites(username);
    availableSources = sites.map((s) => ({
      key: s.key,
      name: s.name,
      is_adult: s.is_adult,
    }));
  } catch (e) {
    console.warn('读取用户可用源失败', e);
  }

  return NextResponse.json(
    {
      username,
      role,
      isOwner: Boolean(auth.isOwner || username === process.env.USERNAME),
      banned: Boolean(userEntry?.banned),
      tags: userEntry?.tags || [],
      availableSources,
      storageType: process.env.NEXT_PUBLIC_STORAGE_TYPE || 'localstorage',
      isLocalMode: Boolean(auth.isLocalMode),
    },
    { status: 200, headers: corsHeaders() },
  );
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 204,
    headers: { ...corsHeaders(), 'Access-Control-Max-Age': '86400' },
  });
}
